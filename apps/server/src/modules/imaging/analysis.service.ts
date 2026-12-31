/**
 * Running an imaging analysis (the `imaging.analyze` job).
 *
 * The upload request stores the file, saves the row as `processing` and queues the job; the
 * worker reads the file, asks the model service for a reading, stores the preview and attention
 * map, and writes the result in one short transaction. No database connection is held while the
 * model runs (the earlier API held a transaction open for the whole 10-20 s inference).
 *
 * Outcomes:  completed | failed (unreadable file, or the model failed on every attempt)
 *            | pending (doctor studies only: no model installed yet; re-run later)
 * Results are only ever what a real model produced; nothing here invents findings.
 */
import { and, eq } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import { inTransaction } from '../../db/session.ts';
import {
  doctorStudies,
  users,
  xrayStudies,
  type DoctorStudy,
  type XrayStudy,
} from '../../db/schema/index.ts';
import type { JobContext, JobPayloads } from '../../jobs/queue.ts';
import type { FileStore } from '../../lib/files.ts';
import { alertOnScreening } from '../care/care.service.ts';
import type { FindingsPayload } from '../patient/ehr.service.ts';
import { getAnalyzer, SEVERITIES, STATUS, type Analyzer } from './analyzers.ts';
import { InferenceError, type InferenceResult } from './inference.client.ts';

const PATIENT_FAILURE = "We saved your X-ray but couldn't analyse it. Please try again later.";
const DOCTOR_FAILURE = "The study was saved but couldn't be analysed. Try running the analysis again.";

type Row = Pick<
  XrayStudy,
  | 'id'
  | 'userId'
  | 'status'
  | 'storagePath'
  | 'originalFilename'
  | 'contentType'
  | 'previewPath'
  | 'heatmapPath'
>;

interface Outcome {
  status: string;
  error: string | null;
  result?: ResultColumns;
}

interface ResultColumns {
  previewPath: string | null;
  heatmapPath: string | null;
  segmentationMaskPath: string | null;
  primaryFinding: string | null;
  severity: string | null;
  modelName: string;
  modelVersion: string | null;
  findingsJson: string;
  analyzedAt: Date;
}

function pendingMessage(analyzer: Analyzer): string {
  return (
    `No trained model is installed for ${analyzer.display_name} yet. ` +
    'The study is saved and can be analysed once one is available.'
  );
}


function deriveModelVersion(result: InferenceResult): string | null {
  const direct = result.model_version?.trim();
  if (direct) {
    return direct.slice(0, 80);
  }
  const sep = result.model_name.lastIndexOf(' · ');
  if (sep !== -1) {
    const tail = result.model_name.slice(sep + 3).trim();
    if (tail) {
      return tail.slice(0, 80);
    }
  }
  return null;
}


function findingsPayload(result: InferenceResult): FindingsPayload {
  return {
    pathologies: result.findings.map((f) => ({
      name: f.name,
      probability: f.probability,
      threshold: f.threshold,
      positive: f.positive,
      description: f.description,
    })),
    positive_findings: result.findings.filter((f) => f.positive).map((f) => f.name),
    clinical_summary: result.clinical_summary,
    recommended_actions: result.recommended_actions,
    disclaimer: result.disclaimer,
    ...(result.measurements.length > 0 ? { measurements: result.measurements } : {}),
    ...(result.structured_assessment ? { structured_assessment: result.structured_assessment } : {}),
  };
}


function decodePng(value: string | null): Buffer | null {
  if (!value) {
    return null;
  }
  const comma = value.indexOf(',');
  const blob = Buffer.from(comma === -1 ? value : value.slice(comma + 1), 'base64');
  return blob.length > 8 ? blob : null;
}


