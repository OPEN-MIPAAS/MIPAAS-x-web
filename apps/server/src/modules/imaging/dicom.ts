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


export type DicomMetadata = Record<string, string | number>;

const METADATA_TAGS: readonly [string, string][] = [
  ['x00080060', 'Modality'],
  ['x00080020', 'StudyDate'],
  ['x00081030', 'StudyDescription'],
  ['x0008103e', 'SeriesDescription'],
  ['x00080070', 'Manufacturer'],
  ['x00180015', 'BodyPartExamined'],
  ['x00180050', 'SliceThickness'],
  ['x00280030', 'PixelSpacing'],
  ['x00280004', 'PhotometricInterpretation'],
  ['x00280008', 'NumberOfFrames'],
  ['x00281050', 'WindowCenter'],
  ['x00281051', 'WindowWidth'],
  ['x00101010', 'PatientAge'],
  ['x00100040', 'PatientSex'],
];

/** Read non-identifying technical DICOM header tags for the metadata inspector. */
export function dicomMetadata(blob: Buffer): DicomMetadata {
  let dataSet: ReturnType<typeof dicomParser.parseDicom>;
  try {
    dataSet = dicomParser.parseDicom(new Uint8Array(blob), { untilTag: 'x7fe00010' });
  } catch {
    return {};
  }
  const out: DicomMetadata = {};
  for (const [id, label] of METADATA_TAGS) {
    try {
      const value = dataSet.string(id)?.trim();
      if (value) {
        out[label] = value.slice(0, 120);
      }
    } catch {
      // Missing or non-string tag; omit cleanly.
    }
  }
  for (const [id, label] of [
    ['x00280010', 'Rows'],
    ['x00280011', 'Columns'],
    ['x00280100', 'BitsAllocated'],
  ] as const) {
    try {
      const value = dataSet.uint16(id);
      if (value !== undefined) {
        out[label] = value;
      }
    } catch {
      // Missing uint16 tag; omit cleanly.
    }
  }
  return out;
}
