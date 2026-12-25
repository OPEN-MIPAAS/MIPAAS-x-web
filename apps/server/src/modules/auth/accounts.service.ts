/**
 * Accounts: sign-up, sign-in, profile, e-mail verification, passwords, account deletion and
 * doctor verification. Messages are shown to people as-is; codes are stable for clients.
 *
 * Self sign-up is segregated by account type:
 *   patient -> role patient (own record only)
 *   doctor  -> role doctor_pending (no clinical access until an administrator verifies the licence)
 */
import { and, asc, eq, or, sql } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Database } from '../../db/client.ts';
import type { Session } from '../../db/session.ts';
import {
  careLinks,
  clinicianProfiles,
  patientProfiles,
  users,
  type ClinicianProfile,
  type User,
} from '../../db/schema/index.ts';
import { cleanText, has, text, truthy, type Input } from '../../lib/coerce.ts';
import {
  burnPasswordCheck,
  hashPassword,
  MAX_PASSWORD_LENGTH,
  needsRehash,
  verifyPassword,
} from '../../lib/crypto/password.ts';
import { shortCode } from '../../lib/crypto/tokens.ts';
import { AppError } from '../../lib/errors.ts';
import { normalizePhone } from '../messaging/phone.service.ts';
import { notify } from '../notifications/notify.service.ts';
import { DOCTOR_ROLES, roleOf, type Role } from '../rbac/rbac.ts';
import { mfaCheck } from './mfa.service.ts';
import { revokeAllSessions, revokeOtherSessions } from './sessions.service.ts';
import { consumeToken, issueToken, TTL } from './tokens.service.ts';
import { ALL_CONSULT_MODES, clinicianProfile, displayName, findUser, normalizeEmail } from './users.ts';

export const MIN_PASSWORD_LENGTH = 10;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/u;
const PHONE = /^[+0-9 ()-]{6,30}$/u;

export function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new AppError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`, 422, 'weak_password');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new AppError(`Password must be at most ${MAX_PASSWORD_LENGTH} characters.`, 422, 'weak_password');
  }
  if (!/[A-Za-z]/u.test(password) || !/\d/u.test(password)) {
    throw new AppError('Password must include at least one letter and one number.', 422, 'weak_password');
  }
}


function splitName(name: string): { firstName: string; lastName: string | null } {
  const index = name.indexOf(' ');
  const first = index === -1 ? name : name.slice(0, index);
  const last = index === -1 ? '' : name.slice(index + 1).trim();
  return { firstName: first.slice(0, 100), lastName: last.slice(0, 100) || null };
}


function checkName(name: string): void {
  if (name.length < 2 || name.length > 120) {
    throw new AppError('Please enter your full name.', 422, 'invalid_name');
  }
}


function checkPhone(phone: string | null): void {
  if (phone && !PHONE.test(phone)) {
    throw new AppError("That doesn't look like a phone number.", 422, 'invalid_phone');
  }
}


function checkLicence(licence: string, specialty: string): void {
  if (licence.length < 3 || licence.length > 100) {
    throw new AppError('Enter your medical registration / licence number.', 422, 'invalid_license');
  }
  if (specialty.length < 2 || specialty.length > 120) {
    throw new AppError('Enter your specialty.', 422, 'invalid_specialty');
  }
}


async function uniqueUsername(db: Database, email: string): Promise<string> {
  const base =
    (email.split('@')[0] ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]/gu, '')
      .slice(0, 40) || 'user';
  let candidate = base;
  for (;;) {
    const [taken] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.username}) = ${candidate}`)
      .limit(1);
    if (!taken) {
      return candidate;
    }
    candidate = `${base}${1000 + Math.floor(Math.random() * 9000)}`;
  }
}


export interface NewAccount {
  name: string;
  email: string;
  password: string;
  organization?: string | null;
  accountType?: string;
  licenseNumber?: string | null;
  specialty?: string | null;
  phone?: string | null;
  locale?: string | null;
  role?: Role;
}

