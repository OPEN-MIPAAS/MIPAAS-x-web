/**
 * The clinician toolset: tools a doctor's AI assistant can use, acting as that doctor through the
 * MIPAAS API. Built on the official MCP TypeScript SDK (v2, MCP specification 2026-07-28).
 *
 * Tools
 *   clinical calculators and record tools   one per entry of GET /doctor/tools; the API owns their
 *                                           logic, sources and JSON Schemas (nothing is duplicated)
 *   list_patients                           care-linked patients, without names or contact details
 *   worklist                                the doctor's studies, without patient identifiers
 *   consult_brief, draft_report             the MIPAAS agents, run through the agents gateway
 *
 * Every tool is read-only for the clinical record (annotations say so), returns structured content
 * plus the same JSON as text, and reports refusals (no consent, scope not shared, not found) as tool
 * errors the assistant can read, per the MCP tools specification.
 */
import {
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type JsonSchemaType,
} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { errorResult, jsonResult } from '../results.ts';
import { ApiError, type Api } from './api.ts';

export const SERVER_INFO = { name: 'mipaas', version: '1.0.0', title: 'MIPAAS clinical tools' };

const INSTRUCTIONS = [
  "These tools act as the signed-in MIPAAS doctor, with that doctor's permissions.",
  'Calculators are deterministic and cite their primary source in every result: quote the source when you use a score.',
  "Record tools and agents only return data a patient shared with this doctor, and only if that patient allowed AI processing; a 'consent_required' error means you must not try to obtain the data another way.",
  'Results are decision support for a clinician, never a diagnosis or a treatment decision.',
].join(' ');

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;
const CATALOG_TTL_MS = 5 * 60_000;

interface CatalogEntry {
  key: string;
  title: string;
  description: string;
  kind: 'calculator' | 'record';
  reads_patient_data: boolean;
  input_schema: JsonSchemaType;
}

interface Run {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  output: unknown;
  error: string | null;
  llm_used: boolean;
}

let catalogCache: { at: number; tools: CatalogEntry[] } | null = null;

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return `${error.message} (${error.type})`;
  }
  return error instanceof Error ? error.message : 'The tool failed.';
}


async function attempt(work: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return jsonResult(await work());
  } catch (error) {
    return errorResult(errorMessage(error));
  }
}


async function catalog(api: Api): Promise<CatalogEntry[]> {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
    return catalogCache.tools;
  }
  try {
    const { tools } = await api.get<{ tools: CatalogEntry[] }>('/doctor/tools');
    catalogCache = { at: Date.now(), tools };
    return tools;
  } catch {
    return []; // not signed in or API unreachable: the static tools still explain why
  }
}


/** Start an agent run and wait for it (the API runs agents as background jobs). */
async function runAgent(
  api: Api,
  key: string,
  params: Record<string, unknown>,
  timeoutMs = 150_000,
): Promise<unknown> {
  const { run } = await api.post<{ run: Run }>(`/agents/${key}/runs`, { params });
  const deadline = Date.now() + timeoutMs;
  let current = run;
  let wait = 500;
  while (current.status === 'queued' || current.status === 'running') {
    if (Date.now() > deadline) {
      throw new Error('The agent is still running; try again in a minute.');
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, 3_000);
    current = (await api.get<{ run: Run }>(`/agents/runs/${current.id}`)).run;
  }
  if (current.status === 'failed') {
    throw new Error(current.error ?? 'The agent failed.');
  }
  return { run_id: current.id, language_model_used: current.llm_used, output: current.output };
}


export async function buildServer(api: Api): Promise<McpServer> {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });

  for (const tool of await catalog(api)) {
    server.registerTool(
      tool.key,
      {
        title: tool.title,
        description: `${tool.description}${tool.reads_patient_data ? " Needs the patient's consent to AI processing." : ' Deterministic; cites its source.'}`,
        inputSchema: fromJsonSchema<Record<string, unknown>>(tool.input_schema),
        annotations: READ_ONLY,
      },
      (args) =>
        attempt(
          async () => (await api.post<{ result: unknown }>(`/doctor/tools/${tool.key}/run`, args)).result,
        ),
    );
  }

  server.registerTool(
    'list_patients',
    {
      title: 'List my patients',
      description:
        'Patients connected to you through MIPAAS care links: the link id to use with other tools, what each patient shares, age and sex. Names and contact details are not included.',
      inputSchema: z.object({ status: z.enum(['active', 'pending', 'all']).default('active') }),
      annotations: READ_ONLY,
    },
    ({ status }) =>
      attempt(async () => {
        const { patients } = await api.get<{
          patients: {
            id: string;
            status: string;
            scopes: string[];
            patient: { age: number | null; sex: string | null } | null;
            unread_messages?: number;
          }[];
        }>(`/doctor/patients?status=${status}`);
        return {
          patients: patients.map((p) => ({
            link_id: p.id,
            status: p.status,
            shares: p.scopes,
            age: p.patient?.age ?? null,
            sex: p.patient?.sex ?? null,
            unread_messages: p.unread_messages ?? 0,
          })),
        };
      }),
  );

  server.registerTool(
    'worklist',
    {
      title: 'My study worklist',
      description:
        'Your imaging studies with their AI screening status and report status, newest first. No patient identifiers.',
      inputSchema: z.object({
        filter: z.enum(['all', 'draft', 'signed', 'urgent', 'pending', 'failed', 'shared']).default('all'),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: READ_ONLY,
    },
    ({ filter, limit }) =>
      attempt(async () => {
        const { studies, total } = await api.get<{
          studies: {
            id: string;
            modality: string | null;
            status: string;
            severity: string | null;
            primary_finding: string | null;
            report_status: string;
            study_date: string | null;
            created_at: string;
            patient_user_id: string | null;
          }[];
          total: number;
        }>(`/doctor/studies?filter=${filter}&page=1&page_size=${limit}`);
        return {
          total,
          studies: studies.map((s) => ({
            study_id: s.id,
            modality: s.modality,
            ai_status: s.status,
            severity: s.severity,
            primary_finding: s.primary_finding,
            report_status: s.report_status,
            study_date: s.study_date,
            uploaded_at: s.created_at,
            linked_to_patient: s.patient_user_id !== null,
          })),
        };
      }),
  );

  server.registerTool(
    'consult_brief',
    {
      title: 'Pre-consultation brief',
      description:
        "One-screen summary of what a patient shared with you, most urgent first (the MIPAAS consult_brief agent). Needs the patient's consent to AI processing.",
      inputSchema: z.object({
        link_id: z.string().min(1).max(64).describe('Care link id from list_patients'),
        consult_id: z.string().max(64).optional().describe('Consultation to brief for'),
        days: z.number().int().min(7).max(366).default(30),
      }),
      annotations: READ_ONLY,
    },
    (args) => attempt(() => runAgent(api, 'consult_brief', args)),
  );

  server.registerTool(
    'draft_report',
    {
      title: 'Draft a report impression',
      description:
        'Draft impression for one of your analysed studies, each finding graded by how far it is above the model threshold (the MIPAAS report_draft agent). You edit and sign it in MIPAAS.',
      inputSchema: z.object({ study_id: z.string().min(1).max(64).describe('Study id from worklist') }),
      annotations: READ_ONLY,
    },
    (args) => attempt(() => runAgent(api, 'report_draft', args)),
  );

  return server;
}


/** For tests: forget the cached tool catalogue. */
export function resetCatalogCache(): void {
  catalogCache = null;
}
