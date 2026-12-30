/**
 * Chest X-ray screening: the CheXpert ensemble's targets and the agents around it, mirrored from
 * the model service (apps/inference/mipaas_inference/chest_xray.py) and docs/ai/chest-xray-model.md.
 *
 * The ensemble assesses six findings plus support devices (7 targets). It does not assess
 * pneumothorax, nodules, masses or fractures. Per-target decision thresholds live in the model
 * checkpoint (fitted with Youden's J) and are not recorded in source, so the cut-offs below are
 * illustrative values for the sample walk-through only — never present them as the model's
 * thresholds. The sample studies are illustrative, not real patients or real model output.
 */

export type Pathology =
  | 'Cardiomegaly'
  | 'Lung Opacity'
  | 'Edema'
  | 'Consolidation'
  | 'Atelectasis'
  | 'Pleural Effusion'
  | 'Support Devices';

/** What each target means (DESCRIPTIONS in chest_xray.py). Support Devices is reported, not a finding. */
export const DESCRIPTIONS: Record<Pathology, string> = {
  Cardiomegaly: 'Enlargement of the cardiac silhouette.',
  'Lung Opacity': 'An area of increased density in the lung; many causes (infection, fluid, collapse, mass).',
  Edema: 'Fluid in the lung interstitium or air spaces, often cardiogenic.',
  Consolidation: 'Air spaces filled with fluid, pus, blood or cells; infection is a common cause.',
  Atelectasis: 'Partial collapse or incomplete expansion of lung tissue.',
  'Pleural Effusion': 'Fluid in the pleural space between the lung and the chest wall.',
  'Support Devices': 'Lines, tubes, pacemaker leads or other devices visible on the film.',
};

/**
 * Illustrative cut-offs for the sample studies only. The real per-target thresholds are stored
 * in the checkpoint and are not in source; do not quote these numbers as model thresholds.
 */
export const SAMPLE_THRESHOLDS: Record<Pathology, number> = {
  Cardiomegaly: 0.3,
  'Lung Opacity': 0.3,
  Edema: 0.3,
  Consolidation: 0.3,
  Atelectasis: 0.3,
  'Pleural Effusion': 0.3,
  'Support Devices': 0.3,
};

export const PATHOLOGIES = Object.keys(SAMPLE_THRESHOLDS) as Pathology[];

/** Acute findings (ACUTE in chest_xray.py): flagged at moderate certainty or more, severity is HIGH. */
export const ACUTE: ReadonlySet<Pathology> = new Set(['Edema', 'Consolidation', 'Pleural Effusion', 'Lung Opacity']);

export const label = (p: Pathology) => p;

/** A Grad-CAM attention hot spot, in the 0–100 coordinate space of the film. */
export interface FocusRegion {
  pathology: Pathology;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
}

/** Severity grades the reading uses. CRITICAL is never used: the model cannot see emergency findings. */
export type Priority = 'HIGH' | 'MODERATE' | 'NORMAL';

export interface SampleStudy {
  id: string;
  title: string;
  summary: string;
  accession: string;
  age: string;
  view: 'PA' | 'AP';
  scores: Record<Pathology, number>;
  regions: FocusRegion[];
  effusion?: boolean;
  priority: Priority;
  prior?: string;
  report: Array<{ text: string; finding?: Pathology }>;
  followUp?: string;
}

const base: Record<Pathology, number> = {
  Cardiomegaly: 0.11,
  'Lung Opacity': 0.12,
  Edema: 0.04,
  Consolidation: 0.06,
  Atelectasis: 0.09,
  'Pleural Effusion': 0.08,
  'Support Devices': 0.02,
};

const SCOPE = 'The model assesses six findings and support devices; it does not assess pneumothorax, nodules, masses or fractures.';

