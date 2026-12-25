/**
 * Account administration from a shell (run from apps/server).
 *
 *   npm run users -- create --email a@b.c --name "Ada Lovelace" --role admin [--password ...] [--verified]
 *   npm run users -- list [--role doctor]
 *   npm run users -- set-role --email a@b.c --role radiologist
 *   npm run users -- set-password --email a@b.c [--password ...]     (prompts when omitted)
 *   npm run users -- activate|deactivate|verify-email|disable-mfa --email a@b.c
 *   npm run users -- pending-doctors
 *   npm run users -- verify-doctor --email dr@clinic.org [--note ...]
 *   npm run users -- reject-doctor --email dr@clinic.org --reason "..."
 *   npm run users -- outbox [--limit 10]                              (latest e-mails, with links)
 *
 * Every change is written to audit_logs with the operator from --by (default: the OS user).
 */
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { desc, eq, sql } from 'drizzle-orm';
import { bootstrap } from '../bootstrap.ts';
import { emailOutbox, mfaRecoveryCodes, users, type User } from '../db/schema/index.ts';
import { inTransaction, type Session } from '../db/session.ts';
import { hashPassword } from '../lib/crypto/password.ts';
import { recordAudit } from '../modules/audit/audit.service.ts';
import * as accounts from '../modules/auth/accounts.service.ts';
import { revokeAllSessions } from '../modules/auth/sessions.service.ts';
import { serializeUser } from '../modules/auth/users.ts';
import { isRole, ROLES } from '../modules/rbac/rbac.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string' },
    password: { type: 'string' },
    organization: { type: 'string' },
    license: { type: 'string' },
    specialty: { type: 'string' },
    note: { type: 'string' },
    reason: { type: 'string' },
    limit: { type: 'string', default: '10' },
    verified: { type: 'boolean', default: false },
    by: { type: 'string', default: process.env.USERNAME ?? process.env.USER ?? 'cli' },
  },
});

const runtime = bootstrap('mipaas-cli');
const { ctx } = runtime;
const operator = values.by;
const meta = { ip: 'cli', userAgent: `manage-users by ${operator}` };

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}


function requireOption(name: keyof typeof values): string {
  const value = values[name];
  return typeof value === 'string' && value ? value : fail(`--${name} is required`);
}


