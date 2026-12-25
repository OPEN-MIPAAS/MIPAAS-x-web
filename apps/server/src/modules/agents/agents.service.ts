/**
 * AI agents: the gateway between the product and the agents service (apps/agents).
 *
 * Every run follows the same steps:
 *   1. Catalogue: only agents listed here exist, each for one audience; AGENTS_DISABLED switches
 *      any of them off without a release.
 *   2. Permission: the input is read through the API's own rules (a patient's own record, or what a
 *      patient shared with this doctor over an active care link).
 *   3. Minimise: names, contact details, dates of birth, free-text titles and message bodies never
 *      leave this module.
 *   4. Consent: an outside language model may see data only if the patient it is about allowed it.
 *   5. Run: queued as a durable job (agents.run). The worker rebuilds the input at run time, so a
 *      consent or sharing change made after queueing is honoured, and no record data enters Redis.
 *   6. Record: the run, whether a model saw data, whether its text was withheld, and later what the
 *      person did with the result are stored in agent_runs.
 * Nothing an agent produces is sent to another person automatically.
 */
import { and, desc, eq, gte } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import { agentRuns, consultRequests, users, type AgentRun, type User } from '../../db/schema/index.ts';
import { clamp, text, type Input } from '../../lib/coerce.ts';
import { AppError, notFound } from '../../lib/errors.ts';
import { parseJson } from '../../lib/json.ts';
import { iso } from '../../lib/time.ts';
import * as care from '../care/care.service.ts';
import * as panel from '../doctor/panel.service.ts';
import * as ehr from '../patient/ehr.service.ts';

export const RUN_STALE_AFTER_MS = 10 * 60_000;
const MAX_FINAL_TEXT = 8000;
const REVIEW_DECISIONS = ['accepted', 'edited', 'discarded'] as const;
const LANGUAGES = ['en', 'hi', 'bn', 'ta', 'te'];
const PARAM_KEYS = ['report_id', 'link_id', 'consult_id', 'study_id', 'language', 'days'];

export type Audience = 'patient' | 'doctor' | 'staff';

export interface AgentDef {
  key: string;
  title: string;
  audience: 'patient' | 'doctor';
  description: string;
  version: string;
}

export const CATALOG: Readonly<Record<string, AgentDef>> = {
  report_explainer: {
    key: 'report_explainer',
    title: 'Explain my report',
    audience: 'patient',
    description:
      "Explains a report your doctor signed in plain words, lists the medical terms it uses and suggests questions to ask. It never adds anything the report doesn't say.",
    version: '1.0',
  },
  consult_brief: {
    key: 'consult_brief',
    title: 'Pre-consultation brief',
    audience: 'doctor',
    description:
      'One-screen summary of what the patient shared: what needs attention, vitals trends, medicines and adherence, imaging, and the reason for the visit.',
    version: '1.0',
  },
  report_draft: {
    key: 'report_draft',
    title: 'Draft the impression',
    audience: 'doctor',
    description:
      'Turns the AI screen of a study into a draft impression with graded certainty, for you to edit. It is never signed or shared without you.',
    version: '1.0',
  },
};

/** Not run through the gateway: the patient assistant reads the record through patientContext. */
export const RECORD_ASSISTANT: AgentDef = {
  key: 'record_assistant',
  title: 'Health assistant: your record',
  audience: 'patient',
  description:
    'Lets the health assistant answer questions about your own readings, medicines, reports and appointments.',
  version: '1.0',
};

// ---------------------------------------------------------------------------------- settings

export function isEnabled(ctx: AppContext, key: string): boolean {
  return !ctx.config.AGENTS_DISABLED.includes(key) && (key === RECORD_ASSISTANT.key || ctx.agents.configured);
}


export function audienceOf(user: User): Audience {
  if (user.role === 'patient') {
    return 'patient';
  }
  return user.role === 'doctor' || user.role === 'radiologist' ? 'doctor' : 'staff';
}


export function providerNotice(ctx: AppContext): string {
  return (
    ctx.config.AGENTS_LLM_NOTICE ||
    'an external AI provider used by MIPAAS (currently Groq or xAI, depending on configuration)'
  );
}


