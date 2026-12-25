/**
 * Upload handling: multipart parsing with hard limits, content sniffing and structural checks.
 *
 * The declared content type and file name are never trusted: the type comes from the file's own
 * signature (magic bytes), and images are checked structurally before they are stored, so a
 * renamed script or a truncated file is refused at the door.
 */
/// <reference types="@fastify/multipart" />
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { AppError } from './errors.ts';

export interface Sniffed {
  contentType: 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/webp' | 'application/dicom';
  extension: '.pdf' | '.png' | '.jpg' | '.webp' | '.dcm';
}

export interface UploadedForm {
  fields: Record<string, string>;
  file: { filename: string; blob: Buffer } | null;
}

export function sniffType(blob: Buffer): Sniffed | null {
  if (blob.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { contentType: 'application/pdf', extension: '.pdf' };
  }
  if (blob.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { contentType: 'image/png', extension: '.png' };
  }
  if (blob[0] === 0xff && blob[1] === 0xd8 && blob[2] === 0xff) {
    return { contentType: 'image/jpeg', extension: '.jpg' };
  }
  if (
    blob.subarray(0, 4).toString('latin1') === 'RIFF' &&
    blob.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return { contentType: 'image/webp', extension: '.webp' };
  }
  if (blob.length > 132 && blob.subarray(128, 132).toString('latin1') === 'DICM') {
    return { contentType: 'application/dicom', extension: '.dcm' };
  }
  return null;
}


/** Structural check that an image can plausibly be decoded (the model service decodes it fully). */
export function looksLikeImage(blob: Buffer, sniffed: Sniffed): boolean {
  switch (sniffed.contentType) {
    case 'image/png':
      // Signature, then the IHDR chunk with non-zero width and height.
      return (
        blob.length > 33 &&
        blob.subarray(12, 16).toString('latin1') === 'IHDR' &&
        blob.readUInt32BE(16) > 0 &&
        blob.readUInt32BE(20) > 0
      );
    case 'image/jpeg':
      // A start-of-frame marker (baseline, extended or progressive) must appear.
      return (
        blob.includes(Buffer.from([0xff, 0xc0])) ||
        blob.includes(Buffer.from([0xff, 0xc1])) ||
        blob.includes(Buffer.from([0xff, 0xc2]))
      );
    case 'image/webp':
      return ['VP8 ', 'VP8L', 'VP8X'].includes(blob.subarray(12, 16).toString('latin1'));
    case 'application/dicom':
      // Pixel Data (7FE0,0010) in little-endian element order.
      return blob.includes(Buffer.from([0xe0, 0x7f, 0x10, 0x00]));
    case 'application/pdf':
      return false;
  }
}


export function sha256Hex(blob: Buffer): string {
  return createHash('sha256').update(blob).digest('hex');
}


/** The base name of an uploaded file with anything unusual replaced, at most 200 characters. */
export function safeFilename(name: string): string {
  const base = (name || 'upload').split(/[\\/]/u).pop() ?? 'upload';
  const cleaned = base.replace(/[^\p{L}\p{N}_.\- ]+/gu, '_').trim();
  return (cleaned || 'upload').slice(0, 200);
}


/**
 * Read a multipart form with exactly one file. Limits: the file size, 30 text fields of at most
 * 16 kB each. Throws the API's usual errors for a missing, empty or oversized file.
 */
export async function readMultipart(request: FastifyRequest, maxBytes: number): Promise<UploadedForm> {
  const fields: Record<string, string> = {};
  let file: UploadedForm['file'] = null;
  const parts = request.parts({
    limits: { fileSize: maxBytes, files: 1, fields: 30, fieldSize: 16_384, parts: 40 },
  });
  try {
    for await (const part of parts) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file' || file) {
          part.file.resume();
          continue;
        }
        const blob = await part.toBuffer();
        file = { filename: part.filename, blob };
      } else if (typeof part.value === 'string') {
        fields[part.fieldname] = part.value;
      }
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new AppError(
        `Files must be ${Math.floor(maxBytes / (1024 * 1024))} MB or smaller.`,
        413,
        'PAYLOAD_TOO_LARGE',
      );
    }
    throw error;
  }
  return { fields, file };
}


/** The uploaded file's bytes, or the API's error for a missing or empty upload. */
export function requireFile(form: UploadedForm): { filename: string; blob: Buffer } {
  if (!form.file?.filename) {
    throw new AppError('Choose a file to upload.', 400, 'BAD_REQUEST');
  }
  if (form.file.blob.length === 0) {
    throw new AppError('The file is empty.', 400, 'BAD_REQUEST');
  }
  return form.file;
}
