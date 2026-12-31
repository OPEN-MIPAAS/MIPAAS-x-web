import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { users } from '../src/db/schema/index.ts';
import { QueueUnavailableError } from '../src/jobs/queue.ts';
import { linked, signUp, verifiedDoctor } from './helpers/accounts.ts';
import { createTestApp, TINY_PNG, type TestApp } from './helpers/app.ts';

let t: TestApp;
before(async () => {
  t = await createTestApp();
});
after(async () => {
  await t.close();
});

describe('care links', () => {
  it('needs a confirmed e-mail before inviting a doctor', async () => {
    const patient = await signUp(t);
    const doctor = await verifiedDoctor(t);
    await t.db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, patient.id));
    const refused = await patient.client.post('/patient/care-team/invite', { doctor_email: doctor.email });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.type, 'email_unverified');
  });

  it('shows the doctor only the scopes the patient shared, and only while active', async () => {
    const { patient, doctor, linkId } = await linked(t, ['vitals']);
    await patient.client.post('/patient/logs', { systolic: 128, diastolic: 82 });
    const record = await doctor.client.get<{
      scopes: string[];
      vitals: { logs: unknown[] };
      profile?: unknown;
    }>(`/doctor/patients/${linkId}/record`);
    assert.equal(record.status, 200);
    assert.deepEqual(record.body.data.scopes, ['vitals']);
    assert.equal(record.body.data.vitals.logs.length, 1);
    assert.equal(record.body.data.profile, undefined);

    const xray = await patient.client.upload<{ xray: { id: string } }>('/patient/xrays', {
      name: 'c.png',
      blob: TINY_PNG,
    });
    const notShared = await doctor.client.get(
      `/doctor/patients/${linkId}/xrays/${xray.body.data.xray.id}/image`,
    );
    assert.equal(notShared.status, 403);
    assert.equal(notShared.body.error.type, 'SCOPE_NOT_SHARED');

    await patient.client.delete(`/patient/care-team/${linkId}`);
    const ended = await doctor.client.get(`/doctor/patients/${linkId}/record`);
    assert.equal(ended.status, 409);
    assert.equal(ended.body.error.type, 'LINK_INACTIVE');
  });

  it('keeps another doctor out of the link entirely', async () => {
    const { linkId } = await linked(t);
    const stranger = await verifiedDoctor(t, 'Other Doctor');
    const response = await stranger.client.get(`/doctor/patients/${linkId}/record`);
    assert.equal(response.status, 404);
  });

  it('delivers messages with unread counts and a thread list', async () => {
    const { patient, doctor, linkId } = await linked(t);
    const sent = await patient.client.post(`/care/${linkId}/messages`, { body: 'Is my X-ray fine?' });
    assert.equal(sent.status, 201);
    const badge = await doctor.client.get<{ messages: number }>('/notifications/badge');
    assert.equal(badge.body.data.messages, 1);
    const threads = await doctor.client.get<{
      threads: { unread: number; last_message: { body: string } }[];
    }>('/care/threads');
    assert.equal(threads.body.data.threads[0]?.unread, 1);
    assert.equal(threads.body.data.threads[0].last_message.body, 'Is my X-ray fine?');
    await doctor.client.post(`/care/${linkId}/messages/read`);
    const after = await doctor.client.get<{ messages: number }>('/notifications/badge');
    assert.equal(after.body.data.messages, 0);
  });

  it('lets the doctor review a shared X-ray and schedule a consultation', async () => {
    const { patient, doctor, linkId } = await linked(t);
    const xray = await patient.client.upload<{ xray: { id: string } }>('/patient/xrays', {
      name: 'c.png',
      blob: TINY_PNG,
    });
    const review = await doctor.client.post(
      `/doctor/patients/${linkId}/xrays/${xray.body.data.xray.id}/review`,
      {
        impression: 'Right lower lobe consolidation; correlate clinically.',
        urgency: 'soon',
      },
    );
    assert.equal(review.status, 201);
    const seen = await patient.client.get<{ xrays: { reviewed: boolean }[] }>('/patient/xrays');
    assert.equal(seen.body.data.xrays[0]?.reviewed, true);

    const consult = await patient.client.post<{ consult: { id: string; status: string } }>(
      '/patient/consults',
      {
        link_id: linkId,
        reason: 'Follow-up on the X-ray',
        mode: 'video',
      },
    );
    assert.equal(consult.status, 201);
    const when = new Date(Date.now() + 86_400_000).toISOString();
    const scheduled = await doctor.client.post<{ consult: { status: string; scheduled_at: string } }>(
      `/doctor/consults/${consult.body.data.consult.id}/respond`,
      {
        action: 'schedule',
        scheduled_at: when,
      },
    );
    assert.equal(scheduled.body.data.consult.status, 'scheduled');
    const complete = await doctor.client.post(`/doctor/consults/${consult.body.data.consult.id}/respond`, {
      action: 'complete',
    });
    assert.equal(complete.status, 200);
  });
});