export async function createAccount(db: Database, input: NewAccount): Promise<User> {
  const name = input.name.trim();
  const email = normalizeEmail(input.email);
  const kind = (input.accountType ?? 'patient').trim().toLowerCase();
  let role = input.role;
  if (!role) {
    if (kind !== 'patient' && kind !== 'doctor') {
      throw new AppError('Choose whether you are a patient or a doctor.', 422, 'invalid_account_type');
    }
    role = kind === 'patient' ? 'patient' : 'doctor_pending';
  }
  const licence = (input.licenseNumber ?? '').trim();
  const specialty = (input.specialty ?? '').trim();
  if (role === 'doctor_pending') {
    checkLicence(licence, specialty);
  }
  checkName(name);
  if (!EMAIL.test(email) || email.length > 255) {
    throw new AppError('Please enter a valid email address.', 422, 'invalid_email');
  }
  const phone = input.phone?.trim() || null;
  checkPhone(phone);
  validatePassword(input.password);
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.email}) = ${email}`)
    .limit(1);
  if (existing) {
    throw new AppError('An account with this email already exists.', 409, 'email_taken');
  }

  const [user] = await db
    .insert(users)
    .values({
      username: await uniqueUsername(db, email),
      email,
      passwordHash: await hashPassword(input.password),
      ...splitName(name),
      role,
      organization: input.organization?.trim().slice(0, 150) || null,
      phone: phone ? (normalizePhone(phone) ?? phone) : null,
      locale: input.locale?.slice(0, 10) || null,
      passwordChangedAt: new Date(),
    })
    .returning();
  if (!user) {
    throw new Error('insert returned no row');
  }
  if (role === 'patient') {
    await db.insert(patientProfiles).values({ userId: user.id });
  } else if (role === 'doctor_pending') {
    await db.insert(clinicianProfiles).values({ userId: user.id, licenseNumber: licence, specialty });
  }
  return user;
}


/**
 * The account for valid credentials, else null. Unknown identifiers cost the same time as known
 * ones (no account enumeration through timing). A hash weaker than the current setting is
 * upgraded after a successful check.
 */
export async function authenticate(db: Database, identifier: string, password: string): Promise<User | null> {
  const ident = identifier.trim().toLowerCase();
  const [user] = ident
    ? await db
        .select()
        .from(users)
        .where(or(sql`lower(${users.email}) = ${ident}`, sql`lower(${users.username}) = ${ident}`))
        .limit(1)
    : [];
  if (!user?.passwordHash) {
    await burnPasswordCheck(password);
    return null;
  }
  if (!(await verifyPassword(user.passwordHash, password))) {
    return null;
  }
  if (needsRehash(user.passwordHash)) {
    const passwordHash = await hashPassword(password);
    await db.update(users).set({ passwordHash }).where(eq(users.id, user.id));
    return { ...user, passwordHash };
  }
  return user;
}


async function setPassword(db: Database, userId: string, password: string): Promise<void> {
  validatePassword(password);
  await db
    .update(users)
    .set({ passwordHash: await hashPassword(password), passwordChangedAt: new Date() })
    .where(eq(users.id, userId));
}


/** Fields a signed-in person may change about themselves. Returns the updated account. */
export async function updateProfile(db: Database, user: User, data: Input): Promise<User> {
  const changes: Partial<typeof users.$inferInsert> = {};
  if (has(data, 'name')) {
    const name = text(data.name).trim();
    checkName(name);
    Object.assign(changes, splitName(name));
  }
  if (has(data, 'phone')) {
    const raw = text(data.phone).trim() || null;
    checkPhone(raw);
    const phone = raw ? (normalizePhone(raw) ?? raw) : null;
    if (phone !== user.phone) {
      changes.phoneVerifiedAt = null; // a different number has to be confirmed again
    }
    changes.phone = phone;
  }
  if (has(data, 'organization')) {
    changes.organization = cleanText(data.organization, 150);
  }
  if (has(data, 'locale')) {
    changes.locale = cleanText(data.locale, 10);
  }
  if (Object.keys(changes).length > 0) {
    await db.update(users).set(changes).where(eq(users.id, user.id));
  }

  if (DOCTOR_ROLES.has(roleOf(user.role))) {
    const profile = await clinicianProfile(db, user.id);
    if (profile) {
      await updateClinicianProfile(db, profile, data);
    }
  }
  return { ...user, ...changes };
}


async function updateClinicianProfile(db: Database, profile: ClinicianProfile, data: Input): Promise<void> {
  const changes: Partial<typeof clinicianProfiles.$inferInsert> = {};
  if (has(data, 'specialty')) {
    const specialty = text(data.specialty).trim();
    if (specialty.length < 2 || specialty.length > 120) {
      throw new AppError('Enter your specialty.', 422, 'invalid_specialty');
    }
    changes.specialty = specialty;
  }
  if (has(data, 'bio')) {
    changes.bio = cleanText(data.bio, 2000);
  }
  if (has(data, 'listed')) {
    changes.listed = truthy(data.listed) && profile.verifiedAt !== null;
  }
  if (has(data, 'years_experience')) {
    const raw = text(data.years_experience).trim();
    const years = raw === '' ? null : Number.parseInt(raw, 10);
    if (years !== null && Number.isNaN(years)) {
      throw new AppError('Years of experience must be a whole number.', 422, 'invalid_request');
    }
    changes.yearsExperience = years === null ? null : Math.max(0, Math.min(years, 80));
  }
  if (has(data, 'consult_modes')) {
    const modes = Array.isArray(data.consult_modes)
      ? data.consult_modes.filter((m): m is string => typeof m === 'string' && ALL_CONSULT_MODES.includes(m))
      : [];
    changes.consultModesJson = JSON.stringify(modes.length > 0 ? modes : ALL_CONSULT_MODES);
  }
  if (Object.keys(changes).length > 0) {
    await db.update(clinicianProfiles).set(changes).where(eq(clinicianProfiles.id, profile.id));
  }
}


// ---------------------------------------------------------------------------------- e-mail

export async function sendVerificationEmail(ctx: AppContext, session: Session, user: User): Promise<void> {
  const token = await issueToken(session.db, user.id, 'verify_email', TTL.verify_email);
  const url = ctx.mailer.link(`/verify-email?token=${token}`);
  const name = displayName(user);
  await ctx.mailer.queue(session, {
    to: user.email,
    subject: 'Confirm your e-mail address for MIPAAS',
    text: `Hi ${name},\n\nConfirm your e-mail to activate everything on your MIPAAS account:\n${url}\n\nThe link is valid for 24 hours.`,
    html: ctx.mailer.html(
      'Confirm your e-mail address',
      [
        `Hi ${name},`,
        'Confirm your e-mail to unlock care connections, alerts and password recovery on your MIPAAS account. ' +
          'The link is valid for 24 hours.',
      ],
      { label: 'Confirm e-mail', url },
    ),
    kind: 'verify_email',
    userId: user.id,
  });
}


export async function confirmEmail(ctx: AppContext, session: Session, token: string): Promise<User> {
  const row = await consumeToken(session.db, 'verify_email', token);
  const user = row ? await findUser(session.db, row.userId) : null;
  if (!user) {
    throw new AppError('This verification link is invalid or has expired.', 400, 'bad_token');
  }
  if (user.emailVerifiedAt !== null) {
    return user;
  }
  const emailVerifiedAt = new Date();
  await session.db.update(users).set({ emailVerifiedAt }).where(eq(users.id, user.id));
  await notify(
    ctx,
    session,
    user.id,
    'account.security',
    'E-mail address confirmed',
    'Your e-mail address is verified. Alerts and password recovery are now active.',
    { link: '/account', email: false },
  );
  return { ...user, emailVerifiedAt };
}


export function requireVerifiedEmail(user: User): void {
  if (user.emailVerifiedAt === null) {
    throw new AppError(
      'Please confirm your e-mail address first (check your inbox for the link).',
      403,
      'email_unverified',
    );
  }
}


// ---------------------------------------------------------------------------------- passwords

/** Always looks successful to the caller (no account enumeration). */
export async function sendPasswordReset(ctx: AppContext, session: Session, email: string): Promise<void> {
  const [user] = await session.db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = ${normalizeEmail(email)}`)
    .limit(1);
  if (!user?.isActive) {
    return;
  }
  const token = await issueToken(session.db, user.id, 'reset_password', TTL.reset_password);
  const url = ctx.mailer.link(`/reset-password?token=${token}`);
  const name = displayName(user);
  await ctx.mailer.queue(session, {
    to: user.email,
    subject: 'Reset your MIPAAS password',
    text: `Hi ${name},\n\nUse this link to choose a new password:\n${url}\n\nIt is valid for one hour. If you didn't ask for this, ignore this e-mail.`,
    html: ctx.mailer.html(
      'Reset your password',
      [`Hi ${name},`, 'Use the button below to choose a new password. The link is valid for one hour.'],
      { label: 'Choose a new password', url },
    ),
    kind: 'reset_password',
    userId: user.id,
  });
}


