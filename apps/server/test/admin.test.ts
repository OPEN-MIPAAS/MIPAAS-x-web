import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { auditLogs } from '../src/db/schema/index.ts';
import { admin, signUp } from './helpers/accounts.ts';
import { createTestApp, type TestApp } from './helpers/app.ts';

let t: TestApp;
before(async () => {
  t = await createTestApp();
});
after(async () => {
  await t.close();
});

describe('administration', () => {
  it('refuses non-administrators and records the denial', async () => {
    const patient = await signUp(t);
    const refused = await patient.client.get('/admin/users');
    assert.equal(refused.status, 403);
    const anonymous = await new (await import('./helpers/app.ts')).Client(t.app).get('/admin/users');
    assert.equal(anonymous.status, 401);
    const boss = await admin(t);
    const audit = await boss.client.get<{ events: { action: string; status: string }[] }>(
      '/admin/audit?action=perm:users',
    );
    assert.ok(audit.body.data.events.some((e) => e.action === 'perm:users:manage' && e.status === 'denied'));
  });

  it('verifies a pending doctor, which signs them out so the new role applies', async () => {
    const boss = await admin(t);
    const doctor = await signUp(t, 'doctor');
    const pending = await boss.client.get<{ doctors: { id: string }[] }>('/admin/doctors/pending');
    assert.ok(pending.body.data.doctors.some((d) => d.id === doctor.id));
    const verified = await boss.client.post<{
      user: { role: string; clinician: { verified: boolean; share_code: string } };
    }>(`/admin/doctors/${doctor.id}/verify`, { note: 'Licence checked' });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.data.user.role, 'doctor');
    assert.equal(verified.body.data.user.clinician.verified, true);
    assert.match(verified.body.data.user.clinician.share_code, /^DR-[A-Z2-9]{6}$/u);
    const signedOut = await doctor.client.get<{ authenticated: boolean }>('/auth/session');
    assert.equal(signedOut.body.data.authenticated, false);
  });

  it('stops an administrator from removing their own access', async () => {
    const boss = await admin(t);
    const self = await boss.client.patch(`/admin/users/${boss.id}`, { is_active: false });
    assert.equal(self.status, 409);
  });

  it('keeps the audit page working when a stored entry is not valid JSON', async () => {
    const boss = await admin(t);
    await t.db.insert(auditLogs).values({
      action: 'legacy.event',
      resourceType: 'client',
      status: 'success',
      detailsJson: '{"cut off',
    });
    const page = await boss.client.get<{ events: { action: string; details: unknown }[] }>(
      '/admin/audit?action=legacy',
    );
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.data.events[0]?.details, { unreadable: true });
  });

  it('withholds e-mail bodies only when real delivery is on', async () => {
    const boss = await admin(t);
    const outbox = await boss.client.get<{ bodies_visible: boolean; emails: { text: string | null }[] }>(
      '/admin/outbox',
    );
    assert.equal(outbox.body.data.bodies_visible, true);
    assert.ok(outbox.body.data.emails.some((e) => e.text?.includes('/verify-email?token=')));
  });
});
