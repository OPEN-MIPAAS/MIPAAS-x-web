/**
 * Account lookups and the user representation the clients read (`SessionUser` in the web app,
 * the desktop app's user model). Field names are part of the public contract.
 */
import { eq } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import { clinicianProfiles, users, type ClinicianProfile, type User } from '../../db/schema/index.ts';
import { stringList } from '../../lib/json.ts';
import { iso } from '../../lib/time.ts';
import {
  accountType,
  DOCTOR_ROLES,
  homePath,
  permissionsOf,
  ROLE_TITLES,
  roleOf,
  type Role,
} from '../rbac/rbac.ts';

export const ALL_CONSULT_MODES = ['video', 'in_person', 'chat'];

export function displayName(
  user: Pick<User, 'firstName' | 'lastName' | 'username'> | null | undefined,
): string {
  if (!user) {
    return 'Former member';
  }
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username;
}


export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}


export async function findUser(db: Database, id: string): Promise<User | null> {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  return row ?? null;
}


export async function clinicianProfile(db: Database, userId: string): Promise<ClinicianProfile | null> {
  const [row] = await db.select().from(clinicianProfiles).where(eq(clinicianProfiles.userId, userId));
  return row ?? null;
}


export function serializeClinician(profile: ClinicianProfile | null) {
  if (!profile) {
    return null;
  }
  const modes = stringList(profile.consultModesJson);
  return {
    specialty: profile.specialty,
    license_number: profile.licenseNumber,
    verified: profile.verifiedAt !== null,
    verified_at: iso(profile.verifiedAt),
    rejected: profile.rejectedAt !== null,
    rejection_reason: profile.rejectionReason,
    share_code: profile.shareCode,
    listed: Boolean(profile.listed),
    bio: profile.bio,
    years_experience: profile.yearsExperience,
    consult_modes: profile.consultModesJson === null ? ALL_CONSULT_MODES : modes,
  };
}


export function serializeUserCore(user: User) {
  const role: Role = roleOf(user.role);
  return {
    id: user.id,
    name: displayName(user),
    email: user.email,
    username: user.username,
    role,
    role_title: ROLE_TITLES[role],
    organization: user.organization,
    department: user.department,
    phone: user.phone,
    phone_verified: user.phoneVerifiedAt !== null,
    locale: user.locale,
    permissions: permissionsOf(role),
    account_type: accountType(role),
    verification_pending: role === 'doctor_pending',
    email_verified: user.emailVerifiedAt !== null,
    mfa_enabled: user.isMfaEnabled,
    home: homePath(role),
    last_login_at: iso(user.lastLoginAt),
    created_at: iso(user.createdAt),
  };
}


/** The user with their clinician details when the account is a doctor-type account. */
export async function serializeUser(db: Database, user: User) {
  const core = serializeUserCore(user);
  if (!DOCTOR_ROLES.has(core.role)) {
    return core;
  }
  return { ...core, clinician: serializeClinician(await clinicianProfile(db, user.id)) };
}