export async function resetPassword(
  ctx: AppContext,
  session: Session,
  token: string,
  password: string,
): Promise<User> {
  validatePassword(password);
  const row = await consumeToken(session.db, 'reset_password', token);
  const user = row ? await findUser(session.db, row.userId) : null;
  if (!user?.isActive) {
    throw new AppError('This reset link is invalid or has expired.', 400, 'bad_token');
  }
  await setPassword(session.db, user.id, password);
  // Using the link proves control of the mailbox.
  const emailVerifiedAt = user.emailVerifiedAt ?? new Date();
  await session.db.update(users).set({ emailVerifiedAt }).where(eq(users.id, user.id));
  await revokeAllSessions(session.db, user.id);
  await notify(
    ctx,
    session,
    user.id,
    'account.security',
    'Your password was reset',
    "All other sessions were signed out. If this wasn't you, contact support immediately.",
    { link: '/account' },
  );
  return { ...user, emailVerifiedAt };
}


export async function changePassword(
  ctx: AppContext,
  session: Session,
  user: User,
  current: string,
  next: string,
  keepToken: string | null,
): Promise<void> {
  if (!(await verifyPassword(user.passwordHash, current))) {
    throw new AppError('Your current password is incorrect.', 400, 'wrong_password');
  }
  if (current === next) {
    throw new AppError("Choose a password you haven't used before.", 422, 'weak_password');
  }
  await setPassword(session.db, user.id, next);
  await revokeOtherSessions(session.db, user.id, keepToken);
  await notify(
    ctx,
    session,
    user.id,
    'account.security',
    'Your password was changed',
    "Other devices were signed out. If this wasn't you, reset your password now.",
    { link: '/account' },
  );
}