export function catalogFor(ctx: AppContext, user: User) {
  const audience = audienceOf(user);
  const items = Object.values(CATALOG).filter((a) => a.audience === audience);
  if (audience === 'patient') {
    items.unshift(RECORD_ASSISTANT);
  }
  return items.map((a) => ({
    key: a.key,
    title: a.title,
    description: a.description,
    version: a.version,
    enabled: isEnabled(ctx, a.key),
  }));
}


// ---------------------------------------------------------------------------------- consent

export async function setConsent(db: Database, user: User, allow: boolean): Promise<User> {
  if (user.role !== 'patient') {
    throw new AppError('Only patients decide on AI processing of their own record.', 403, 'not_patient');
  }
  const [updated] = await db
    .update(users)
    .set({ aiConsentAt: allow ? new Date() : null })
    .where(eq(users.id, user.id))
    .returning();
  return updated ?? user;
}


export function consentState(ctx: AppContext, user: User) {
  return {
    consented: user.aiConsentAt !== null,
    consented_at: iso(user.aiConsentAt),
    provider_notice: providerNotice(ctx),
  };
}


async function consented(db: Database, patientId: string | null): Promise<boolean> {
  if (!patientId) {
    return false;
  }
  const [row] = await db.select({ at: users.aiConsentAt }).from(users).where(eq(users.id, patientId));
  return Boolean(row?.at);
}


// ---------------------------------------------------------------------------------- minimisation

/** Clinical background only: no date of birth, phone, emergency contact or language. */
function profileForAgents(profile: Record<string, unknown> | null | undefined) {
  if (!profile) {
    return null;
  }
  return Object.fromEntries(
    ['age', 'sex', 'blood_group', 'height_cm', 'allergies', 'conditions'].map((k) => [k, profile[k] ?? null]),
  );
}


function logForAgents(log: Record<string, unknown>) {
  const keep = [...ehr.METRICS, 'log_date', 'glucose_context', 'symptoms'];
  return Object.fromEntries(keep.map((k) => [k, log[k] ?? null])); // notes are free text: not sent
}


function findingsForAgents(findings: ehr.FindingsPayload | null | undefined) {
  if (!findings) {
    return null;
  }
  return {
    pathologies: (findings.pathologies ?? []).map((p) => ({
      name: p.name,
      probability: p.probability,
      threshold: p.threshold,
      positive: p.positive,
    })),
    positive_findings: findings.positive_findings ?? [],
  };
}


// ---------------------------------------------------------------------------------- inputs per agent

interface Built {
  subjectId: string | null;
  input: Record<string, unknown>;
}
type Builder = (ctx: AppContext, db: Database, user: User, params: Input) => Promise<Built>;

const buildReportExplainer: Builder = async (_ctx, db, user, params) => {
  if (user.role !== 'patient') {
    throw new AppError('This agent is for patients.', 403, 'wrong_audience');
  }
  const study = await panel.sharedReport(db, user.id, text(params.report_id)); // 404 unless signed and shared
  const [detail] = await panel.serializeForPatient(db, [study], { detail: true });
  const language = LANGUAGES.includes(text(params.language)) ? text(params.language) : 'en';
  return {
    subjectId: user.id,
    input: {
      language,
      report: {
        modality: detail?.modality ?? null,
        analyzer_name: detail?.analyzer_name ?? null,
        study_date: detail?.study_date ?? null,
        // The doctor's own signed words: the one free-text field the explainer needs.
        impression: study.impression ?? '',
        primary_finding: detail?.primary_finding ?? null,
        severity: detail?.severity ?? null,
        findings: findingsForAgents(ehr.findingsOf(study.findingsJson)),
      },
    },
  };
};


