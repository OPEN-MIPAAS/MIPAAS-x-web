/**
 * Primary sources for every clinical rule in this module. Each calculator returns the sources it
 * used with its result, so a clinician (or an AI assistant) can check the rule against the original.
 * `verified` records when the criteria were checked against the source text.
 */

export interface Source {
  title: string;
  publisher: string;
  year: number;
  url: string;
  doi?: string;
  verified: string;
}

export const SOURCES = {
  news2: {
    title: 'National Early Warning Score (NEWS) 2: Chart 1 (scoring) and Chart 2 (thresholds and triggers)',
    publisher: 'Royal College of Physicians',
    year: 2017,
    url: 'https://www.rcp.ac.uk/improving-care/resources/national-early-warning-score-news-2/',
    verified: '2026-11-24',
  },
  ckdEpi2021: {
    title: 'CKD-EPI Creatinine Equation (2021)',
    publisher: 'National Kidney Foundation',
    year: 2021,
    url: 'https://www.kidney.org/ckd-epi-creatinine-equation-2021',
    verified: '2026-11-24',
  },
  kdigo2024: {
    title:
      'Executive summary of the KDIGO 2024 Clinical Practice Guideline for the Evaluation and Management of Chronic Kidney Disease',
    publisher: 'Kidney International 105:684-701',
    year: 2024,
    url: 'https://kdigo.org/guidelines/ckd-evaluation-and-management/',
    doi: '10.1016/j.kint.2023.10.016',
    verified: '2026-11-24',
  },
  esc2024Af: {
    title: '2024 ESC Guidelines for the management of atrial fibrillation (Table 10, section 6.1.1)',
    publisher: 'European Heart Journal 45(36):3314-3414',
    year: 2024,
    url: 'https://academic.oup.com/eurheartj/article/45/36/3314/7738779',
    doi: '10.1093/eurheartj/ehae176',
    verified: '2026-11-24',
  },
} as const satisfies Record<string, Source>;