// ---------------------------------------------------------------------------------- deletion

/**
 * Erase a patient's account and everything stored under it. Dependent rows go through the
 * ON DELETE CASCADE foreign keys; the caller removes the files after the commit. Clinician and
 * staff accounts are not self-service: their signed reports are part of other people's records.
 */
export async function deletePatientAccount(
  ctx: AppContext,
  session: Session,
  user: User,
  password: string,
  code: string | null,
): Promise<string> {
  if (roleOf(user.role) !== 'patient') {
    throw new AppError(
      "Clinician and staff accounts can't be deleted here. Contact support to close yours.",
      409,
      'not_self_service',
    );
  }
  if (!(await verifyPassword(user.passwordHash, password))) {
    throw new AppError('Your password is incorrect.', 400, 'wrong_password');
  }
  if (user.isMfaEnabled && !(await mfaCheck(ctx, session.db, user, code ?? ''))) {
    throw new AppError("That code isn't right.", 400, 'bad_code');
  }
  const name = displayName(user);
  const links = await session.db
    .select({ doctorId: careLinks.doctorId })
    .from(careLinks)
    .where(and(eq(careLinks.patientId, user.id), eq(careLinks.status, 'active')));
  for (const link of links) {
    await notify(
      ctx,
      session,
      link.doctorId,
      'care.accepted',
      `${name} closed their MIPAAS account`,
      'Their shared record and your messages with them have been removed.',
      { link: '/doctor/patients' },
    );
  }
  await session.db.delete(users).where(eq(users.id, user.id));
  return user.id;
}