describe('doctor workstation', () => {
  it('keeps unverified doctors out with a distinct code', async () => {
    const pending = await signUp(t, 'doctor');
    const response = await pending.client.get('/doctor/dashboard');
    assert.equal(response.status, 403);
    assert.equal(response.body.error.type, 'VERIFICATION_PENDING');
  });

  it('uploads, analyses, drafts and signs a study, then locks it', async () => {
    const { doctor, linkId, patient } = await linked(t);
    const upload = await doctor.client.upload<{
      study: { id: string; status: string; severity: string; can_analyze: boolean };
    }>(
      '/doctor/studies',
      { name: 'study.png', blob: TINY_PNG },
      { patient_name: 'Typed Name', patient_age: '54', patient_link_id: linkId },
    );
    assert.equal(upload.status, 201);
    assert.equal(upload.body.data.study.status, 'completed');
    const id = upload.body.data.study.id;
    const unsigned = await doctor.client.post(`/doctor/studies/${id}/sign`);
    assert.equal(unsigned.status, 422);
    await doctor.client.patch(`/doctor/studies/${id}`, { impression: 'Consolidation, right lower zone.' });
    const signed = await doctor.client.post<{
      study: { report_status: string; shared_with_patient_at: string };
    }>(`/doctor/studies/${id}/sign`);
    assert.equal(signed.body.data.study.report_status, 'signed');
    assert.ok(signed.body.data.study.shared_with_patient_at);
    const locked = await doctor.client.patch(`/doctor/studies/${id}`, { impression: 'changed' });
    assert.equal(locked.status, 409);
    assert.equal(locked.body.error.type, 'REPORT_SIGNED');
    const twice = await doctor.client.post(`/doctor/studies/${id}/sign`);
    assert.equal(twice.status, 409);
    const reports = await patient.client.get<{ reports: { id: string; doctor: { name: string } }[] }>(
      '/patient/reports',
    );
    assert.equal(reports.body.data.reports[0]?.id, id);

    const list = await doctor.client.get<{ studies: unknown[]; total: number }>(
      '/doctor/studies?filter=signed&page=1&page_size=10',
    );
    assert.equal(list.body.data.total, 1);
    const badFilter = await doctor.client.get('/doctor/studies?filter=everything');
    assert.equal(badFilter.status, 400);
    const summary = await doctor.client.get<{ signed: number; total: number }>('/doctor/summary');
    assert.equal(summary.body.data.signed, 1);
  });

  it('lists multimodal analyzers, persists model_version, and filters by modality', async () => {
    const doctor = await verifiedDoctor(t);
    const catalog = await doctor.client.get<{
      analyzers: { id: string; modality: string; upload_hint: string; supports_slices: boolean }[];
    }>('/doctor/analyzers');
    assert.equal(catalog.status, 200);
    const ids = catalog.body.data.analyzers.map((a) => a.id);
    for (const expected of [
      'chest_xray',
      'brain_mri',
      'lung_ct',
      'cardiac_mri',
      'skin_dermoscopy',
      'diabetic_foot_thermography',
    ]) {
      assert.ok(ids.includes(expected), `missing analyzer ${expected}`);
    }
    const brain = catalog.body.data.analyzers.find((a) => a.id === 'brain_mri');
    assert.ok(brain);
    assert.equal(brain.modality, 'MRI');
    assert.equal(brain.supports_slices, true);
    assert.ok(brain.upload_hint);

    const upload = await doctor.client.upload<{
      study: {
        id: string;
        modality: string;
        analyzer_id: string;
        model_name: string;
        model_version: string | null;
      };
    }>('/doctor/studies', { name: 'brain.png', blob: TINY_PNG }, { analyzer: 'brain_mri' });
    assert.equal(upload.status, 201);
    assert.equal(upload.body.data.study.modality, 'MRI');
    assert.equal(upload.body.data.study.analyzer_id, 'brain_mri');
    assert.equal(upload.body.data.study.model_version, 'v1.0.0-test');

    const mriOnly = await doctor.client.get<{ studies: { id: string; modality: string }[]; total: number }>(
      '/doctor/studies?modality=MRI',
    );
    assert.equal(mriOnly.status, 200);
    assert.ok(mriOnly.body.data.studies.some((s) => s.id === upload.body.data.study.id));
    assert.ok(mriOnly.body.data.studies.every((s) => s.modality === 'MRI'));
  });

  it("keeps a doctor out of another doctor's studies", async () => {
    const owner = await verifiedDoctor(t);
    const other = await verifiedDoctor(t, 'Second Doctor');
    const upload = await owner.client.upload<{ study: { id: string } }>('/doctor/studies', {
      name: 's.png',
      blob: TINY_PNG,
    });
    const peek = await other.client.get(`/doctor/studies/${upload.body.data.study.id}`);
    assert.equal(peek.status, 404);
  });
});

