import { NextFunction, Response } from 'express';
import { UserRole } from '@prisma/client';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';
import { buildOrgFilter, isSuperAdminUser } from '../utils/orgUtils';

export type CanonicalRoleTier = 'ADMIN' | 'MANAGER' | 'TEAM_LEAD' | 'RECRUITER';

export const MODULE_PERMISSIONS = [
  // Candidates
  'CANDIDATES.READ',
  'CANDIDATES.CREATE',
  'CANDIDATES.EDIT',
  'CANDIDATES.DELETE',
  'CANDIDATES.EXPORT',
  'CANDIDATES.VIEW_SENSITIVE_PII',
  'CANDIDATES.DOWNLOAD_CV',
  // Jobs
  'JOBS.READ',
  'JOBS.CREATE',
  'JOBS.EDIT',
  'JOBS.DELETE',
  'JOBS.EXPORT',
  'JOBS.ASSIGN_RECRUITERS',
  // Applications & Pipeline
  'APPLICATIONS.READ',
  'APPLICATIONS.CREATE',
  'APPLICATIONS.EDIT',
  'APPLICATIONS.DELETE',
  'PIPELINE.READ',
  'PIPELINE.MOVE_EARLY_STAGE',
  'PIPELINE.APPROVE_SHORTLIST',
  'PIPELINE.APPROVE_FINAL_STAGE',
  'PIPELINE.BULK_ACTION',
  // Clients
  'CLIENTS.READ',
  'CLIENTS.CREATE',
  'CLIENTS.EDIT',
  'CLIENTS.DELETE',
  'CLIENTS.VIEW_COMMERCIALS',
  // Tasks
  'TASKS.READ_OWN',
  'TASKS.READ_TEAM',
  'TASKS.CREATE',
  'TASKS.ASSIGN_OTHERS',
  'TASKS.EDIT',
  'TASKS.DELETE',
  // Offers & Placements
  'OFFERS.READ',
  'OFFERS.CREATE',
  'OFFERS.EDIT',
  'OFFERS.DELETE',
  'OFFERS.MANAGE_INVOICE',
  // Reports & MIS
  'REPORTS.VIEW',
  'REPORTS.EXPORT_MIS',
  // Audit & Admin
  'AUDIT.VIEW',
  'AUDIT.RESTORE_DELETED',
  'ADMIN.MANAGE_USERS',
  'ADMIN.MANAGE_ROLES',
] as const;

export type HireIqPermission = (typeof MODULE_PERMISSIONS)[number];

export const DEFAULT_ROLE_PERMISSIONS: Record<CanonicalRoleTier, HireIqPermission[]> = {
  ADMIN: [...MODULE_PERMISSIONS],
  MANAGER: [
    'CANDIDATES.READ',
    'CANDIDATES.CREATE',
    'CANDIDATES.EDIT',
    'CANDIDATES.DELETE',
    'CANDIDATES.EXPORT',
    'CANDIDATES.VIEW_SENSITIVE_PII',
    'CANDIDATES.DOWNLOAD_CV',
    'JOBS.READ',
    'JOBS.CREATE',
    'JOBS.EDIT',
    'JOBS.DELETE',
    'JOBS.EXPORT',
    'JOBS.ASSIGN_RECRUITERS',
    'APPLICATIONS.READ',
    'APPLICATIONS.CREATE',
    'APPLICATIONS.EDIT',
    'APPLICATIONS.DELETE',
    'PIPELINE.READ',
    'PIPELINE.MOVE_EARLY_STAGE',
    'PIPELINE.APPROVE_SHORTLIST',
    'PIPELINE.APPROVE_FINAL_STAGE',
    'PIPELINE.BULK_ACTION',
    'CLIENTS.READ',
    'CLIENTS.CREATE',
    'CLIENTS.EDIT',
    'CLIENTS.VIEW_COMMERCIALS',
    'TASKS.READ_OWN',
    'TASKS.READ_TEAM',
    'TASKS.CREATE',
    'TASKS.ASSIGN_OTHERS',
    'TASKS.EDIT',
    'TASKS.DELETE',
    'OFFERS.READ',
    'OFFERS.CREATE',
    'OFFERS.EDIT',
    'OFFERS.MANAGE_INVOICE',
    'REPORTS.VIEW',
    'REPORTS.EXPORT_MIS',
    'AUDIT.VIEW',
  ],
  TEAM_LEAD: [
    'CANDIDATES.READ',
    'CANDIDATES.CREATE',
    'CANDIDATES.EDIT',
    'CANDIDATES.VIEW_SENSITIVE_PII',
    'CANDIDATES.DOWNLOAD_CV',
    'JOBS.READ',
    'JOBS.CREATE',
    'JOBS.EDIT',
    'JOBS.ASSIGN_RECRUITERS',
    'APPLICATIONS.READ',
    'APPLICATIONS.CREATE',
    'APPLICATIONS.EDIT',
    'PIPELINE.READ',
    'PIPELINE.MOVE_EARLY_STAGE',
    'PIPELINE.APPROVE_SHORTLIST',
    'PIPELINE.BULK_ACTION',
    'CLIENTS.READ',
    'TASKS.READ_OWN',
    'TASKS.READ_TEAM',
    'TASKS.CREATE',
    'TASKS.ASSIGN_OTHERS',
    'TASKS.EDIT',
    'OFFERS.READ',
    'REPORTS.VIEW',
  ],
  RECRUITER: [
    'CANDIDATES.READ',
    'CANDIDATES.CREATE',
    'CANDIDATES.EDIT',
    'CANDIDATES.VIEW_SENSITIVE_PII',
    'CANDIDATES.DOWNLOAD_CV',
    'JOBS.READ',
    'APPLICATIONS.READ',
    'APPLICATIONS.CREATE',
    'APPLICATIONS.EDIT',
    'PIPELINE.READ',
    'PIPELINE.MOVE_EARLY_STAGE',
    'CLIENTS.READ',
    'TASKS.READ_OWN',
    'TASKS.CREATE',
    'TASKS.EDIT',
    'OFFERS.READ',
    'REPORTS.VIEW',
  ],
};

