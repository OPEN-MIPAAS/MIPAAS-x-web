/**
 * Client for the model service (apps/inference), which owns the imaging models (PyTorch).
 *
 *   GET  /v1/analyzers                          which analysers are installed and loadable
 *   POST /v1/analyzers/{id}/analyze  (multipart) findings, severity, preview and attention map
 *
 * Calls carry X-Service-Key. Availability is cached briefly so listing analysers on every page
 * costs nothing; the analysis itself is only ever called from a background job.
 */
export interface AnalyzerAvailability {
  id: string;
  available: boolean;
}

export interface InferenceFinding {
  name: string;
  probability: number | null;
  threshold: number | null;
  positive: boolean;
  description: string | null;
}

export interface InferenceMeasurement {
  key: string;
  label: string;
  value: number | string;
  unit?: string | null;
  reference_range?: string | null;
  flag?: 'normal' | 'low' | 'high' | 'critical' | null;
}

export interface StructuredAssessment {
  system: string;
  category: string;
  label?: string | null;
  notes?: string | null;
}

export interface InferenceResult {
  model_name: string;
  model_version: string | null;
  findings: InferenceFinding[];
  primary_finding: string | null;
  severity: string | null;
  clinical_summary: string | null;
  recommended_actions: string[];
  disclaimer: string | null;
  preview_png: string | null;
  heatmap_png: string | null;
  segmentation_mask_png: string | null;
  measurements: InferenceMeasurement[];
  structured_assessment: StructuredAssessment | null;
}

/** Why an analysis did not produce a result. */
export class InferenceError extends Error {
  readonly kind: 'unavailable' | 'rejected' | 'transient';

  constructor(kind: 'unavailable' | 'rejected' | 'transient', message: string) {
    super(message);
    this.name = 'InferenceError';
    this.kind = kind;
  }
}

export interface InferenceClient {
  availability(): Promise<Map<string, boolean>>;
  analyze(analyzerId: string, blob: Buffer, filename: string, contentType: string): Promise<InferenceResult>;
}

const CACHE_MS = 30_000;

export function createInferenceClient(
  baseUrl: string | null,
  serviceKey: string,
  timeoutMs: number,
): InferenceClient {
  let cached: { at: number; value: Map<string, boolean> } | null = null;
  const headers = serviceKey ? { 'x-service-key': serviceKey } : {};

  return {
    async availability() {
      if (!baseUrl) {
        return new Map();
      }
      if (cached && Date.now() - cached.at < CACHE_MS) {
        return cached.value;
      }
      let value = new Map<string, boolean>();
      try {
        const response = await fetch(`${baseUrl}/v1/analyzers`, {
          headers,
          signal: AbortSignal.timeout(3_000),
        });
        if (response.ok) {
          const body = (await response.json()) as { analyzers?: AnalyzerAvailability[] };
          value = new Map((body.analyzers ?? []).map((a) => [a.id, a.available]));
        }
      } catch {
        // Unreachable model service: every analyser is reported unavailable until it answers again.
      }
      cached = { at: Date.now(), value };
      return value;
    },

    async analyze(analyzerId, blob, filename, contentType) {
      if (!baseUrl) {
        throw new InferenceError('unavailable', 'No model service is configured (INFERENCE_URL).');
      }
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(blob)], { type: contentType }), filename);
      let response: Response;
      try {
        response = await fetch(`${baseUrl}/v1/analyzers/${encodeURIComponent(analyzerId)}/analyze`, {
          method: 'POST',
          headers,
          body: form,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new InferenceError(
          'transient',
          `Model service unreachable: ${error instanceof Error ? error.message : 'error'}`,
        );
      }
      const body = (await response.json().catch(() => ({}))) as Partial<InferenceResult> & { error?: string };
      if (response.status === 503) {
        cached = null;
        throw new InferenceError('unavailable', body.error ?? 'The model is not installed.');
      }
      if (
        response.status === 400 ||
        response.status === 404 ||
        response.status === 415 ||
        response.status === 422
      ) {
        throw new InferenceError('rejected', body.error ?? 'The model could not read this file.');
      }
      if (!response.ok) {
        throw new InferenceError('transient', body.error ?? `Model service returned ${response.status}.`);
      }
      return {
        model_name: body.model_name ?? 'unknown model',
        model_version: body.model_version ?? null,
        findings: body.findings ?? [],
        primary_finding: body.primary_finding ?? null,
        severity: body.severity ?? null,
        clinical_summary: body.clinical_summary ?? null,
        recommended_actions: body.recommended_actions ?? [],
        disclaimer: body.disclaimer ?? null,
        preview_png: body.preview_png ?? null,
        heatmap_png: body.heatmap_png ?? null,
        segmentation_mask_png: body.segmentation_mask_png ?? null,
        measurements: body.measurements ?? [],
        structured_assessment: body.structured_assessment ?? null,
      };
    },
  };
}
