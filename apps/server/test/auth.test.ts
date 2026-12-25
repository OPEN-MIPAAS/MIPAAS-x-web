import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { users } from '../src/db/schema/index.ts';
import { totpCode } from '../src/lib/crypto/totp.ts';
import { PASSWORD, signUp, verifiedDoctor } from './helpers/accounts.ts';
import { Client, createTestApp, type TestApp } from './helpers/app.ts';

let t: TestApp;
before(async () => {
  t = await createTestApp();
});
after(async () => {
  await t.close();
});

describe('sign-up and sessions', () => {
  it('registers a patient, signs in with an HttpOnly cookie and reports the session', async () => {
    const client = new Client(t.app);
    const response = await client.post<{ user: { role: string; home: string } }>('/auth/register', {
      name: 'Kiran Shah',
      email: 'Kiran@Example.org',
      password: PASSWORD,
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.data.user.role, 'patient');
    assert.equal(response.body.data.user.home, '/patient');
    const cookie = String(response.headers['set-cookie']);
    assert.match(cookie, /HttpOnly/u);
    assert.match(cookie, /SameSite=Lax/u);

    const session = await client.get<{ authenticated: boolean; user: { email: string } }>('/auth/session');
    assert.equal(session.body.data.authenticated, true);
    assert.equal(session.body.data.user.email, 'kiran@example.org');
  });

  it('rejects a duplicate address and a weak password with the documented codes', async () => {
    const client = new Client(t.app);
    const duplicate = await client.post('/auth/register', {
      name: 'Kiran Shah',
      email: 'kiran@example.org',
      password: PASSWORD,
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error.type, 'email_taken');
    const weak = await client.post('/auth/register', {
      name: 'Lee',
      email: 'lee@example.org',
      password: 'short',
    });
    assert.equal(weak.status, 422);
    assert.equal(weak.body.error.type, 'weak_password');
  });

  it('signs in by e-mail, refuses a wrong password and signs out', async () => {
    const { email } = await signUp(t);
    const client = new Client(t.app);
    const wrong = await client.post('/auth/login', { email, password: 'Wrong-horse-9' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.type, 'invalid_credentials');
    const right = await client.post('/auth/login', { email, password: PASSWORD });
    assert.equal(right.status, 200);
    const out = await client.post('/auth/logout');
    assert.equal(out.status, 200);
    const session = await client.get<{ authenticated: boolean }>('/auth/session');
    assert.equal(session.body.data.authenticated, false);
  });

  it('locks sign-in after five attempts for one identifier and address', async () => {
    const { email } = await signUp(t);
    const client = new Client(t.app);
    for (let i = 0; i < 5; i += 1) {
      await client.post('/auth/login', { email, password: 'Wrong-horse-9' });
    }
    const locked = await client.post('/auth/login', { email, password: PASSWORD });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers['retry-after']) > 0);
  });

  it('gives the desktop app a bearer token for doctors only', async () => {
    const patient = await signUp(t);
    const desktop = new Client(t.app);
    const refused = await desktop.post('/auth/login', {
      email: patient.email,
      password: PASSWORD,
      client: 'desktop',
    });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error.type, 'not_clinician');

    const doctor = await verifiedDoctor(t);
    const ok = await desktop.post<{ token: string }>('/auth/login', {
      email: doctor.email,
      password: PASSWORD,
      client: 'desktop',
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['set-cookie'], undefined);
    const app = new Client(t.app);
    app.bearer = ok.body.data.token;
    const dashboard = await app.get('/doctor/dashboard');
    assert.equal(dashboard.status, 200);
  });
});

describe('two-step verification', () => {
  it('enables TOTP, challenges the next sign-in and accepts a recovery code once', async () => {
    const { client, email, id } = await signUp(t);
    const setup = await client.post<{ secret: string; otpauth_uri: string }>('/auth/mfa/setup');
    assert.equal(setup.status, 200);
    assert.match(setup.body.data.otpauth_uri, /^otpauth:\/\/totp\/MIPAAS:/u);
    const enabled = await client.post<{ recovery_codes: string[] }>('/auth/mfa/enable', {
      code: totpCode(setup.body.data.secret),
    });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.data.recovery_codes.length, 8);

    const fresh = new Client(t.app);
    const challenge = await fresh.post<{ mfa_required: boolean; mfa_token: string }>('/auth/login', {
      email,
      password: PASSWORD,
    });
    assert.equal(challenge.body.data.mfa_required, true);
    const bad = await fresh.post('/auth/mfa/verify', {
      mfa_token: challenge.body.data.mfa_token,
      code: '000000',
    });
    assert.equal(bad.status, 401);
    const recovery = enabled.body.data.recovery_codes[0] ?? '';
    const good = await fresh.post('/auth/mfa/verify', {
      mfa_token: challenge.body.data.mfa_token,
      code: recovery,
    });
    assert.equal(good.status, 200);

    // The recovery code is single-use.
    const again = await new Client(t.app).post<{ mfa_token: string }>('/auth/login', {
      email,
      password: PASSWORD,
    });
    const reused = await new Client(t.app).post('/auth/mfa/verify', {
      mfa_token: again.body.data.mfa_token,
      code: recovery,
    });
    assert.equal(reused.status, 401);
    const [row] = await t.db.select().from(users).where(eq(users.id, id));
    assert.ok(row?.mfaSecretEnc?.startsWith('gAAAAA'), 'the secret is stored as a Fernet token');
  });

  it('limits MFA guesses per account, however many challenges and addresses are used', async () => {
    const { client, email } = await signUp(t);
    const setup = await client.post<{ secret: string }>('/auth/mfa/setup');
    await client.post('/auth/mfa/enable', { code: totpCode(setup.body.data.secret) });
    const statuses: number[] = [];
    // Three addresses, so neither the per-address sign-in limit nor the per-challenge limit is what stops it.
    for (const address of ['10.0.0.1', '10.0.0.2', '10.0.0.3']) {
      const attacker = new Client(t.app);
      attacker.remoteAddress = address;
      const challenge = await attacker.post<{ mfa_token: string }>('/auth/login', {
        email,
        password: PASSWORD,
      });
      for (let i = 0; i < 4; i += 1) {
        statuses.push(
          (
            await attacker.post('/auth/mfa/verify', {
              mfa_token: challenge.body.data.mfa_token,
              code: '123456',
            })
          ).status,
        );
      }
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.ok(
      statuses.slice(10).every((s) => s === 429),
      `expected 429 after ten guesses, got ${statuses.join(',')}`,
    );
  });
});

describe('request protection', () => {
  it('rejects a cross-site state change that carries the session cookie', async () => {
    const { client } = await signUp(t);
    const forged = await client.request(
      'POST',
      '/auth/logout',
      {},
      { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
    );
    assert.equal(forged.status, 403);
    assert.equal(forged.body.error.type, 'csrf_rejected');
    const noHeaders = await client.request('POST', '/auth/logout', {}, { 'sec-fetch-site': '', origin: '' });
    assert.equal(noHeaders.status, 403);
  });

  it('sends security headers and a request id', async () => {
    const response = await new Client(t.app).get('/health', { 'x-request-id': 'abc.123' });
    assert.equal(response.headers['x-request-id'], 'abc.123');
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    assert.equal(response.headers['x-frame-options'], 'DENY');
    assert.match(String(response.headers['content-security-policy']), /default-src 'none'/u);
    const spoofed = await new Client(t.app).get('/health', { 'x-request-id': 'bad id\nwith newline' });
    assert.notEqual(spoofed.headers['x-request-id'], 'bad id\nwith newline');
  });

  it('answers malformed JSON with a 400 envelope and an empty body as {}', async () => {
    const client = new Client(t.app);
    const malformed = await client.request('POST', '/auth/login', Buffer.from('{bad json'), {
      'content-type': 'application/json',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.success, false);
    const empty = await client.request('POST', '/auth/login', Buffer.from(''), {
      'content-type': 'application/json',
    });
    assert.equal(empty.status, 422);
    assert.equal(empty.body.error.type, 'missing_credentials');
  });

  it('does not reveal whether an address has an account', async () => {
    const client = new Client(t.app);
    const unknown = await client.post('/auth/password/forgot', { email: 'nobody@example.org' });
    const known = await client.post('/auth/password/forgot', { email: 'kiran@example.org' });
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body, known.body);
  });
});