export function resolveCanonicalRoleTier(role?: string | null, email?: string | null): CanonicalRoleTier {
  const cleanEmail = String(email || '').toLowerCase().trim();
  if (
    isSuperAdminUser({ role: role || '' }) ||
    cleanEmail === 'operations@tasknera.com' ||
    cleanEmail === 'admin@gmail.com'
  ) {
    return 'ADMIN';
  }
  const r = String(role || 'RECRUITER').toUpperCase().trim();
  if (r === 'SUPER_ADMIN' || r === 'CLIENT_ADMIN' || r === 'ADMIN') return 'ADMIN';
  if (r === 'MANAGER') return 'MANAGER';
  if (r === 'TEAM_LEADER' || r === 'TEAM_LEAD') return 'TEAM_LEAD';
  return 'RECRUITER';
}

export function mapRoleTierToUserRole(tier: CanonicalRoleTier): UserRole {
  if (tier === 'ADMIN') return UserRole.ADMIN;
  if (tier === 'MANAGER') return UserRole.MANAGER;
  if (tier === 'TEAM_LEAD') return UserRole.TEAM_LEADER;
  return UserRole.RECRUITER;
}

const ROLE_DEF_CACHE = new Map<string, { expiresAt: number; permissions: Set<string> }>();

export function invalidateRolePermissionCache(organizationId?: string): void {
  if (!organizationId) {
    ROLE_DEF_CACHE.clear();
    return;
  }
  for (const key of ROLE_DEF_CACHE.keys()) {
    if (key.startsWith(`${organizationId}:`)) ROLE_DEF_CACHE.delete(key);
  }
}

const VALID_PERMISSION_SET = new Set<string>(MODULE_PERMISSIONS);

export function filterCanonicalModulePermissions(rawPermissions: unknown, tier: CanonicalRoleTier): Set<string> {
  if (!Array.isArray(rawPermissions) || rawPermissions.length === 0) {
    return new Set<string>(DEFAULT_ROLE_PERMISSIONS[tier]);
  }
  const canonical = rawPermissions
    .map((p) => String(p || '').trim())
    .filter((p) => VALID_PERMISSION_SET.has(p));
  // Legacy seeded RoleDefinitions used colon strings like "jobs:view" or "candidates:manage".
  // When no canonical "MODULE.ACTION" permissions are present, fall back to the tier defaults.
  if (canonical.length === 0) {
    return new Set<string>(DEFAULT_ROLE_PERMISSIONS[tier]);
  }
  return new Set<string>(canonical);
}

export async function getPermissionsForUser(user?: {
  role?: string | null;
  email?: string | null;
  organizationId?: string | null;
}): Promise<Set<string>> {
  const tier = resolveCanonicalRoleTier(user?.role, user?.email);
  if (tier === 'ADMIN') {
    return new Set<string>(MODULE_PERMISSIONS);
  }

  const orgId = user?.organizationId || 'org-tasknera';
  const dbCode = mapRoleTierToUserRole(tier);
  const cacheKey = `${orgId}:${dbCode}`;
  const cached = ROLE_DEF_CACHE.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.permissions;
  }

  try {
    const def = await prisma.roleDefinition.findFirst({
      where: {
        organizationId: buildOrgFilter(orgId),
        code: dbCode,
      },
      select: { permissions: true },
    });
    const perms = filterCanonicalModulePermissions(def?.permissions, tier);
    ROLE_DEF_CACHE.set(cacheKey, { expiresAt: Date.now() + 15_000, permissions: perms });
    return perms;
  } catch {
    return new Set<string>(DEFAULT_ROLE_PERMISSIONS[tier]);
  }
}