async function storeImages(store: FileStore, row: Row, kind: string, result: InferenceResult) {
  const preview = decodePng(result.preview_png);
  const heatmap = decodePng(result.heatmap_png);
  const mask = decodePng(result.segmentation_mask_png);
  const previewPath = preview ? await store.save(row.userId, kind, preview, '.png') : null;
  const heatmapPath =
    heatmap && !(preview && heatmap.equals(preview))
      ? await store.save(row.userId, kind, heatmap, '.png')
      : null;
  const segmentationMaskPath = mask ? await store.save(row.userId, kind, mask, '.png') : null;
  return { previewPath, heatmapPath, segmentationMaskPath };
}


/** Ask the model for a reading and turn every possible answer into an outcome for the row. */
async function analyse(
  ctx: AppContext,
  store: FileStore,
  row: Row,
  analyzer: Analyzer,
  job: JobContext,
  messages: { failure: string; pending: string | null },
): Promise<Outcome> {
  const blob = await store.read(row.storagePath);
  if (!blob) {
    return { status: STATUS.failed, error: messages.failure };
  }
  try {
    const result = await ctx.inference.analyze(analyzer.id, blob, row.originalFilename, row.contentType);
    const severity = result.severity?.trim().toUpperCase() ?? null;
    const images = await storeImages(store, row, analyzer.modality.toLowerCase(), result);
    return {
      status: STATUS.completed,
      error: null,
      result: {
        ...images,
        primaryFinding: result.primary_finding?.slice(0, 100) ?? null,
        severity: severity && (SEVERITIES as readonly string[]).includes(severity) ? severity : null,
        modelName: result.model_name.slice(0, 100),
        modelVersion: deriveModelVersion(result),
        findingsJson: JSON.stringify(findingsPayload(result)),
        analyzedAt: new Date(),
      },
    };
  } catch (error) {
    if (!(error instanceof InferenceError)) {
      throw error;
    }
    ctx.log.warn(
      { err: error, study_id: row.id, analyzer: analyzer.id, kind: error.kind },
      'study_analysis_failed',
    );
    if (error.kind === 'unavailable') {
      return messages.pending
        ? { status: STATUS.pending, error: messages.pending }
        : { status: STATUS.failed, error: messages.failure };
    }
    if (error.kind === 'transient' && job.attempt < job.maxAttempts) {
      throw error; // the queue retries with backoff
    }
    return { status: STATUS.failed, error: messages.failure };
  }
}


export async function analyzePatientXray(ctx: AppContext, id: string, job: JobContext): Promise<void> {
  const [row] = await ctx.database.db.select().from(xrayStudies).where(eq(xrayStudies.id, id));
  if (row?.status !== STATUS.processing) {
    return; // deleted, or already handled by an earlier attempt
  }
  const analyzer = getAnalyzer('chest_xray');
  const outcome = analyzer
    ? await analyse(ctx, ctx.files.patients, row, analyzer, job, { failure: PATIENT_FAILURE, pending: null })
    : { status: STATUS.failed, error: PATIENT_FAILURE };

  await inTransaction(ctx.database.db, ctx.log, async (session) => {
    const patientResult = outcome.result
      ? {
          previewPath: outcome.result.previewPath,
          heatmapPath: outcome.result.heatmapPath,
          primaryFinding: outcome.result.primaryFinding,
          severity: outcome.result.severity,
          modelName: outcome.result.modelName,
          modelVersion: outcome.result.modelVersion,
          findingsJson: outcome.result.findingsJson,
          analyzedAt: outcome.result.analyzedAt,
        }
      : {};
    const [updated] = await session.db
      .update(xrayStudies)
      .set({ status: outcome.status, error: outcome.error, ...patientResult })
      .where(and(eq(xrayStudies.id, id), eq(xrayStudies.status, STATUS.processing)))
      .returning();
    if (!updated) {
      return; // deleted while the model was running
    }
    const [patient] = await session.db.select().from(users).where(eq(users.id, updated.userId));
    if (patient) {
      await alertOnScreening(ctx, session, patient, updated);
    }
    // The patient assistant hears about it once the row is saved (modules/events).
    session.afterCommit(() =>
      ctx.events.publish(updated.userId, 'xray.added', {
        study_id: updated.id,
        status: updated.status,
        severity: updated.severity,
      }),
    );
  });
  if (outcome.result) {
    await ctx.files.patients.delete(row.previewPath, row.heatmapPath);
  }
  ctx.log.info({ study_id: id, status: outcome.status }, 'patient_xray_analysed');
}