async function findByEmail(session: Session, email: string): Promise<User> {
  const [user] = await session.db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = ${email.trim().toLowerCase()}`);
  return user ?? fail(`No account with e-mail ${email}`);
}


async function promptPassword(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question('New password: ');
  } finally {
    rl.close();
  }
}


async function print(session: Session, user: User): Promise<void> {
  console.log(
    JSON.stringify({ ...(await serializeUser(session.db, user)), is_active: user.isActive }, null, 2),
  );
}


async function update(
  session: Session,
  user: User,
  changes: Partial<typeof users.$inferInsert>,
  action: string,
): Promise<User> {
  const [updated] = await session.db.update(users).set(changes).where(eq(users.id, user.id)).returning();
  await recordAudit(session, {
    action,
    meta,
    username: operator,
    resourceType: 'user',
    resourceId: user.id,
  });
  return updated ?? user;
}


async function run(command: string, session: Session): Promise<void> {
  switch (command) {
    case 'create': {
      const role = requireOption('role');
      if (!isRole(role)) {
        fail(`--role must be one of ${ROLES.join(', ')}`);
      }
      const password = values.password ?? (await promptPassword());
      const user = await accounts.createAccount(session.db, {
        name: requireOption('name'),
        email: requireOption('email'),
        password,
        organization: values.organization ?? null,
        role,
        licenseNumber: values.license ?? null,
        specialty: values.specialty ?? null,
      });
      const created = values.verified
        ? await update(session, user, { emailVerifiedAt: new Date() }, 'cli.user.create')
        : user;
      await print(session, created);
      return;
    }
    case 'list': {
      const rows = await session.db.select().from(users).orderBy(users.createdAt);
      for (const u of rows.filter((r) => !values.role || r.role === values.role)) {
        console.log(`${u.role.padEnd(15)} ${u.isActive ? 'active  ' : 'inactive'} ${u.email}`);
      }
      return;
    }
    case 'set-role': {
      const role = requireOption('role');
      if (!isRole(role)) {
        fail(`--role must be one of ${ROLES.join(', ')}`);
      }
      const user = await findByEmail(session, requireOption('email'));
      await revokeAllSessions(session.db, user.id);
      await print(session, await update(session, user, { role }, 'cli.user.set_role'));
      return;
    }
    case 'set-password': {
      const user = await findByEmail(session, requireOption('email'));
      const password = values.password ?? (await promptPassword());
      accounts.validatePassword(password);
      await update(
        session,
        user,
        { passwordHash: await hashPassword(password), passwordChangedAt: new Date() },
        'cli.user.set_password',
      );
      await revokeAllSessions(session.db, user.id);
      console.log('Password updated; every session was signed out.');
      return;
    }
    case 'activate':
    case 'deactivate': {
      const user = await findByEmail(session, requireOption('email'));
      const active = command === 'activate';
      if (!active) {
        await revokeAllSessions(session.db, user.id);
      }
      await print(session, await update(session, user, { isActive: active }, `cli.user.${command}`));
      return;
    }
    case 'verify-email': {
      const user = await findByEmail(session, requireOption('email'));
      await print(
        session,
        await update(
          session,
          user,
          { emailVerifiedAt: user.emailVerifiedAt ?? new Date() },
          'cli.user.verify_email',
        ),
      );
      return;
    }
    case 'disable-mfa': {
      const user = await findByEmail(session, requireOption('email'));
      await session.db.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, user.id));
      await update(
        session,
        user,
        { isMfaEnabled: false, mfaEnabledAt: null, mfaSecretEnc: null },
        'cli.user.disable_mfa',
      );
      console.log('Two-step verification is off for this account.');
      return;
    }
    case 'pending-doctors': {
      for (const { user, profile } of await accounts.pendingDoctors(session.db)) {
        const state = profile.rejectedAt ? `rejected: ${profile.rejectionReason ?? ''}` : 'waiting';
        console.log(`${user.email}  licence ${profile.licenseNumber}  ${profile.specialty}  (${state})`);
      }
      return;
    }
    case 'verify-doctor': {
      const user = await findByEmail(session, requireOption('email'));
      await accounts.verifyDoctor(ctx, session, user, operator, values.note ?? null);
      await recordAudit(session, {
        action: 'cli.doctor.verify',
        meta,
        username: operator,
        resourceType: 'user',
        resourceId: user.id,
      });
      console.log(`${user.email} is verified.`);
      return;
    }
    case 'reject-doctor': {
      const user = await findByEmail(session, requireOption('email'));
      await accounts.rejectDoctor(ctx, session, user, operator, requireOption('reason'));
      await recordAudit(session, {
        action: 'cli.doctor.reject',
        meta,
        username: operator,
        resourceType: 'user',
        resourceId: user.id,
      });
      console.log(`${user.email} was told the licence could not be verified.`);
      return;
    }
    case 'outbox': {
      const rows = await session.db
        .select()
        .from(emailOutbox)
        .orderBy(desc(emailOutbox.createdAt))
        .limit(Number(values.limit) || 10);
      for (const row of rows) {
        console.log(
          `--- ${row.createdAt.toISOString()} ${row.status} to ${row.toAddress}\n${row.subject}\n\n${row.textBody}\n`,
        );
      }
      return;
    }
    default:
      fail(
        'Commands: create, list, set-role, set-password, activate, deactivate, verify-email, disable-mfa, pending-doctors, verify-doctor, reject-doctor, outbox',
      );
  }
}


try {
  await inTransaction(ctx.database.db, ctx.log, (session) => run(positionals[0] ?? '', session));
} finally {
  await runtime.close();
}
