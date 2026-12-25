/**
 * Clinical tools for doctors: validated calculators and record tools, in one catalogue.
 *
 * Each tool declares its input as a zod schema; the catalogue publishes it as JSON Schema
 * (draft 2020-12) so any client, including the MCP server (apps/mcp), builds its forms or tool
 * definitions from the API instead of copying them. Calculators are deterministic and cite their
 * sources in every result; record tools read only what a patient shared over an active care link.
 */
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { User } from '../../db/schema/index.ts';
import { getOwned } from '../doctor/panel.service.ts';
import { cha2ds2va, cha2ds2vaInput } from './calculators/cha2ds2va.ts';
import { egfr, egfrInput } from './calculators/egfr.ts';
import { news2, news2Input } from './calculators/news2.ts';
import {
  linkForDoctor,
  patientTimeline,
  priorComparison,
  priorComparisonInput,
  timelineInput,
} from './record-tools.ts';

export interface ToolRun {
  result: unknown;
  /** The patient whose data the result contains (consent applies when it goes to an AI client). */
  subjectId: string | null;
  audit: Record<string, unknown>;
}

interface ToolDef<S extends z.ZodType> {
  key: string;
  title: string;
  description: string;
  kind: 'calculator' | 'record';
  input: S;
  run(ctx: AppContext, db: Database, doctor: User, input: z.output<S>): Promise<ToolRun>;
}

function tool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def;
}


const TOOLS = [
  tool({
    key: 'news2',
    title: 'NEWS2 early warning score',
    description:
      'National Early Warning Score 2 (Royal College of Physicians, 2017) from seven observations, with the clinical-risk band and response from Chart 2.',
    kind: 'calculator',
    input: news2Input,
    run: (_ctx, _db, _doctor, input) => Promise.resolve({ result: news2(input), subjectId: null, audit: {} }),
  }),
  tool({
    key: 'egfr_ckd_epi_2021',
    title: 'eGFR (CKD-EPI 2021)',
    description:
      'Estimated GFR from serum creatinine with the race-free CKD-EPI 2021 equation, and the KDIGO GFR category.',
    kind: 'calculator',
    input: egfrInput,
    run: (_ctx, _db, _doctor, input) => Promise.resolve({ result: egfr(input), subjectId: null, audit: {} }),
  }),
  tool({
    key: 'cha2ds2_va',
    title: 'CHA2DS2-VA (atrial fibrillation)',
    description:
      'Stroke-risk score for atrial fibrillation from the 2024 ESC guideline, with the guideline statement for the score.',
    kind: 'calculator',
    input: cha2ds2vaInput,
    run: (_ctx, _db, _doctor, input) =>
      Promise.resolve({ result: cha2ds2va(input), subjectId: null, audit: {} }),
  }),
  tool({
    key: 'patient_timeline',
    title: 'Patient timeline',
    description:
      "What happened in a care-linked patient's shared record, newest first: out-of-range readings, medicines started or ended, screenings, reviews, consultations and reports.",
    kind: 'record',
    input: timelineInput,
    run: async (_ctx, db, doctor, input) => {
      const link = await linkForDoctor(db, input.link_id, doctor.id);
      return {
        result: await patientTimeline(db, link, input.days),
        subjectId: link.patientId,
        audit: { link_id: link.id },
      };
    },
  }),
  tool({
    key: 'prior_comparison',
    title: 'Compare with prior screenings',
    description:
      "Compares a study's AI findings with the patient's previous screening: which findings are new, persistent or no longer flagged, with the score change.",
    kind: 'record',
    input: priorComparisonInput,
    run: async (_ctx, db, doctor, input) => {
      const study = await getOwned(db, doctor.id, input.study_id);
      const result = await priorComparison(db, doctor.id, study.id);
      return { result, subjectId: study.patientUserId, audit: { study_id: study.id } };
    },
  }),
] as const;

type AnyTool = ToolDef<z.ZodType>;

export function findTool(key: string): AnyTool | null {
  return (TOOLS as readonly AnyTool[]).find((t) => t.key === key) ?? null;
}


export function toolCatalog() {
  return (TOOLS as readonly AnyTool[]).map((t) => ({
    key: t.key,
    title: t.title,
    description: t.description,
    kind: t.kind,
    reads_patient_data: t.kind === 'record',
    input_schema: z.toJSONSchema(t.input, { io: 'input' }),
  }));
}
