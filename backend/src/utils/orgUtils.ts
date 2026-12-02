import { PrismaClient } from '@prisma/client';

export const INTERNAL_ORG_IDS = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (val?: string | null): boolean => Boolean(val && UUID_REGEX.test(val.trim()));

export const isSameOrg = (orgA?: string | null, orgB?: string | null): boolean => {
  const a = String(orgA || 'org-tasknera').trim();
  const b = String(orgB || 'org-tasknera').trim();
  if (a === b) return true;
  return INTERNAL_ORG_IDS.includes(a) && INTERNAL_ORG_IDS.includes(b);
};

export const buildOrgFilter = (orgId?: string | null) => {
  const resolved = String(orgId || 'org-tasknera').trim();
  return INTERNAL_ORG_IDS.includes(resolved)
    ? { in: INTERNAL_ORG_IDS }
    : resolved;
};

export const isSuperAdminUser = (user?: { role?: string | null } | null): boolean => {
  return String(user?.role || '').toUpperCase().trim() === 'SUPER_ADMIN';
};

export const isAdminOrSuperAdmin = (user?: { role?: string | null } | null): boolean => {
  const role = String(user?.role || '').toUpperCase().trim();
  return role === 'SUPER_ADMIN' || role === 'CLIENT_ADMIN' || role === 'ADMIN';
};

/**
 * Resolves a valid Organization.id FK for audit_logs without ever cross-associating unrelated tenants.
 */
export const resolveAuditOrgId = async (
  prisma: PrismaClient,
  orgId?: string | null
): Promise<string | null> => {
  const clean = String(orgId || '').trim();
  if (!clean) return null;
  if (INTERNAL_ORG_IDS.includes(clean)) {
    const internal = await prisma.organization
      .findFirst({ where: { id: { in: INTERNAL_ORG_IDS } }, select: { id: true } })
      .catch(() => null);
    return internal?.id || null;
  }
  if (isUuid(clean)) {
    const found = await prisma.organization
      .findUnique({ where: { id: clean }, select: { id: true } })
      .catch(() => null);
    return found?.id || null;
  }
  return null;
};
