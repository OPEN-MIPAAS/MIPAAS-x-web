/**
 * Tools that read a care-linked patient's record for the doctor.
 *
 * They follow the same rules as the shared-record view: an active care link, only the scopes the
 * patient shared, and output without names, contact details or free text the patient typed. They
 * compute nothing clinical of their own: the timeline orders events; the prior comparison compares
 * the model's scores against the model's own thresholds.
 */
import { and, desc, eq, gte, lt, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/client.ts';
import {
  clinicianReviews,
  consultRequests,
  doctorStudies,
  patientDocuments,
  xrayStudies,
  type CareLink,
} from '../../db/schema/index.ts';
import { AppError } from '../../lib/errors.ts';
import { addDays, iso, todayUtc } from '../../lib/time.ts';
import * as care from '../care/care.service.ts';
import * as panel from '../doctor/panel.service.ts';
import * as ehr from '../patient/ehr.service.ts';

export const timelineInput = z.object({
  link_id: z.string().min(1).max(64).describe('Care link id of the patient'),
  days: z.number().int().min(7).max(366).default(90).describe('How far back to look'),
});

export const priorComparisonInput = z.object({
  study_id: z.string().min(1).max(64).describe("Your study to compare with the patient's earlier screenings"),
});

interface TimelineEvent {
  at: string;
  type: string;
  summary: string;
  ref?: { type: string; id: string };
}

export async function patientTimeline(db: Database, link: CareLink, days: number) {
  care.requireActive(link);
  const scopes = care.scopesOf(link);
  const since = new Date(Date.now() - days * 86_400_000);
  const pid = link.patientId;
  const events: TimelineEvent[] = [];

  if (scopes.includes('vitals')) {
    for (const log of await ehr.listLogs(db, pid, days + 1, addDays(todayUtc(), 1))) {
      for (const alert of care.vitalsAlerts(log)) {
        events.push({ at: log.recordedAt.toISOString(), type: 'vitals.alert', summary: alert });
      }
    }
  }
  if (scopes.includes('medications')) {
    for (const med of await ehr.listMedications(db, pid)) {
      if (med.startDate && med.startDate >= since.toISOString().slice(0, 10)) {
        events.push({
          at: `${med.startDate}T00:00:00.000Z`,
          type: 'medication.started',
          summary: `${med.name}${med.dosage ? ` ${med.dosage}` : ''}`,
        });
      }
      if (med.endDate && med.endDate >= since.toISOString().slice(0, 10)) {
        events.push({ at: `${med.endDate}T00:00:00.000Z`, type: 'medication.ended', summary: med.name });
      }
    }
  }
  if (scopes.includes('xrays')) {
    const xrays = await db
      .select()
      .from(xrayStudies)
      .where(and(eq(xrayStudies.userId, pid), gte(xrayStudies.createdAt, since)))
      .orderBy(desc(xrayStudies.createdAt));
    for (const x of xrays) {
      events.push({
        at: x.createdAt.toISOString(),
        type: 'xray.screening',
        summary: `AI screen ${(x.severity ?? x.status).toLowerCase()}${x.primaryFinding ? `, ${x.primaryFinding}` : ''}`,
        ref: { type: 'xray_study', id: x.id },
      });
    }
    const reviews = await db
      .select()
      .from(clinicianReviews)
      .where(and(eq(clinicianReviews.linkId, link.id), gte(clinicianReviews.createdAt, since)));
    for (const r of reviews) {
      events.push({
        at: r.createdAt.toISOString(),
        type: 'xray.reviewed',
        summary: `Reviewed (${r.urgency})`,
        ref: { type: 'xray_study', id: r.targetId },
      });
    }
  }
  if (scopes.includes('documents')) {
    const docs = await db
      .select({
        id: patientDocuments.id,
        category: patientDocuments.category,
        createdAt: patientDocuments.createdAt,
      })
      .from(patientDocuments)
      .where(and(eq(patientDocuments.userId, pid), gte(patientDocuments.createdAt, since)));
    for (const d of docs) {
      events.push({
        at: d.createdAt.toISOString(),
        type: 'document.added',
        summary: d.category.replaceAll('_', ' '),
        ref: { type: 'document', id: d.id },
      });
    }
  }
  const consults = await db
    .select()
    .from(consultRequests)
    .where(and(eq(consultRequests.linkId, link.id), gte(consultRequests.createdAt, since)));
  for (const c of consults) {
    events.push({
      at: c.createdAt.toISOString(),
      type: `consult.${c.status}`,
      summary: `${c.mode.replace('_', ' ')} consultation`,
      ref: { type: 'consult', id: c.id },
    });
  }
  const studies = await db
    .select()
    .from(doctorStudies)
    .where(
      and(
        eq(doctorStudies.userId, link.doctorId),
        eq(doctorStudies.patientUserId, pid),
        gte(doctorStudies.createdAt, since),
      ),
    );
  for (const s of studies) {
    events.push({
      at: (s.signedAt ?? s.createdAt).toISOString(),
      type: s.reportStatus === 'signed' ? 'report.signed' : 'study.uploaded',
      summary: `${s.modality ?? 'Imaging'}${s.primaryFinding ? `, ${s.primaryFinding}` : ''}`,
      ref: { type: 'doctor_study', id: s.id },
    });
  }
  events.sort((a, b) => b.at.localeCompare(a.at));
  return { link_id: link.id, scopes, days, events };
}


interface Score {
  probability: number | null;
  threshold: number | null;
  positive: boolean;
}

function scoresOf(findingsJson: string | null): Map<string, Score> {
  const findings = ehr.findingsOf(findingsJson);
  return new Map(
    (findings?.pathologies ?? []).map((p) => [
      p.name,
      { probability: p.probability, threshold: p.threshold, positive: p.positive },
    ]),
  );
}


/**
 * Compare a study's AI findings with the patient's previous screenings (the doctor's own earlier
 * studies for this patient, and X-rays the patient uploaded when X-rays are shared).
 */
export async function priorComparison(db: Database, doctorId: string, studyId: string) {
  const study = await panel.getOwned(db, doctorId, studyId);
  if (study.status !== 'completed') {
    throw new AppError('This study has no AI result yet. Run the analysis first.', 409, 'no_result');
  }
  if (!study.patientUserId) {
    throw new AppError(
      'Link the study to a patient first to compare it with their earlier screenings.',
      409,
      'no_patient',
    );
  }
  const link = await care.activeLinkBetween(db, study.patientUserId, doctorId);
  const priors: {
    source: string;
    id: string;
    date: string;
    model: string | null;
    scores: Map<string, Score>;
  }[] = [];

  const ownPrior = await db
    .select()
    .from(doctorStudies)
    .where(
      and(
        eq(doctorStudies.userId, doctorId),
        eq(doctorStudies.patientUserId, study.patientUserId),
        eq(doctorStudies.status, 'completed'),
        eq(doctorStudies.analyzerId, study.analyzerId ?? ''),
        ne(doctorStudies.id, study.id),
        lt(doctorStudies.createdAt, study.createdAt),
      ),
    )
    .orderBy(desc(doctorStudies.createdAt))
    .limit(1);
  for (const s of ownPrior) {
    priors.push({
      source: 'doctor_study',
      id: s.id,
      date: s.studyDate ?? s.createdAt.toISOString().slice(0, 10),
      model: s.modelName,
      scores: scoresOf(s.findingsJson),
    });
  }
  if (link && care.scopesOf(link).includes('xrays') && study.analyzerId === 'chest_xray') {
    const [patientPrior] = await db
      .select()
      .from(xrayStudies)
      .where(
        and(
          eq(xrayStudies.userId, study.patientUserId),
          eq(xrayStudies.status, 'completed'),
          lt(xrayStudies.createdAt, study.createdAt),
        ),
      )
      .orderBy(desc(xrayStudies.createdAt))
      .limit(1);
    if (patientPrior) {
      priors.push({
        source: 'patient_xray',
        id: patientPrior.id,
        date: patientPrior.takenOn ?? patientPrior.createdAt.toISOString().slice(0, 10),
        model: patientPrior.modelName,
        scores: scoresOf(patientPrior.findingsJson),
      });
    }
  }
  priors.sort((a, b) => b.date.localeCompare(a.date));
  const prior = priors[0];
  const current = scoresOf(study.findingsJson);
  if (!prior) {
    return {
      study_id: study.id,
      prior: null,
      findings: [],
      note: 'No earlier completed screening of this patient is available to you.',
    };
  }
  const names = [...new Set([...current.keys(), ...prior.scores.keys()])].sort();
  const findings = names.map((name) => {
    const now = current.get(name);
    const before = prior.scores.get(name);
    const change =
      now?.positive && before?.positive
        ? 'persistent'
        : now?.positive
          ? 'new'
          : before?.positive
            ? 'no longer flagged'
            : 'not flagged';
    const delta =
      now?.probability !== null &&
      now?.probability !== undefined &&
      before?.probability !== null &&
      before?.probability !== undefined
        ? Math.round((now.probability - before.probability) * 1000) / 1000
        : null;
    return {
      finding: name,
      change,
      current: now ?? null,
      prior: before ?? null,
      probability_change: delta,
    };
  });
  const sameModel = prior.model !== null && prior.model === study.modelName;
  return {
    study_id: study.id,
    prior: { source: prior.source, id: prior.id, date: prior.date, model_name: prior.model },
    model_name: study.modelName,
    same_model: sameModel,
    findings,
    note: sameModel
      ? "Scores come from the same model; flags use the model's own thresholds. Confirm any change on the images."
      : 'The two studies were scored by different model versions, so score changes are not directly comparable. Compare the images.',
    analysed_at: iso(study.analyzedAt),
  };
}


export async function linkForDoctor(db: Database, linkId: string, doctorId: string): Promise<CareLink> {
  const link = await care.getLink(db, linkId, doctorId);
  if (link.doctorId !== doctorId) {
    throw new AppError('Not found.', 404, 'NOT_FOUND');
  }
  return link;
}