const buildConsultBrief: Builder = async (_ctx, db, user, params) => {
  if (audienceOf(user) !== 'doctor') {
    throw new AppError('This agent is for doctors.', 403, 'wrong_audience');
  }
  const link = await care.getLink(db, text(params.link_id), user.id);
  if (link.doctorId !== user.id) {
    throw notFound();
  }
  const rawDays = Number.parseInt(text(params.days) || '30', 10);
  const days = clamp(Number.isNaN(rawDays) ? 30 : rawDays, 7, 366);
  const record = await care.sharedRecord(db, link, days); // throws unless active; applies the scopes
  const patient = (record.patient ?? {}) as Record<string, unknown>;
  const input: Record<string, unknown> = {
    days,
    scopes: record.scopes,
    patient: { age: patient.age ?? null, sex: patient.sex ?? null },
  };
  if ('profile' in record) {
    input.profile = profileForAgents(record.profile as Record<string, unknown> | null);
  }
  if ('vitals' in record) {
    const vitals = record.vitals as { latest: unknown; logs: Record<string, unknown>[]; streak_days: number };
    input.vitals = {
      latest: vitals.latest,
      logs: vitals.logs.map(logForAgents),
      streak_days: vitals.streak_days,
    };
  }
  if ('medications' in record) {
    const meds = record.medications as {
      items: Record<string, unknown>[];
      adherence_7d: unknown;
      adherence_30d: unknown;
    };
    input.medications = {
      items: meds.items.map((i) =>
        Object.fromEntries(
          ['name', 'dosage', 'times', 'is_active', 'start_date', 'end_date'].map((k) => [k, i[k] ?? null]),
        ),
      ),
      adherence_7d: meds.adherence_7d,
      adherence_30d: meds.adherence_30d,
    };
  }
  if ('xrays' in record) {
    input.xrays = (record.xrays as Record<string, unknown>[]).map((x) => ({
      date: x.taken_on ?? text(x.created_at).slice(0, 10),
      status: x.status,
      severity: x.severity,
      primary_finding: x.primary_finding,
      positive_findings: x.positive_findings ?? [],
      reviewed_by_you: Boolean(x.my_review),
    }));
  }
  if ('documents' in record) {
    // Titles and notes are free text the patient typed: only the category and the date go.
    input.documents = (record.documents as Record<string, unknown>[]).map((d) => ({
      category: d.category,
      date: d.record_date,
    }));
  }
  const consultId = text(params.consult_id);
  if (consultId) {
    const [consult] = await db
      .select()
      .from(consultRequests)
      .where(and(eq(consultRequests.id, consultId), eq(consultRequests.linkId, link.id)));
    if (!consult) {
      throw notFound();
    }
    input.consult = {
      reason: consult.reason, // the patient wrote it for this doctor, about this visit
      mode: consult.mode,
      status: consult.status,
      preferred_at: iso(consult.preferredAt),
      scheduled_at: iso(consult.scheduledAt),
    };
  }
  input.unread_messages = await care.unreadForLink(db, link, user.id);
  return { subjectId: link.patientId, input };
};


const buildReportDraft: Builder = async (ctx, db, user, params) => {
  if (audienceOf(user) !== 'doctor') {
    throw new AppError('This agent is for doctors.', 403, 'wrong_audience');
  }
  const study = await panel.getOwned(db, user.id, text(params.study_id));
  if (study.reportStatus === 'signed') {
    throw new AppError("This report is signed and can't be redrafted.", 409, 'signed');
  }
  const findings = ehr.findingsOf(study.findingsJson);
  if (study.status !== 'completed' || !findings) {
    throw new AppError("There's no AI result to draft from yet. Run the analysis first.", 409, 'no_result');
  }
  const detail = panel.serializeStudy(study, await ctx.inference.availability());
  return {
    subjectId: study.patientUserId,
    input: {
      study: {
        modality: detail.modality,
        analyzer_name: detail.analyzer_name,
        severity: detail.severity,
        primary_finding: detail.primary_finding,
        model_name: detail.model_name,
        findings: findingsForAgents(findings),
      },
      // The indication text stays here: it is free text that may name the patient.
    },
  };
};


const BUILDERS: Readonly<Record<string, Builder>> = {
  report_explainer: buildReportExplainer,
  consult_brief: buildConsultBrief,
  report_draft: buildReportDraft,
};

// ---------------------------------------------------------------------------------- runs

export function serializeRun(run: AgentRun) {
  return {
    id: run.id,
    agent: run.agent,
    version: run.version,
    status: run.status,
    output: parseJson<unknown>(run.outputJson, null),
    error: run.error,
    llm_used: run.llmUsed,
    guard: run.guard,
    review_decision: run.reviewDecision,
    created_at: iso(run.createdAt),
    duration_ms: run.durationMs,
  };
}


