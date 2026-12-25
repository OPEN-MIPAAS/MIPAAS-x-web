/**
 * Patient details from a DICOM header (PS3.6 tags), read without decoding pixels. Only values that
 * are actually present are returned; nothing is invented. Parsing stops before Pixel Data.
 *
 *   (0010,0020) PatientID   (0010,0010) PatientName   (0010,1010) PatientAge   (0010,0040) PatientSex
 *   (0008,0020) StudyDate
 */
import { createRequire } from 'node:module';
import type * as DicomParser from 'dicom-parser';

// dicom-parser ships a UMD bundle: load it through require for reliable interop.
const require = createRequire(import.meta.url);
const dicomParser = require('dicom-parser') as typeof DicomParser;

export interface DicomDemographics {
  patientRef?: string;
  patientName?: string;
  patientAge?: number;
  patientSex?: 'male' | 'female' | 'other';
  studyDate?: string;
}

export function dicomDemographics(blob: Buffer): DicomDemographics {
  let dataSet: ReturnType<typeof dicomParser.parseDicom>;
  try {
    dataSet = dicomParser.parseDicom(new Uint8Array(blob), { untilTag: 'x7fe00010' });
  } catch {
    return {};
  }
  const tag = (id: string): string | null => {
    try {
      const value = dataSet.string(id)?.trim();
      return value || null;
    } catch {
      return null;
    }
  };
  const out: DicomDemographics = {};
  const id = tag('x00100020');
  if (id) {
    out.patientRef = id.slice(0, 120);
  }
  const name = tag('x00100010');
  if (name) {
    out.patientName = name.replaceAll('^', ' ').trim().slice(0, 150);
  }
  const age = tag('x00101010'); // e.g. "054Y"
  if (age && /^\d{1,3}Y$/u.test(age)) {
    out.patientAge = Number.parseInt(age, 10);
  }
  const sex = tag('x00100040')?.toUpperCase();
  if (sex === 'M' || sex === 'F' || sex === 'O') {
    out.patientSex = sex === 'M' ? 'male' : sex === 'F' ? 'female' : 'other';
  }
  const studyDate = tag('x00080020');
  if (studyDate && /^\d{8}$/u.test(studyDate)) {
    const iso = `${studyDate.slice(0, 4)}-${studyDate.slice(4, 6)}-${studyDate.slice(6, 8)}`;
    if (!Number.isNaN(Date.parse(`${iso}T00:00:00Z`))) {
      out.studyDate = iso;
    }
  }
  return out;
}