export const STUDIES: SampleStudy[] = [
  {
    id: 'acute',
    title: 'Consolidation with effusion',
    summary: 'Acute findings flagged, prompt review',
    accession: 'CR-2041',
    age: '58 F',
    view: 'PA',
    scores: { ...base, Consolidation: 0.74, 'Lung Opacity': 0.68, 'Pleural Effusion': 0.52, Atelectasis: 0.22 },
    regions: [
      { pathology: 'Consolidation', cx: 34, cy: 58, rx: 11, ry: 12 },
      { pathology: 'Pleural Effusion', cx: 30, cy: 74, rx: 10, ry: 6 },
    ],
    effusion: true,
    priority: 'HIGH',
    report: [
      { text: 'PA chest radiograph.' },
      { text: 'Dense consolidation in the right lower zone, with a small right pleural effusion blunting the costophrenic angle.', finding: 'Consolidation' },
      { text: 'Heart size within normal limits.', finding: 'Cardiomegaly' },
      { text: `Impression: consolidation with pleural effusion flagged for prompt clinician review. ${SCOPE}` },
    ],
    followUp: 'Correlate with symptoms and examination; ultrasound can confirm and quantify an effusion if needed.',
  },
  {
    id: 'followup',
    title: 'Cardiomegaly, device in place',
    summary: 'Moderate, compared with prior',
    accession: 'CR-2047',
    age: '71 M',
    view: 'PA',
    scores: { ...base, Cardiomegaly: 0.58, 'Support Devices': 0.81, Edema: 0.18 },
    regions: [
      { pathology: 'Cardiomegaly', cx: 50, cy: 62, rx: 14, ry: 11 },
      { pathology: 'Support Devices', cx: 42, cy: 40, rx: 6, ry: 9 },
    ],
    priority: 'MODERATE',
    prior: 'CR-1733 · 14 months earlier: cardiac silhouette smaller, no device visible.',
    report: [
      { text: 'PA chest radiograph, compared with CR-1733.' },
      { text: 'Enlarged cardiac silhouette, increased since the prior film.', finding: 'Cardiomegaly' },
      { text: 'Support device visible; position to be confirmed on the image.', finding: 'Support Devices' },
      { text: `Impression: cardiomegaly flagged for clinician review. ${SCOPE}` },
    ],
    followUp: 'Assess heart size on the image (projection affects it); echocardiography if enlargement is confirmed and not already known.',
  },
  {
    id: 'normal',
    title: 'No assessed finding flagged',
    summary: 'Normal severity, report ready',
    accession: 'CR-2052',
    age: '28 F',
    view: 'PA',
    scores: { ...base },
    regions: [],
    priority: 'NORMAL',
    report: [
      { text: 'PA chest radiograph.' },
      { text: 'None of the six assessed findings reached its threshold, and no support device was flagged.' },
      { text: `Impression: no assessed finding flagged. ${SCOPE}` },
    ],
  },
];

export const positives = (s: SampleStudy) =>
  PATHOLOGIES.filter((p) => s.scores[p] >= SAMPLE_THRESHOLDS[p]).sort((a, b) => s.scores[b] - s.scores[a]);

export type Autonomy = 'L0' | 'L1' | 'L2';

export const AUTONOMY: Record<Autonomy, string> = {
  L0: 'Suggests only',
  L1: 'Acts after approval',
  L2: 'Acts on non-clinical tasks',
};

export interface PipelineStep {
  key: string;
  name: string;
  kind: 'agent' | 'model';
  autonomy?: Autonomy;
  /** What the step reports for a given study. */
  output: (s: SampleStudy) => string[];
}