function cleanParams(params: Input): Record<string, unknown> {
  return Object.fromEntries(
    PARAM_KEYS.filter((k) => k in params)
      .sort()
      .map((k) => [k, params[k]]),
  );
}


/** Validate and record a run, then queue it (the worker calls the agents service). */
export async function startRun(
  ctx: AppContext,
  session: Session,
  user: User,
  key: string,
  params: Input,
  options: { forAiClient?: boolean } = {},
): Promise<AgentRun> {
  const spec = CATALOG[key];
  const builder = BUILDERS[key];
  if (!spec || !builder) {
    throw new AppError('Unknown agent.', 404, 'unknown_agent');
  }
  if (spec.audience !== audienceOf(user)) {
    throw new AppError("This agent isn't available for your account.", 403, 'wrong_audience');
  }
  if (!isEnabled(ctx, key)) {
    throw new AppError('This agent is switched off right now.', 503, 'agent_disabled');
  }
  const { subjectId } = await builder(ctx, session.db, user, params); // permission check now, answer now
  if (options.forAiClient && subjectId && !(await consented(session.db, subjectId))) {
    // The result would go to an AI assistant outside MIPAAS: the patient's AI consent applies.
    throw new AppError(
      "This patient hasn't allowed AI processing of their record, so it can't be sent to an AI assistant.",
      409,
      'consent_required',
    );
  }
  const [run] = await session.db
    .insert(agentRuns)
    .values({
      agent: key,
      version: spec.version,
      actorId: user.id,
      subjectId,
      status: 'queued',
      paramsJson: JSON.stringify(cleanParams(params)),
    })
    .returning();
  if (!run) {
    throw new Error('insert returned no row');
  }
  session.afterCommit(async () => {
    try {
      await ctx.queue.enqueue('agents.run', { runId: run.id }, { jobId: `agent-${run.id}` });
    } catch (error) {
      // Not queued (Redis unreachable): fail the run now instead of at the ten-minute stale check.
      await ctx.database.db
        .update(agentRuns)
        .set({ status: 'failed', error: 'The agent could not be started. Try again in a minute.' })
        .where(and(eq(agentRuns.id, run.id), eq(agentRuns.status, 'queued')));
      throw error;
    }
  });
  return run;
}


/** The `agents.run` job: rebuild the input under the actor's current rights, call the service, save. */
export async function executeRun(ctx: AppContext, runId: string): Promise<void> {
  const db = ctx.database.db;
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (!run || (run.status !== 'queued' && run.status !== 'running')) {
    return;
  }
  const started = performance.now();
  await db.update(agentRuns).set({ status: 'running' }).where(eq(agentRuns.id, runId));
  let status = 'succeeded';
  let error: string | null = null;
  let result: Record<string, unknown> | null = null;
  try {
    const [actor] = run.actorId ? await db.select().from(users).where(eq(users.id, run.actorId)) : [];
    const builder = BUILDERS[run.agent];
    if (!actor?.isActive || !builder) {
      throw new AppError('The person who started this run can no longer use it.', 403, 'forbidden');
    }
    const built = await builder(ctx, db, actor, parseJson<Input>(run.paramsJson, {}));
    result = await ctx.agents.run(run.agent, {
      input: built.input,
      llm_allowed: await consented(db, built.subjectId),
    });
  } catch (caught) {
    status = 'failed';
    error = caught instanceof AppError ? caught.message : 'The agent failed unexpectedly.';
    if (!(caught instanceof AppError)) {
      ctx.log.error({ err: caught, agent: run.agent, run_id: runId }, 'agent_run_crashed');
    }
  }
  const meta = (result?._meta ?? {}) as { llm_used?: unknown; llm_model?: unknown; guard?: unknown };
  if (result) {
    delete result._meta;
  }
  await db
    .update(agentRuns)
    .set({
      status,
      error: error?.slice(0, 300) ?? null,
      durationMs: Math.round(performance.now() - started),
      ...(result
        ? {
            outputJson: JSON.stringify(result),
            llmUsed: Boolean(meta.llm_used),
            llmModel:
              typeof meta.llm_model === 'string' && meta.llm_model ? meta.llm_model.slice(0, 80) : null,
            guard: typeof meta.guard === 'string' && meta.guard ? meta.guard.slice(0, 200) : null,
          }
        : {}),
    })
    .where(eq(agentRuns.id, runId));
  ctx.log.info({ agent: run.agent, run_id: runId, status }, 'agent_run_finished');
}