describe('clinical tools', () => {
  it('publishes the catalogue with JSON Schemas', async () => {
    const doctor = await verifiedDoctor(t);
    const catalog = await doctor.client.get<{
      tools: { key: string; input_schema: { type: string; properties: Record<string, unknown> } }[];
    }>('/doctor/tools');
    const keys = catalog.body.data.tools.map((x) => x.key);
    assert.deepEqual(keys, [
      'news2',
      'egfr_ckd_epi_2021',
      'cha2ds2_va',
      'patient_timeline',
      'prior_comparison',
    ]);
    assert.equal(catalog.body.data.tools[0]?.input_schema.type, 'object');
    assert.ok('respiration_rate' in catalog.body.data.tools[0].input_schema.properties);
  });

  it('runs a calculator, validates input and cites the source', async () => {
    const doctor = await verifiedDoctor(t);
    const result = await doctor.client.post<{
      result: { score: number; clinical_risk: string; sources: { publisher: string }[] };
    }>('/doctor/tools/news2/run', {
      respiration_rate: 24,
      spo2: 93,
      on_oxygen: false,
      systolic_bp: 105,
      pulse: 112,
      consciousness: 'alert',
      temperature_c: 38.4,
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.data.result.score, 8); // RR 2 + SpO2 2 + SBP 1 + pulse 2 + temp 1
    assert.equal(result.body.data.result.clinical_risk, 'high');
    assert.equal(result.body.data.result.sources[0]?.publisher, 'Royal College of Physicians');
    const invalid = await doctor.client.post('/doctor/tools/news2/run', { respiration_rate: 'fast' });
    assert.equal(invalid.status, 422);
  });

  it("builds a timeline and refuses an AI client without the patient's consent", async () => {
    const { patient, doctor, linkId } = await linked(t);
    await patient.client.post('/patient/logs', { spo2: 86 });
    const timeline = await doctor.client.post<{ result: { events: { type: string; summary: string }[] } }>(
      '/doctor/tools/patient_timeline/run',
      { link_id: linkId },
    );
    assert.equal(timeline.status, 200);
    assert.ok(
      timeline.body.data.result.events.some((e) => e.type === 'vitals.alert' && e.summary.includes('86%')),
    );

    const viaAi = await doctor.client.post(
      '/doctor/tools/patient_timeline/run',
      { link_id: linkId },
      { 'x-mipaas-client': 'mcp' },
    );
    assert.equal(viaAi.status, 409);
    assert.equal(viaAi.body.error.type, 'consent_required');
    await patient.client.put('/agents/consent', { allow: true });
    const consented = await doctor.client.post(
      '/doctor/tools/patient_timeline/run',
      { link_id: linkId },
      { 'x-mipaas-client': 'mcp' },
    );
    assert.equal(consented.status, 200);
  });
});

describe('AI agents', () => {
  it('runs the brief with a minimised input and no model without consent', async () => {
    const { patient, doctor, linkId } = await linked(t);
    await patient.client.put('/patient/profile', {
      allergies: 'Penicillin',
      emergency_contact_name: 'Secret Person',
      emergency_contact_phone: '+91 99999 99999',
    });
    await patient.client.post('/patient/logs', { systolic: 150, diastolic: 95, notes: 'private note text' });
    const started = await doctor.client.post<{ run: { id: string; status: string } }>(
      '/agents/consult_brief/runs',
      { params: { link_id: linkId } },
    );
    assert.equal(started.status, 202);
    await t.queue.drain();
    const run = await doctor.client.get<{
      run: { status: string; llm_used: boolean; output: { draft: string } };
    }>(`/agents/runs/${started.body.data.run.id}`);
    assert.equal(run.body.data.run.status, 'succeeded');
    assert.equal(run.body.data.run.llm_used, false);

    const call = t.agentCalls.at(-1);
    assert.equal(call?.key, 'consult_brief');
    assert.equal(call.body.llm_allowed, false);
    const sent = JSON.stringify(call.body.input);
    for (const secret of [
      'Secret Person',
      '+91 99999 99999',
      'private note text',
      patient.email,
      'Asha Rao',
    ]) {
      assert.ok(!sent.includes(secret), `${secret} must not leave MIPAAS`);
    }
    assert.ok(sent.includes('Penicillin'), 'clinical background is part of the brief');
  });

  it('lets only the person who ran an agent read and review it', async () => {
    const { patient, doctor, linkId } = await linked(t);
    await patient.client.put('/agents/consent', { allow: true });
    const started = await doctor.client.post<{ run: { id: string } }>('/agents/consult_brief/runs', {
      params: { link_id: linkId },
    });
    await t.queue.drain();
    assert.equal(t.agentCalls.at(-1)?.body.llm_allowed, true);
    const other = await verifiedDoctor(t, 'Curious Doctor');
    const peek = await other.client.get(`/agents/runs/${started.body.data.run.id}`);
    assert.equal(peek.status, 404);
    const review = await doctor.client.post<{ run: { review_decision: string } }>(
      `/agents/runs/${started.body.data.run.id}/review`,
      { decision: 'accepted' },
    );
    assert.equal(review.body.data.run.review_decision, 'accepted');
    const wrongAudience = await patient.client.post('/agents/consult_brief/runs', {
      params: { link_id: linkId },
    });
    assert.equal(wrongAudience.status, 403);
  });

  it('fails a run at once when it cannot be queued', async () => {
    const { doctor, linkId } = await linked(t);
    const enqueue = t.queue.enqueue.bind(t.queue);
    t.queue.enqueue = () => Promise.reject(new QueueUnavailableError('agents.run', new Error('down')));
    try {
      const started = await doctor.client.post<{ run: { id: string } }>('/agents/consult_brief/runs', {
        params: { link_id: linkId },
      });
      assert.equal(started.status, 202);
      const run = await doctor.client.get<{ run: { status: string; error: string | null } }>(
        `/agents/runs/${started.body.data.run.id}`,
      );
      assert.equal(run.body.data.run.status, 'failed');
      assert.match(run.body.data.run.error ?? '', /could not be started/u);
    } finally {
      t.queue.enqueue = enqueue;
    }
  });
});
