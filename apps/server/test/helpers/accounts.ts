/** Account fixtures: real sign-up through the API, then direct promotion where a test needs a role. */
import { eq, sql } from 'drizzle-orm';
import { clinicianProfiles, users } from '../../src/db/schema/index.ts';
import { Client, type TestApp } from './app.ts';

export const PASSWORD = 'Correct-horse-9';
let counter = 0;

export async function signUp(
  t: TestApp,
  kind: 'patient' | 'doctor' = 'patient',
  name = 'Asha Rao',
): Promise<{ client: Client; email: string; id: string }> {
  counter += 1;
  const email = `${kind}${counter}@example.org`;
  const client = new Client(t.app);
  // Each person signs up from their own address (sign-up is limited per address).
  client.remoteAddress = `10.1.${Math.floor(counter / 250)}.${(counter % 250) + 1}`;
  const response = await client.post<{ user: { id: string } }>('/auth/register', {
    name,
    email,
    password: PASSWORD,
    account_type: kind,
    ...(kind === 'doctor' ? { license_number: `MCI-${counter}000`, specialty: 'Radiology' } : {}),
  });
  if (response.status !== 201) {
    throw new Error(`sign-up failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  await t.db
    .update(users)
    .set({ emailVerifiedAt: new Date() })
    .where(eq(users.id, response.body.data.user.id));
  return { client, email, id: response.body.data.user.id };
}


/** A verified doctor (licence approved, share code issued), signed in. */
export async function verifiedDoctor(t: TestApp, name = 'Meera Iyer') {
  const doctor = await signUp(t, 'doctor', name);
  await t.db.update(users).set({ role: 'doctor' }).where(eq(users.id, doctor.id));
  await t.db
    .update(clinicianProfiles)
    .set({
      verifiedAt: new Date(),
      listed: true,
      shareCode: sql`'DR-' || upper(substr(md5(${doctor.id}), 1, 6))`,
    })
    .where(eq(clinicianProfiles.userId, doctor.id));
  return doctor;
}


export async function admin(t: TestApp) {
  const account = await signUp(t, 'patient', 'Ada Admin');
  await t.db.update(users).set({ role: 'admin' }).where(eq(users.id, account.id));
  return account;
}


/** Patient and verified doctor joined by an active care link with the given scopes. */
export async function linked(
  t: TestApp,
  scopes = ['profile', 'vitals', 'medications', 'documents', 'xrays'],
) {
  const patient = await signUp(t, 'patient');
  const doctor = await verifiedDoctor(t);
  const invite = await patient.client.post<{ link: { id: string } }>('/patient/care-team/invite', {
    doctor_email: doctor.email,
    scopes,
  });
  if (invite.status !== 201) {
    throw new Error(`invite failed: ${invite.status} ${JSON.stringify(invite.body)}`);
  }
  const linkId = invite.body.data.link.id;
  const accepted = await doctor.client.post(`/doctor/patients/${linkId}/respond`, { accept: true });
  if (accepted.status !== 200) {
    throw new Error(`accept failed: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  }
  return { patient, doctor, linkId };
}