export async function getRun(db: Database, user: User, runId: string): Promise<AgentRun> {
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (run?.actorId !== user.id) {
    throw notFound();
  }
  if (
    (run.status === 'queued' || run.status === 'running') &&
    Date.now() - run.createdAt.getTime() > RUN_STALE_AFTER_MS
  ) {
    const [stale] = await db
      .update(agentRuns)
      .set({ status: 'failed', error: 'The agent took too long and was stopped.' })
      .where(eq(agentRuns.id, run.id))
      .returning();
    return stale ?? run;
  }
  return run;
}


export async function reviewRun(
  db: Database,
  user: User,
  runId: string,
  decision: string,
  finalText: unknown,
): Promise<AgentRun> {
  const run = await getRun(db, user, runId);
  if (!(REVIEW_DECISIONS as readonly string[]).includes(decision)) {
    throw new AppError('decision must be accepted, edited or discarded.', 400, 'agent_error');
  }
  if (run.status !== 'succeeded') {
    throw new AppError('Only a finished run can be reviewed.', 409, 'not_finished');
  }
  const [updated] = await db
    .update(agentRuns)
    .set({
      reviewDecision: decision,
      reviewedAt: new Date(),
      finalText: decision === 'edited' ? text(finalText).slice(0, MAX_FINAL_TEXT) || null : null,
    })
    .where(eq(agentRuns.id, run.id))
    .returning();
  return updated ?? run;
}


// ---------------------------------------------------------------------------------- patient assistant

export const CONTEXT_SECTIONS = ['overview', 'vitals', 'medications', 'reports', 'consultations', 'xrays'];
const CONTEXT_XRAYS = 5;