export async function analyzeDoctorStudy(ctx: AppContext, id: string, job: JobContext): Promise<void> {
  const [row] = await ctx.database.db.select().from(doctorStudies).where(eq(doctorStudies.id, id));
  if (row?.status !== STATUS.processing || row.reportStatus === 'signed') {
    return;
  }
  const analyzer = getAnalyzer(row.analyzerId);
  const outcome: Outcome = analyzer
    ? await analyse(ctx, ctx.files.doctors, row, analyzer, job, {
        failure: DOCTOR_FAILURE,
        pending: pendingMessage(analyzer),
      })
    : { status: STATUS.failed, error: DOCTOR_FAILURE };
  const updated = await ctx.database.db
    .update(doctorStudies)
    .set({ status: outcome.status, error: outcome.error, ...(outcome.result ?? {}) })
    .where(and(eq(doctorStudies.id, id), eq(doctorStudies.status, STATUS.processing)))
    .returning({ id: doctorStudies.id });
  if (outcome.result && updated.length > 0) {
    await ctx.files.doctors.delete(row.previewPath, row.heatmapPath, row.segmentationMaskPath);
  }
  ctx.log.info({ study_id: id, status: outcome.status }, 'doctor_study_analysed');
}


export async function runImagingJob(
  ctx: AppContext,
  data: JobPayloads['imaging.analyze'],
  job: JobContext,
): Promise<void> {
  try {
    if (data.target === 'patient_xray') {
      await analyzePatientXray(ctx, data.id, job);
    } else {
      await analyzeDoctorStudy(ctx, data.id, job);
    }
  } catch (error) {
    if (job.attempt >= job.maxAttempts) {
      // Last attempt: never leave a study stuck in "processing".
      await markFailed(ctx, data.target, data.id);
    }
    throw error;
  }
}


/** Mark a study that is still `processing` as failed, with the message its owner sees. */
async function markFailed(
  ctx: AppContext,
  target: JobPayloads['imaging.analyze']['target'],
  id: string,
): Promise<void> {
  const failed = {
    status: STATUS.failed,
    error: target === 'patient_xray' ? PATIENT_FAILURE : DOCTOR_FAILURE,
  };
  const table = target === 'patient_xray' ? xrayStudies : doctorStudies;
  await ctx.database.db
    .update(table)
    .set(failed)
    .where(and(eq(table.id, id), eq(table.status, STATUS.processing)))
    .catch((error: unknown) => {
      ctx.log.error({ err: error, target, id }, 'analysis_mark_failed_error');
    });
}


/**
 * Queue an analysis and wait up to ANALYSIS_WAIT_MS for it, so most uploads answer with the result.
 * When the job cannot be queued (Redis unreachable) the study is marked failed at once, so it never
 * shows "processing" with no job behind it; doctors can re-run it, patients upload again.
 */
export async function queueAnalysis(
  ctx: AppContext,
  target: JobPayloads['imaging.analyze']['target'],
  id: string,
): Promise<boolean> {
  let handle: Awaited<ReturnType<AppContext['queue']['enqueue']>>;
  try {
    handle = await ctx.queue.enqueue('imaging.analyze', { target, id });
  } catch (error) {
    ctx.log.error({ err: error, target, id }, 'analysis_not_queued');
    await markFailed(ctx, target, id);
    return true;
  }
  return handle.waitUntilFinished(ctx.config.ANALYSIS_WAIT_MS);
}


export type { DoctorStudy };