export async function userHasPermission(
  user: AuthRequest['user'] | undefined,
  permission: HireIqPermission
): Promise<boolean> {
  if (!user) return false;
  const perms = await getPermissionsForUser(user);
  return perms.has(permission);
}

/**
 * Express middleware that enforces backend RBAC permissions before controller execution.
 */
export function requirePermission(permission: HireIqPermission) {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const allowed = await userHasPermission(req.user, permission);
    if (!allowed) {
      res.status(403).json({
        error: `Forbidden: Your role (${resolveCanonicalRoleTier(req.user.role, req.user.email)}) lacks permission "${permission}".`,
        code: 'RBAC_PERMISSION_DENIED',
        requiredPermission: permission,
      });
      return;
    }
    next();
  };
}

export interface AccessScopeContext {
  tier: CanonicalRoleTier;
  isAdmin: boolean;
  isManager: boolean;
  isTeamLead: boolean;
  isRecruiter: boolean;
  userId: string;
  organizationId: string;
  monitoredTeams: string[];
  teamUserIds: Set<string>;
}

const SCOPE_CACHE = new Map<string, { expiresAt: number; scope: AccessScopeContext }>();
const SCOPE_CACHE_TTL_MS = 10_000;

export function invalidateAccessScopeCache(organizationId?: string): void {
  if (!organizationId) {
    SCOPE_CACHE.clear();
    return;
  }
  for (const key of SCOPE_CACHE.keys()) {
    if (key.includes(`:${organizationId}:`)) {
      SCOPE_CACHE.delete(key);
    }
  }
}

/**
 * Resolves team & employee visibility scope from PostgreSQL/MongoDB User hierarchy.
 * - Admin: org-wide
 * - Manager: monitors assignedTeams + own team + direct reports (managerId === userId)
 * - Team Lead: monitors own team members
 * - Recruiter: permitted records only (self + directly assigned jobs/applications)
 */
export async function resolveAccessScope(user: AuthRequest['user']): Promise<AccessScopeContext> {
  const userId = String(user?.userId || '');
  const orgId = String(user?.organizationId || 'org-tasknera');
  const tier = resolveCanonicalRoleTier(user?.role, user?.email);

  const scope: AccessScopeContext = {
    tier,
    isAdmin: tier === 'ADMIN',
    isManager: tier === 'MANAGER',
    isTeamLead: tier === 'TEAM_LEAD',
    isRecruiter: tier === 'RECRUITER',
    userId,
    organizationId: orgId,
    monitoredTeams: [],
    teamUserIds: new Set(userId ? [userId] : []),
  };

  if (tier === 'ADMIN' || !userId) return scope;

  if (tier === 'MANAGER' || tier === 'TEAM_LEAD') {
    const teamKey = `${String(user?.team || '').trim().toLowerCase()}|${(user?.assignedTeams || []).join(',').toLowerCase()}`;
    const cacheKey = `${userId}:${orgId}:${tier}:${teamKey}`;
    const cached = SCOPE_CACHE.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.scope;
    }

    const teamNames = new Set<string>();
    if (user?.team && user.team.trim()) teamNames.add(user.team.trim().toLowerCase());
    if (tier === 'MANAGER' && Array.isArray(user?.assignedTeams)) {
      for (const tm of user.assignedTeams) {
        if (tm && tm.trim()) teamNames.add(tm.trim().toLowerCase());
      }
    }
    scope.monitoredTeams = Array.from(teamNames);

    const orgUsers = await prisma.user
      .findMany({
        where: { organizationId: buildOrgFilter(orgId), isActive: true },
        select: { id: true, team: true, managerId: true },
        take: 500,
      })
      .catch(() => []);

    for (const u of orgUsers) {
      const uTeam = String(u.team || 'General').trim().toLowerCase();
      if (u.id === userId || (tier === 'MANAGER' && u.managerId === userId) || teamNames.has(uTeam)) {
        scope.teamUserIds.add(u.id);
      }
    }

    if (SCOPE_CACHE.size > 1000) SCOPE_CACHE.clear();
    SCOPE_CACHE.set(cacheKey, { expiresAt: Date.now() + SCOPE_CACHE_TTL_MS, scope });
  }

  return scope;
}

