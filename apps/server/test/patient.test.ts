import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { QueueUnavailableError } from '../src/jobs/queue.ts';
import { signUp } from './helpers/accounts.ts';
import { createTestApp, TINY_PNG, type TestApp } from './helpers/app.ts';

let t: TestApp;
before(async () => {
  t = await createTestApp();
});
after(async () => {
  await t.close();
});

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

describe('patient record', () => {
  it('only lets patient accounts in', async () => {
    const doctor = await signUp(t, 'doctor');
    const refused = await doctor.client.get('/patient/overview');
    assert.equal(refused.status, 403);
  });

  it('validates and saves the profile', async () => {
    const { client } = await signUp(t);
    const bad = await client.put('/patient/profile', { blood_group: 'Z+' });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.message, 'Unknown blood group.');
    const saved = await client.put<{ profile: { blood_group: string; age: number; completeness: number } }>(
      '/patient/profile',
      {
        blood_group: 'o+',
        date_of_birth: '1990-02-01',
        sex: 'female',
      },
    );
    assert.equal(saved.status, 200);
    assert.equal(saved.body.data.profile.blood_group, 'O+');
    assert.ok(saved.body.data.profile.age >= 35);
    assert.equal(saved.body.data.profile.completeness, 0.5);
  });

  it('records check-ins, flags dangerous readings and reports the streak', async () => {
    const { client } = await signUp(t);
    const halfBp = await client.post('/patient/logs', { systolic: 130 });
    assert.equal(halfBp.status, 422);
    assert.equal(halfBp.body.error.message, 'Enter both systolic and diastolic blood pressure.');
    const range = await client.post('/patient/logs', { heart_rate: 400 });
    assert.equal(range.body.error.message, "'heart_rate' must be between 25 and 250.");
    const created = await client.post<{ alerts: string[]; log: { systolic: number } }>('/patient/logs', {
      systolic: 185,
      diastolic: 100,
      symptoms: ['headache'],
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.data.alerts, ['Blood pressure 185/100 mmHg is dangerously high']);
    const overview = await client.get<{
      streak_days: number;
      latest: { systolic: { value: number; diastolic: number } };
    }>('/patient/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.body.data.latest.systolic.value, 185);
    assert.equal(overview.body.data.latest.systolic.diastolic, 100);
    assert.ok(overview.body.data.streak_days >= 1);
    const notes = await client.get<{ notifications: { kind: string; severity: string }[] }>('/notifications');
    assert.ok(
      notes.body.data.notifications.some((n) => n.kind === 'vitals.alert' && n.severity === 'critical'),
    );
  });

  it('tracks medicines, dose ticks (idempotently) and adherence', async () => {
    const { client } = await signUp(t);
    const bad = await client.post('/patient/medications', { name: 'Metformin', times: ['8am'] });
    assert.equal(bad.body.error.message, 'Dose times must look like 08:00.');
    const med = await client.post<{ medication: { id: string; times: string[] } }>('/patient/medications', {
      name: 'Metformin',
      dosage: '500 mg',
      times: ['20:00', '08:00', '08:00'],
    });
    assert.equal(med.status, 201);
    assert.deepEqual(med.body.data.medication.times, ['08:00', '20:00']);
    const id = med.body.data.medication.id;
    const today = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 2; i += 1) {
      const dose = await client.post<{ status: string }>(`/patient/medications/${id}/doses`, {
        date: today,
        slot: '08:00',
        status: 'taken',
      });
      assert.equal(dose.body.data.status, 'taken');
    }
    const day = await client.get<{
      items: { doses: { slot: string; status: string | null }[] }[];
      adherence_7d: { taken: number };
    }>(`/patient/medications/day?date=${today}`);
    assert.equal(day.body.data.items[0]?.doses[0]?.status, 'taken');
    assert.equal(day.body.data.adherence_7d.taken, 1);
    const wrongSlot = await client.post(`/patient/medications/${id}/doses`, {
      date: today,
      slot: '09:00',
      status: 'taken',
    });
    assert.equal(wrongSlot.status, 422);
  });

  it('stores documents by their real type and refuses disguised files', async () => {
    const { client } = await signUp(t);
    const disguised = await client.upload(
      '/patient/documents',
      { name: 'report.pdf', blob: Buffer.from('<script>alert(1)</script>') },
      { category: 'lab_report' },
    );
    assert.equal(disguised.status, 415);
    const uploaded = await client.upload<{ document: { id: string; content_type: string; title: string } }>(
      '/patient/documents',
      { name: '../../etc/Blood test.pdf', blob: PDF },
      { category: 'lab_report' },
    );
    assert.equal(uploaded.status, 201);
    assert.equal(uploaded.body.data.document.content_type, 'application/pdf');
    assert.equal(uploaded.body.data.document.title, 'Blood test');
    const file = await client.get(`/patient/documents/${uploaded.body.data.document.id}/file?download=1`);
    assert.equal(file.status, 200);
    assert.equal(file.raw.rawPayload.toString('latin1'), PDF.toString('latin1'));
    assert.match(String(file.headers['content-disposition']), /^attachment; filename="Blood test.pdf"/u);
    assert.equal(file.headers['cache-control'], 'private, no-store');
  });

  it('screens an X-ray in the background and answers with the result', async () => {
    const { client } = await signUp(t);
    const before = t.inferenceCalls.length;
    const uploaded = await client.upload<{
      xray: {
        id: string;
        status: string;
        severity: string;
        positive_findings: string[];
        has_preview: boolean;
      };
    }>('/patient/xrays', { name: 'chest.png', blob: TINY_PNG }, { title: 'Chest' });
    assert.equal(uploaded.status, 201);
    assert.equal(t.inferenceCalls.length, before + 1);
    assert.equal(uploaded.body.data.xray.status, 'completed');
    assert.equal(uploaded.body.data.xray.severity, 'HIGH');
    assert.deepEqual(uploaded.body.data.xray.positive_findings, ['Consolidation']);
    assert.equal(uploaded.body.data.xray.has_preview, true);
    const preview = await client.get(`/patient/xrays/${uploaded.body.data.xray.id}/image?kind=preview`);
    assert.equal(preview.headers['content-type'], 'image/png');
    const pdfAsXray = await client.upload('/patient/xrays', { name: 'scan.pdf', blob: PDF });
    assert.equal(pdfAsXray.status, 415);
    const removed = await client.delete(`/patient/xrays/${uploaded.body.data.xray.id}`);
    assert.equal(removed.status, 200);
  });

  it('marks an X-ray failed, not "processing", when its analysis cannot be queued', async () => {
    const { client } = await signUp(t);
    const enqueue = t.queue.enqueue.bind(t.queue);
    t.queue.enqueue = () => Promise.reject(new QueueUnavailableError('imaging.analyze', new Error('down')));
    try {
      const uploaded = await client.upload<{ xray: { id: string; status: string; error: string | null } }>(
        '/patient/xrays',
        { name: 'chest.png', blob: TINY_PNG },
      );
      assert.equal(uploaded.status, 201);
      assert.equal(uploaded.body.data.xray.status, 'failed');
      assert.match(uploaded.body.data.xray.error ?? '', /couldn't analyse it/u);
    } finally {
      t.queue.enqueue = enqueue;
    }
  });

  it("never shows one patient another patient's rows", async () => {
    const owner = await signUp(t);
    const other = await signUp(t);
    const med = await owner.client.post<{ medication: { id: string } }>('/patient/medications', {
      name: 'Aspirin',
      times: ['09:00'],
    });
    const stolen = await other.client.patch(`/patient/medications/${med.body.data.medication.id}`, {
      name: 'Mine now',
    });
    assert.equal(stolen.status, 404);
    const removed = await other.client.delete(`/patient/medications/${med.body.data.medication.id}`);
    assert.equal(removed.status, 404);
  });

  it('exports the full record as a JSON attachment', async () => {
    const { client } = await signUp(t);
    await client.post('/patient/logs', { mood: 4 });
    const exported = await client.get('/patient/export');
    assert.equal(exported.status, 200);
    assert.match(String(exported.headers['content-disposition']), /mipaas-health-record\.json/u);
    const record = JSON.parse(exported.raw.body) as { daily_logs: unknown[]; care_team: unknown[] };
    assert.equal(record.daily_logs.length, 1);
    assert.deepEqual(record.care_team, []);
  });
});
