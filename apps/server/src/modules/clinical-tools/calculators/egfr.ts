/**
 * eGFR from serum creatinine: the CKD-EPI 2021 equation (race-free), with the KDIGO GFR category.
 *
 * Equation, as published by the National Kidney Foundation:
 *   eGFR = 142 x min(Scr/K, 1)^a x max(Scr/K, 1)^-1.200 x 0.9938^Age x 1.012 [if female]
 *   K = 0.7 (female) or 0.9 (male); a = -0.241 (female) or -0.302 (male)
 *   Scr in mg/dL, IDMS-standardised; eGFR in mL/min/1.73 m2.
 * KDIGO 2024: use of race in eGFR should be avoided (Practice Point 1.2.4.2); a single abnormal
 * eGFR does not establish chronicity, which needs at least 3 months (Practice Points 1.1.3.1-1.1.3.2).
 * GFR categories (KDIGO): G1 >=90, G2 60-89, G3a 45-59, G3b 30-44, G4 15-29, G5 <15.
 */
import { z } from 'zod';
import { SOURCES } from '../sources.ts';

/** mg/dL = umol/L / 88.4 (creatinine 113.12 g/mol). */
const UMOL_PER_MG_DL = 88.4;

export const egfrInput = z.object({
  serum_creatinine: z.number().positive().max(3000).describe('Serum creatinine (IDMS-standardised)'),
  unit: z.enum(['mg/dL', 'umol/L']).default('mg/dL').describe('Unit of serum_creatinine'),
  age: z.number().int().min(18).max(120).describe('Age in years (the equation is for adults)'),
  sex: z.enum(['female', 'male']).describe('Sex used by the equation'),
});
export type EgfrInput = z.infer<typeof egfrInput>;

const CATEGORIES = [
  { min: 90, category: 'G1', label: 'Normal or high' },
  { min: 60, category: 'G2', label: 'Mildly decreased' },
  { min: 45, category: 'G3a', label: 'Mildly to moderately decreased' },
  { min: 30, category: 'G3b', label: 'Moderately to severely decreased' },
  { min: 15, category: 'G4', label: 'Severely decreased' },
  { min: 0, category: 'G5', label: 'Kidney failure' },
] as const;

export function ckdEpi2021(scrMgDl: number, age: number, sex: 'female' | 'male'): number {
  const kappa = sex === 'female' ? 0.7 : 0.9;
  const alpha = sex === 'female' ? -0.241 : -0.302;
  const ratio = scrMgDl / kappa;
  return (
    142 *
    Math.min(ratio, 1) ** alpha *
    Math.max(ratio, 1) ** -1.2 *
    0.9938 ** age *
    (sex === 'female' ? 1.012 : 1)
  );
}


export function egfr(input: EgfrInput) {
  const scr = input.unit === 'umol/L' ? input.serum_creatinine / UMOL_PER_MG_DL : input.serum_creatinine;
  const value = ckdEpi2021(scr, input.age, input.sex);
  const rounded = Math.round(value);
  const category = CATEGORIES.find((c) => rounded >= c.min) ?? CATEGORIES[CATEGORIES.length - 1];
  return {
    egfr: rounded,
    unit: 'mL/min/1.73 m2',
    equation: 'CKD-EPI 2021 creatinine (race-free)',
    serum_creatinine_mg_dl: Math.round(scr * 100) / 100,
    gfr_category: category?.category ?? 'G5',
    gfr_category_label: category?.label ?? 'Kidney failure',
    notes: [
      'A single eGFR does not establish chronic kidney disease: chronicity needs 3 months or more (KDIGO 2024, Practice Points 1.1.3.1-1.1.3.2).',
      'Staging uses the GFR category together with albuminuria (urine ACR); albuminuria is not part of this calculation.',
      'Race is not used (KDIGO 2024, Practice Point 1.2.4.2). Creatinine must be IDMS-standardised.',
    ],
    sources: [SOURCES.ckdEpi2021, SOURCES.kdigo2024],
  };
}
