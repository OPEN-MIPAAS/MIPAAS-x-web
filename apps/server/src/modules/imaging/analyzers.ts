/**
 * The study types this server can analyse.
 *
 * The catalogue lives here (it describes what clients may upload); whether each analyser's model
 * is installed and loadable comes from the model service (apps/inference). Adding a modality is:
 * add the analyser to the model service, then add its entry and file check here.
 */
import type { AppContext } from '../../context.ts';
import { AppError } from '../../lib/errors.ts';
import { looksLikeImage, sniffType } from '../../lib/uploads.ts';

export const SEVERITIES = ['NORMAL', 'MODERATE', 'HIGH', 'CRITICAL'] as const;
export const URGENT_SEVERITIES = ['HIGH', 'CRITICAL'];

export const STATUS = {
  processing: 'processing',
  pending: 'pending',
  completed: 'completed',
  failed: 'failed',
} as const;
export const RERUNNABLE: string[] = [STATUS.pending, STATUS.failed];

export interface Analyzer {
  id: string;
  modality: string;
  display_name: string;
  description: string;
  extensions: string[];
  /** Whether this file is something the analyser can read (no model needed): null, or the reason it can't. */
  rejects(blob: Buffer): string | null;
}

const CHEST_XRAY: Analyzer = {
  id: 'chest_xray',
  modality: 'XRAY',
  display_name: 'Chest X-ray',
  description:
    'Cardiomegaly, lung opacity, oedema, consolidation, atelectasis, pleural effusion and support devices on a ' +
    'frontal chest radiograph (CheXpert ensemble), with an attention map.',
  extensions: ['dcm', 'dicom', 'png', 'jpg', 'jpeg', 'webp'],
  rejects(blob) {
    const sniffed = sniffType(blob);
    if (!sniffed || sniffed.contentType === 'application/pdf') {
      return 'Please upload a chest X-ray as DICOM (.dcm), PNG or JPEG.';
    }
    if (!looksLikeImage(blob, sniffed)) {
      return sniffed.contentType === 'application/dicom'
        ? 'This DICOM file has no image data.'
        : 'Invalid or unreadable image file.';
    }
    return null;
  },
};

const ANALYZERS: readonly Analyzer[] = [CHEST_XRAY];

export function getAnalyzer(id: string | null | undefined): Analyzer | null {
  return ANALYZERS.find((a) => a.id === id) ?? null;
}


export function listAnalyzers(modality?: string | null): Analyzer[] {
  return modality ? ANALYZERS.filter((a) => a.modality === modality.toUpperCase()) : [...ANALYZERS];
}


export async function describeAnalyzers(ctx: AppContext) {
  const available = await ctx.inference.availability();
  return ANALYZERS.map((a) => ({
    id: a.id,
    modality: a.modality,
    display_name: a.display_name,
    description: a.description,
    extensions: a.extensions,
    available: available.get(a.id) ?? false,
  }));
}


export async function isAvailable(ctx: AppContext, analyzer: Analyzer): Promise<boolean> {
  return (await ctx.inference.availability()).get(analyzer.id) ?? false;
}


/** The analyser for an upload: the one asked for, else the first that accepts the file. */
export function resolveAnalyzer(
  blob: Buffer,
  options: { analyzerId?: string | null; modality?: string | null },
): Analyzer {
  let candidates: Analyzer[];
  if (options.analyzerId) {
    const analyzer = getAnalyzer(options.analyzerId);
    if (!analyzer) {
      throw new AppError(`Unknown analyser: ${options.analyzerId}.`, 422, 'UNKNOWN_ANALYZER');
    }
    candidates = [analyzer];
  } else {
    candidates = listAnalyzers(options.modality);
    if (candidates.length === 0) {
      throw new AppError('No study type is configured on this server.', 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
  }
  const reasons: string[] = [];
  for (const analyzer of candidates) {
    const reason = analyzer.rejects(blob);
    if (reason === null) {
      return analyzer;
    }
    reasons.push(reason);
  }
  const names = candidates.map((a) => a.display_name).join(', ');
  throw new AppError(
    candidates.length === 1 && reasons[0] ? reasons[0] : `This file isn't a supported study (${names}).`,
    415,
    'UNSUPPORTED_MEDIA_TYPE',
  );
}