// ---------------------------------------------------------------------------------- doctors

export async function ensureShareCode(db: Database, profile: ClinicianProfile): Promise<string> {
  if (profile.shareCode) {
    return profile.shareCode;
  }
  for (;;) {
    const code = shortCode(6, 'DR-');
    const [taken] = await db
      .select({ id: clinicianProfiles.id })
      .from(clinicianProfiles)
      .where(eq(clinicianProfiles.shareCode, code))
      .limit(1);
    if (!taken) {
      await db.update(clinicianProfiles).set({ shareCode: code }).where(eq(clinicianProfiles.id, profile.id));
      return code;
    }
  }
}


export async function pendingDoctors(db: Database): Promise<{ user: User; profile: ClinicianProfile }[]> {
  return db
    .select({ user: users, profile: clinicianProfiles })
    .from(users)
    .innerJoin(clinicianProfiles, eq(clinicianProfiles.userId, users.id))
    .where(eq(users.role, 'doctor_pending'))
    .orderBy(asc(users.createdAt));
}


export async function verifyDoctor(
  ctx: AppContext,
  session: Session,
  user: User,
  by: string,
  note: string | null,
): Promise<void> {
  const profile = await clinicianProfile(session.db, user.id);
  if (!profile) {
    throw new AppError('This account has no clinician profile.', 400, 'not_clinician');
  }
  if (roleOf(user.role) === 'doctor_pending') {
    await session.db.update(users).set({ role: 'doctor' }).where(eq(users.id, user.id));
  }
  await session.db
    .update(clinicianProfiles)
    .set({
      verifiedAt: new Date(),
      verifiedBy: by.slice(0, 255),
      rejectedAt: null,
      rejectionReason: null,
      listed: profile.listed ?? true,
    })
    .where(eq(clinicianProfiles.id, profile.id));
  await ensureShareCode(session.db, profile);
  await revokeAllSessions(session.db, user.id); // permissions changed: sign in again
  await notify(
    ctx,
    session,
    user.id,
    'account.verification',
    'Your doctor account is verified',
    `Clinical tools are unlocked. Sign in again to open the doctor workstation${note ? `. Note from the reviewer: ${note}` : '.'}`,
    { link: '/doctor', emailCta: 'Open the workstation' },
  );
}


export async function rejectDoctor(
  ctx: AppContext,
  session: Session,
  user: User,
  by: string,
  rawReason: string,
): Promise<void> {
  const profile = await clinicianProfile(session.db, user.id);
  if (!profile) {
    throw new AppError('This account has no clinician profile.', 400, 'not_clinician');
  }
  const reason = rawReason.trim().slice(0, 500);
  if (reason.length < 3) {
    throw new AppError('Give the applicant a reason.', 422, 'invalid_reason');
  }
  await session.db
    .update(clinicianProfiles)
    .set({ rejectedAt: new Date(), rejectionReason: reason, verifiedBy: by.slice(0, 255) })
    .where(eq(clinicianProfiles.id, profile.id));
  await notify(
    ctx,
    session,
    user.id,
    'account.verification',
    "We couldn't verify your medical registration",
    `Reason: ${reason}. Update your details from your account page and we'll look again.`,
    { link: '/account', severity: 'warning' },
  );
}


export async function resubmitLicence(
  db: Database,
  user: User,
  licenceRaw: string,
  specialtyRaw: string,
): Promise<void> {
  const profile = await clinicianProfile(db, user.id);
  if (!profile || roleOf(user.role) !== 'doctor_pending') {
    throw new AppError('Only pending doctor accounts can update their licence.', 403);
  }
  const licence = licenceRaw.trim();
  const specialty = specialtyRaw.trim();
  checkLicence(licence, specialty);
  await db
    .update(clinicianProfiles)
    .set({ licenseNumber: licence, specialty, rejectedAt: null, rejectionReason: null })
    .where(eq(clinicianProfiles.id, profile.id));
}
