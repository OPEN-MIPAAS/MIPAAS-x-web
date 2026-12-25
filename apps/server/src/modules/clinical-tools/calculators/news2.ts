/**
 * NEWS2 (National Early Warning Score 2), Royal College of Physicians 2017.
 *
 * Chart 1, the scoring system (score for each parameter):
 *   Respiration rate /min   <=8: 3 | 9-11: 1 | 12-20: 0 | 21-24: 2 | >=25: 3
 *   SpO2 Scale 1 (%)        <=91: 3 | 92-93: 2 | 94-95: 1 | >=96: 0
 *   SpO2 Scale 2 (%)        <=83: 3 | 84-85: 2 | 86-87: 1 | 88-92 or >=93 on air: 0
 *                           93-94 on oxygen: 1 | 95-96 on oxygen: 2 | >=97 on oxygen: 3
 *   Air or oxygen           oxygen: 2 | air: 0
 *   Systolic BP (mmHg)      <=90: 3 | 91-100: 2 | 101-110: 1 | 111-219: 0 | >=220: 3
 *   Pulse /min              <=40: 3 | 41-50: 1 | 51-90: 0 | 91-110: 1 | 111-130: 2 | >=131: 3
 *   Consciousness           Alert: 0 | CVPU (new confusion, voice, pain, unresponsive): 3
 *   Temperature (C)         <=35.0: 3 | 35.1-36.0: 1 | 36.1-38.0: 0 | 38.1-39.0: 1 | >=39.1: 2
 * Chart 2, thresholds and triggers:
 *   aggregate 0-4: low, ward-based response
 *   3 in any single parameter: low-medium, urgent ward-based response
 *   aggregate 5-6: medium, key threshold for urgent response
 *   aggregate 7 or more: high, urgent or emergency response
 */
import { z } from 'zod';
import { SOURCES } from '../sources.ts';

export const news2Input = z.object({
  respiration_rate: z.number().int().min(0).max(80).describe('Breaths per minute'),
  spo2: z.number().int().min(50).max(100).describe('Oxygen saturation, %'),
  spo2_scale: z
    .union([z.literal(1), z.literal(2)])
    .default(1)
    .describe('SpO2 scale: 1 normally; 2 only for hypercapnic respiratory failure, on clinical decision'),
  on_oxygen: z.boolean().describe('Receiving supplemental oxygen (false: breathing air)'),
  systolic_bp: z.number().int().min(30).max(300).describe('Systolic blood pressure, mmHg'),
  pulse: z.number().int().min(10).max(250).describe('Pulse, beats per minute'),
  consciousness: z
    .enum(['alert', 'new_confusion', 'voice', 'pain', 'unresponsive'])
    .describe('ACVPU: alert, or new confusion / responds to voice / to pain / unresponsive'),
  temperature_c: z.number().min(25).max(45).describe('Temperature, degrees Celsius'),
});
export type News2Input = z.infer<typeof news2Input>;

function band(value: number, bands: readonly (readonly [number, number])[], last: number): number {
  for (const [upper, score] of bands) {
    if (value <= upper) {
      return score;
    }
  }
  return last;
}


function spo2Score(spo2: number, scale: 1 | 2, onOxygen: boolean): number {
  if (scale === 1) {
    return band(
      spo2,
      [
        [91, 3],
        [93, 2],
        [95, 1],
      ],
      0,
    );
  }
  if (spo2 <= 83) {
    return 3;
  }
  if (spo2 <= 85) {
    return 2;
  }
  if (spo2 <= 87) {
    return 1;
  }
  if (spo2 <= 92 || !onOxygen) {
    return 0;
  }
  return band(
    spo2,
    [
      [94, 1],
      [96, 2],
    ],
    3,
  );
}


export function news2(input: News2Input) {
  const temperature = Math.round(input.temperature_c * 10) / 10;
  const parameters = {
    respiration_rate: band(
      input.respiration_rate,
      [
        [8, 3],
        [11, 1],
        [20, 0],
        [24, 2],
      ],
      3,
    ),
    spo2: spo2Score(input.spo2, input.spo2_scale, input.on_oxygen),
    air_or_oxygen: input.on_oxygen ? 2 : 0,
    systolic_bp: band(
      input.systolic_bp,
      [
        [90, 3],
        [100, 2],
        [110, 1],
        [219, 0],
      ],
      3,
    ),
    pulse: band(
      input.pulse,
      [
        [40, 3],
        [50, 1],
        [90, 0],
        [110, 1],
        [130, 2],
      ],
      3,
    ),
    consciousness: input.consciousness === 'alert' ? 0 : 3,
    temperature: band(
      temperature,
      [
        [35.0, 3],
        [36.0, 1],
        [38.0, 0],
        [39.0, 1],
      ],
      2,
    ),
  };
  const total = Object.values(parameters).reduce((sum, score) => sum + score, 0);
  const redScore = Object.values(parameters).some((score) => score === 3);

  let risk: 'low' | 'low-medium' | 'medium' | 'high';
  let response: string;
  if (total >= 7) {
    risk = 'high';
    response = 'Urgent or emergency response';
  } else if (total >= 5) {
    risk = 'medium';
    response = 'Key threshold for urgent response';
  } else if (redScore) {
    risk = 'low-medium';
    response = 'Urgent ward-based response';
  } else {
    risk = 'low';
    response = 'Ward-based response';
  }
  return {
    score: total,
    parameters,
    red_score: redScore,
    clinical_risk: risk,
    response,
    notes: [
      'Responses marked urgent in Chart 2 call for a clinician or team competent in assessing acutely ill patients.',
      'Decision support: follow your local escalation protocol.',
    ],
    sources: [SOURCES.news2],
  };
}