/** The order a chest X-ray study moves through the platform. */
export const PIPELINE: PipelineStep[] = [
  {
    key: 'intake',
    name: 'Intake & Quality',
    kind: 'agent',
    autonomy: 'L2',
    output: (s) => [
      `DICOM conformant · modality CR · body part CHEST`,
      `View ${s.view} detected · laterality marker found`,
      'Exposure and positioning acceptable · quality 0.95',
    ],
  },
  {
    key: 'privacy',
    name: 'Consent & Privacy',
    kind: 'agent',
    autonomy: 'L2',
    output: () => ['Consent on file for clinical care', 'Burned-in text and PHI tags removed before inference'],
  },
  {
    key: 'routing',
    name: 'Routing',
    kind: 'agent',
    autonomy: 'L2',
    output: () => [
      'Chest X-ray → CheXpert ensemble (7 targets: 6 findings + support devices)',
      'No substitute model: if the checkpoint is missing, the study waits as pending',
    ],
  },
  {
    key: 'model',
    name: 'CheXpert ensemble inference',
    kind: 'model',
    output: (s) => {
      const pos = positives(s);
      return [
        'DenseNet-121 + EfficientNetV2-S + RAD-DINO ViT-B/14, image and mirror averaged',
        pos.length ? `Above threshold: ${pos.map((p) => `${label(p)} ${s.scores[p].toFixed(2)}`).join(', ')}` : 'No target above its threshold',
        s.regions.length
          ? 'Grad-CAM attention map for the strongest flagged finding (DenseNet-121 member)'
          : 'Attention map: nothing flagged to localise',
      ];
    },
  },
  {
    key: 'triage',
    name: 'Triage & Escalation',
    kind: 'agent',
    autonomy: 'L1',
    output: (s) => {
      const acute = positives(s).filter((p) => ACUTE.has(p));
      return [
        `Severity ${s.priority} · worklist re-ranked for clinician review`,
        acute.length
          ? `Acute finding flagged: ${acute.map(label).join(', ')} · prompt review suggested, awaiting clinician approval`
          : 'No acute finding flagged',
        'CRITICAL is never assigned: the model does not assess pneumothorax, nodules, masses or fractures',
      ];
    },
  },
  {
    key: 'longitudinal',
    name: 'Longitudinal comparison',
    kind: 'agent',
    autonomy: 'L0',
    output: (s) => [s.prior ?? 'No prior chest imaging found'],
  },
  {
    key: 'report',
    name: 'Report drafting',
    kind: 'agent',
    autonomy: 'L0',
    output: (s) => [`${s.report.length} sentences drafted, each grounded in a flagged finding or the scope note`, 'Waiting for radiologist review and e-sign'],
  },
  {
    key: 'referral',
    name: 'Referral & Follow-up',
    kind: 'agent',
    autonomy: 'L1',
    output: (s) => [s.followUp ? `Suggested for the reviewing clinician: ${s.followUp}` : 'No follow-up suggestion triggered'],
  },
  {
    key: 'qa',
    name: 'Model QA',
    kind: 'agent',
    autonomy: 'L0',
    output: () => ['Scores logged for drift monitoring (PSI)', 'Radiologist edits will count toward the override rate'],
  },
];

export const AGENTS: Array<{ name: string; autonomy: Autonomy; role: string }> = [
  { name: 'Intake & Quality', autonomy: 'L2', role: 'Rejects wrong body part, view or laterality, and under-exposed films, before any model sees them.' },
  { name: 'Consent & Privacy', autonomy: 'L2', role: 'Checks purpose-specific consent and strips PHI, including burned-in text on the radiograph.' },
  { name: 'Routing', autonomy: 'L2', role: 'Sends the study to the CheXpert ensemble. Nothing is substituted if the model is unavailable; the study waits as pending.' },
  { name: 'Triage & Escalation', autonomy: 'L1', role: 'Re-ranks the worklist by severity (HIGH, MODERATE, NORMAL — never CRITICAL) and suggests prompt review for acute findings. A human approves it.' },
  { name: 'Longitudinal comparison', autonomy: 'L0', role: 'Finds prior chest films and summarises interval change in the assessed findings.' },
  { name: 'Report drafting', autonomy: 'L0', role: 'Drafts the report in the hospital template, including what the model does not assess. Nothing is sent unsigned.' },
  { name: 'Referral & Follow-up', autonomy: 'L1', role: 'Suggests follow-up for the reviewing clinician to consider, and tracks it until it is closed. It never recommends treatment.' },
  { name: 'Model QA', autonomy: 'L0', role: 'Watches override rates, score drift and per-site scanner differences, and raises alerts.' },
  { name: 'Support', autonomy: 'L0', role: 'Answers PACS, DICOM and API configuration questions for the imaging team.' },
];
