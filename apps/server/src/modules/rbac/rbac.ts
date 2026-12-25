/**
 * Roles and permissions. The code is the source of truth: a role's permissions are not stored in
 * the database, so they cannot drift between instances or be edited by a compromised account.
 */

export const ROLES = [
  'admin',
  'radiologist',
  'technician',
  'researcher',
  'auditor',
  'patient',
  'doctor',
  'doctor_pending',
] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'jobs:create',
  'jobs:read',
  'jobs:read_all',
  'jobs:delete',
  'results:read',
  'xai:read',
  'reports:sign',
  'reports:export',
  'models:read',
  'models:manage',
  'models:benchmark',
  'users:manage',
  'audit:read',
  'phi:read',
  'ehr:self',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const CLINICIAN: readonly Permission[] = [
  'jobs:create',
  'jobs:read',
  'results:read',
  'xai:read',
  'reports:sign',
  'reports:export',
  'models:read',
  'phi:read',
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  admin: new Set<Permission>([
    'jobs:create',
    'jobs:read',
    'jobs:read_all',
    'jobs:delete',
    'results:read',
    'xai:read',
    'reports:sign',
    'reports:export',
    'models:read',
    'models:manage',
    'models:benchmark',
    'users:manage',
    'audit:read',
    'phi:read',
  ]),
  radiologist: new Set(CLINICIAN),
  doctor: new Set(CLINICIAN),
  technician: new Set<Permission>(['jobs:create', 'jobs:read', 'results:read', 'models:read', 'phi:read']),
  researcher: new Set<Permission>([
    'jobs:read',
    'results:read',
    'xai:read',
    'models:read',
    'models:benchmark',
  ]),
  auditor: new Set<Permission>(['jobs:read', 'jobs:read_all', 'audit:read', 'models:read']),
  patient: new Set<Permission>(['ehr:self']),
  // A self-registered clinician has no clinical access until an administrator verifies the licence.
  doctor_pending: new Set<Permission>(),
};

export const ROLE_TITLES: Readonly<Record<Role, string>> = {
  admin: 'System Administrator',
  radiologist: 'Thoracic Radiologist',
  technician: 'Imaging Technologist',
  researcher: 'Medical AI Researcher',
  auditor: 'Compliance Auditor',
  patient: 'Patient',
  doctor: 'Doctor',
  doctor_pending: 'Doctor (verification pending)',
};

/** Doctor-type accounts, verified or not. */
export const DOCTOR_ROLES: ReadonlySet<Role> = new Set(['doctor', 'doctor_pending', 'radiologist']);
/** Verified clinicians who may read shared records. */
export const CLINICIAN_ROLES: ReadonlySet<Role> = new Set(['doctor', 'radiologist']);
/** Roles allowed into the doctor workstation (web and desktop). */
export const WORKSTATION_ROLES: ReadonlySet<Role> = new Set(['doctor', 'radiologist', 'admin']);

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}


/** The role of a stored account; unknown values fall back to the least privileged account type. */
export function roleOf(value: string): Role {
  return isRole(value) ? value : 'patient';
}


export function hasPermission(role: Role, permission: Permission): boolean {
  const granted = ROLE_PERMISSIONS[role];
  return granted.has(permission) || (permission === 'jobs:read' && granted.has('jobs:read_all'));
}


export function permissionsOf(role: Role): Permission[] {
  return [...ROLE_PERMISSIONS[role]].sort();
}


export function accountType(role: Role): 'patient' | 'doctor' | 'staff' {
  if (role === 'patient') {
    return 'patient';
  }
  return DOCTOR_ROLES.has(role) ? 'doctor' : 'staff';
}


/** Where the web app sends the account after sign-in. */
export function homePath(role: Role): string {
  if (role === 'patient') {
    return '/patient';
  }
  if (DOCTOR_ROLES.has(role)) {
    return '/doctor';
  }
  return role === 'admin' ? '/admin' : '/account';
}
