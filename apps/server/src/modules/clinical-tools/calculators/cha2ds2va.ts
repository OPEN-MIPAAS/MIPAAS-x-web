/**
 * CHA2DS2-VA stroke-risk score in atrial fibrillation (2024 ESC AF guideline, Table 10).
 *
 *   C  chronic heart failure                          1
 *   H  hypertension                                   1
 *   A  age 75 years or above                          2
 *   D  diabetes mellitus                              1
 *   S  prior stroke, TIA or arterial thromboembolism  2
 *   V  vascular disease                               1
 *   A  age 65-74 years                                1
 * The score has no criterion for birth sex or gender (section 6.1.1).
 * Section 6.1.1, "pending further trials in lower risk patients": oral anticoagulants are
 * recommended with a score of 2 or more, and should be considered with a score of 1.
 */
import { z } from 'zod';
import { SOURCES } from '../sources.ts';

export const cha2ds2vaInput = z.object({
  age: z.number().int().min(18).max(120).describe('Age in years'),
  chronic_heart_failure: z
    .boolean()
    .describe('Symptoms or signs of heart failure irrespective of LVEF, or asymptomatic LVEF 40% or less'),
  hypertension: z
    .boolean()
    .describe(
      'Resting blood pressure >140/90 mmHg on at least two occasions, or current antihypertensive treatment',
    ),
  diabetes: z.boolean().describe('Type 1 or type 2 diabetes, or glucose-lowering treatment'),
  prior_stroke_tia_thromboembolism: z.boolean().describe('Previous stroke, TIA or arterial thromboembolism'),
  vascular_disease: z
    .boolean()
    .describe(
      'Coronary disease (prior MI, angina, revascularisation, significant CAD) or peripheral vascular disease',
    ),
});
export type Cha2ds2vaInput = z.infer<typeof cha2ds2vaInput>;

export function cha2ds2va(input: Cha2ds2vaInput) {
  const items = {
    chronic_heart_failure: input.chronic_heart_failure ? 1 : 0,
    hypertension: input.hypertension ? 1 : 0,
    age_75_or_above: input.age >= 75 ? 2 : 0,
    diabetes: input.diabetes ? 1 : 0,
    prior_stroke_tia_thromboembolism: input.prior_stroke_tia_thromboembolism ? 2 : 0,
    vascular_disease: input.vascular_disease ? 1 : 0,
    age_65_to_74: input.age >= 65 && input.age <= 74 ? 1 : 0,
  };
  const score = Object.values(items).reduce((sum, points) => sum + points, 0);
  let guideline: string;
  if (score >= 2) {
    guideline = 'Oral anticoagulants are recommended (score of 2 or more).';
  } else if (score === 1) {
    guideline = 'Oral anticoagulants should be considered (score of 1).';
  } else {
    guideline = 'Below the scores the guideline uses for oral anticoagulation (1, and 2 or more).';
  }
  return {
    score,
    max_score: 8,
    items,
    guideline_statement: guideline,
    notes: [
      'For patients with atrial fibrillation. The guideline makes these statements "pending further trials in lower risk patients".',
      'Weigh bleeding risk and the individual patient; the score informs, it does not decide.',
    ],
    sources: [SOURCES.esc2024Af],
  };
}