/** The patient's own record, minimised, for the health assistant. Requires consent: it goes to the chat model. */
export async function patientContext(
  ctx: AppContext,
  session: Session,
  user: User,
  section: string,
  today: string,
) {
  if (user.role !== 'patient') {
    throw new AppError('This is for patient accounts.', 403, 'not_patient');
  }
  if (!isEnabled(ctx, RECORD_ASSISTANT.key)) {
    throw new AppError('This agent is switched off right now.', 503, 'agent_disabled');
  }
  if (!user.aiConsentAt) {
    throw new AppError(
      "The patient hasn't allowed the assistant to read their record. They can turn it on under Account, then AI assistance.",
      409,
      'consent_required',
    );
  }
  if (!CONTEXT_SECTIONS.includes(section)) {
    throw new AppError(`section must be one of ${CONTEXT_SECTIONS.join(', ')}.`, 400, 'agent_error');
  }
  const db = session.db;
  const out: Record<string, unknown> = { section, today };
  if (section === 'overview') {
    out.profile = profileForAgents(ehr.serializeProfile(await ehr.getOrCreateProfile(db, user.id)));
    out.latest_readings = await ehr.latestReadings(db, user.id);
    out.streak_days = await ehr.loggingStreak(db, user.id, today);
    out.adherence_7d = await ehr.adherence(db, user.id, today, 7);
    out.doctors_connected = (await care.linksFor(db, user.id, 'patient', ['active'])).length;
  } else if (section === 'vitals') {
    out.days = 30;
    out.logs = (await ehr.listLogs(db, user.id, 30, today)).map((l) => logForAgents(ehr.serializeLog(l)));
  } else if (section === 'medications') {
    out.today = (await ehr.medicationDay(db, user.id, today)).map((m) => ({
      name: m.medication.name,
      dosage: m.medication.dosage,
      doses: m.doses,
    }));
    out.adherence_7d = await ehr.adherence(db, user.id, today, 7);
    out.adherence_30d = await ehr.adherence(db, user.id, today, 30);
  } else if (section === 'reports') {
    const reports = await panel.serializeForPatient(
      db,
      (await panel.sharedReports(db, user.id)).slice(0, 5),
      { detail: true },
    );
    out.reports = reports.map((r) => ({
      modality: r.modality,
      study_date: r.study_date,
      primary_finding: r.primary_finding,
      severity: r.severity,
      signed_at: r.signed_at,
      impression: 'impression' in r ? r.impression : null,
    }));
  } else if (section === 'consultations') {
    const consults = await care.serializeConsults(
      db,
      (await care.listConsults(db, user.id, 'patient')).slice(0, 10),
      'patient',
    );
    out.consultations = consults.map((c) => ({
      status: c.status,
      mode: c.mode,
      reason: c.reason,
      preferred_at: c.preferred_at,
      scheduled_at: c.scheduled_at,
      doctor_note: c.doctor_note,
    }));
  } else {
    const studies = await ehr.listXrays(db, user.id, CONTEXT_XRAYS);
    out.xrays = await Promise.all(
      studies.map(async (study) => {
        const x = ehr.serializeXray(study, { detail: true });
        const findings = ehr.findingsOf(study.findingsJson);
        const reviews = await care.reviewsFor(db, 'xray_study', study.id);
        // No title, file name or doctor's name: free text.
        return {
          id: x.id,
          taken_on: x.taken_on,
          uploaded_at: x.created_at,
          status: x.status,
          severity: x.severity,
          primary_finding: x.primary_finding,
          flagged_findings: findings?.positive_findings ?? [],
          ai_summary: findings?.clinical_summary ?? null,
          ai_disclaimer: findings?.disclaimer ?? null,
          doctor_reviews: reviews.map((r) => ({
            date: r.createdAt.toISOString().slice(0, 10),
            impression: r.impression,
            recommendation: r.recommendation,
            urgency: r.urgency,
          })),
        };
      }),
    );
  }
  await db.insert(agentRuns).values({
    agent: RECORD_ASSISTANT.key,
    version: RECORD_ASSISTANT.version,
    actorId: user.id,
    subjectId: user.id,
    status: 'succeeded',
    paramsJson: JSON.stringify({ section }),
    llmUsed: true, // this data is for the chat model
  });
  return out;
}


// ---------------------------------------------------------------------------------- measurement

/** Per agent: runs, failures, model use, withheld text, review decisions and the median time. */
export async function stats(ctx: AppContext, db: Database, days = 30) {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await db
    .select()
    .from(agentRuns)
    .where(gte(agentRuns.createdAt, since))
    .orderBy(desc(agentRuns.createdAt));
  const specs = [RECORD_ASSISTANT, ...Object.values(CATALOG)];
  const out = new Map(
    specs.map((spec) => [
      spec.key,
      {
        key: spec.key,
        title: spec.title,
        audience: spec.audience,
        enabled: isEnabled(ctx, spec.key),
        runs: 0,
        failed: 0,
        llm_used: 0,
        withheld: 0,
        accepted: 0,
        edited: 0,
        discarded: 0,
        median_ms: null as number | null,
      },
    ]),
  );
  const durations = new Map<string, number[]>();
  for (const run of rows) {
    const entry = out.get(run.agent);
    if (!entry) {
      continue;
    }
    entry.runs += 1;
    entry.failed += run.status === 'failed' ? 1 : 0;
    entry.llm_used += run.llmUsed ? 1 : 0;
    entry.withheld += run.guard ? 1 : 0;
    if (
      run.reviewDecision === 'accepted' ||
      run.reviewDecision === 'edited' ||
      run.reviewDecision === 'discarded'
    ) {
      entry[run.reviewDecision] += 1;
    }
    if (run.durationMs !== null) {
      durations.set(run.agent, [...(durations.get(run.agent) ?? []), run.durationMs]);
    }
  }
  for (const [key, values] of durations) {
    values.sort((a, b) => a - b);
    const entry = out.get(key);
    if (entry) {
      entry.median_ms = values[Math.floor(values.length / 2)] ?? null;
    }
  }
  return [...out.values()];
}