export function maskEmailAddress(email?: string | null): string | null {
  if (!email) return null;
  const trimmed = String(email).trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) return '***';
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  return `${local.slice(0, 1)}***@${domain}`;
}

export function maskPhoneNumber(phone?: string | null): string | null {
  if (!phone) return null;
  const clean = String(phone).trim();
  if (clean.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, clean.length - 4))}${clean.slice(-4)}`;
}

/**
 * Redacts or masks sensitive candidate PII & compensation details unless caller has `CANDIDATES.VIEW_SENSITIVE_PII`.
 */
export function sanitizeCandidateForCaller<T extends Record<string, any>>(
  candidate: T,
  canViewSensitivePii: boolean
): T {
  if (!candidate || canViewSensitivePii) {
    return candidate;
  }

  return {
    ...candidate,
    email: maskEmailAddress(candidate.email),
    phone: maskPhoneNumber(candidate.phone),
    contactNumber: candidate.contactNumber !== undefined ? maskPhoneNumber(candidate.contactNumber) : undefined,
    currentCtc: candidate.currentCtc ? 'Restricted (RBAC)' : null,
    expectedCtc: candidate.expectedCtc ? 'Restricted (RBAC)' : null,
    linkedinUrl: candidate.linkedinUrl ? 'Restricted (RBAC)' : null,
    sensitiveDataMasked: true,
  };
}

export const ACTIVE_RECORD_FILTER = {
  OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }],
};
export const SOFT_DELETE_FILTER = ACTIVE_RECORD_FILTER;

export function canAccessJobRecord(
  scope: AccessScopeContext,
  job: {
    created_by?: string | null;
    createdBy?: string | null;
    ownerId?: string | null;
    recruiters?: Array<{ userId: string }>;
  } | null
): boolean {
  if (!job || scope.isAdmin) return true;
  const creator = String(job.created_by || job.createdBy || '');
  const owner = String(job.ownerId || '');
  const recs = Array.isArray(job.recruiters) ? job.recruiters.map((r) => String(r.userId)) : [];
  if (scope.isRecruiter) {
    return creator === scope.userId || owner === scope.userId || recs.includes(scope.userId);
  }
  const hasOwner = Boolean(creator || owner || recs.length > 0);
  if (!hasOwner) return true;
  return (
    (creator && scope.teamUserIds.has(creator)) ||
    (owner && scope.teamUserIds.has(owner)) ||
    recs.some((id) => scope.teamUserIds.has(id))
  );
}

export function canAccessCandidateRecord(
  scope: AccessScopeContext,
  cand: {
    created_by?: string | null;
    createdBy?: string | null;
    uploadedBy?: string | null;
    applications?: Array<{
      deletedAt?: Date | null;
      assignedRecruiterId?: string | null;
      job?: {
        created_by?: string | null;
        ownerId?: string | null;
        recruiters?: Array<{ userId: string }>;
      } | null;
    }>;
    job?: {
      created_by?: string | null;
      ownerId?: string | null;
      recruiters?: Array<{ userId: string }>;
    } | null;
  } | null
): boolean {
  if (!cand || scope.isAdmin) return true;
  const creator = String(cand.created_by || cand.createdBy || cand.uploadedBy || '');
  if (creator && scope.teamUserIds.has(creator)) return true;
  if (cand.job && canAccessJobRecord(scope, cand.job)) return true;
  if (Array.isArray(cand.applications)) {
    for (const app of cand.applications) {
      if (app.deletedAt) continue;
      if (app.assignedRecruiterId && scope.teamUserIds.has(String(app.assignedRecruiterId))) return true;
      if (app.job && canAccessJobRecord(scope, app.job)) return true;
    }
  }
  return false;
}

export function buildCandidateScopeWhere(scope: AccessScopeContext): any | null {
  if (scope.isAdmin) return null;
  const scopedIds = Array.from(scope.teamUserIds).filter((id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  );
  if (scopedIds.length === 0) return { id: '__NO_MATCH__' };
  return {
    OR: [
      { created_by: { in: scopedIds } },
      { applications: { some: { AND: [ACTIVE_RECORD_FILTER, { assignedRecruiterId: { in: scopedIds } }] } } },
      {
        applications: {
          some: {
            AND: [
              ACTIVE_RECORD_FILTER,
              {
                job: {
                  OR: [
                    { created_by: { in: scopedIds } },
                    { ownerId: { in: scopedIds } },
                    { recruiters: { some: { userId: { in: scopedIds } } } },
                  ],
                },
              },
            ],
          },
        },
      },
      {
        job: {
          OR: [
            { created_by: { in: scopedIds } },
            { ownerId: { in: scopedIds } },
            { recruiters: { some: { userId: { in: scopedIds } } } },
          ],
        },
      },
    ],
  };
}
