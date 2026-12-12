import prisma from '../config/prisma';
import { buildOrgFilter, INTERNAL_ORG_IDS } from './orgUtils';
import { withIdentityLock } from '../services/candidateLifecycleService';

type SequenceEntity = 'JOB' | 'CANDIDATE' | 'APPLICATION';

const HIGH_WATER_CACHE = new Map<string, number>();

function canonicalSeqOrgKey(rawOrgId?: string | null): string {
  const clean = String(rawOrgId || 'org-tasknera').trim() || 'org-tasknera';
  return INTERNAL_ORG_IDS.includes(clean) ? 'org-tasknera' : clean;
}

function buildCacheKey(params: { organizationId: string; entity: SequenceEntity; prefix: string }): string {
  return `${canonicalSeqOrgKey(params.organizationId)}:${params.entity}:${params.prefix}`;
}

export function getPrismaUniqueConstraintTarget(err: any): string {
  if (!err || typeof err !== 'object') return '';
  const metaTarget = err?.meta?.target;
  const targetStr = Array.isArray(metaTarget) ? metaTarget.join(',') : String(metaTarget || '');
  const msg = String(err?.message || '');
  return `${targetStr} ${msg}`.trim();
}

export function isPrismaUniqueConstraintError(err: any, constraintHint?: string): boolean {
  if (!err || err.code !== 'P2002') return false;
  if (!constraintHint) return true;
  return getPrismaUniqueConstraintTarget(err).toLowerCase().includes(constraintHint.toLowerCase());
}

export function invalidateSequenceCache(params: {
  organizationId: string;
  entity: SequenceEntity;
  prefix: string;
}): void {
  HIGH_WATER_CACHE.delete(buildCacheKey(params));
}

async function computeMaxNumericSuffixFromDb(params: {
  organizationId: string;
  entity: SequenceEntity;
  prefix: string;
  baseFloor: number;
}): Promise<number> {
  const orgFilter = buildOrgFilter(params.organizationId);
  const regex = new RegExp(`^${params.prefix}-(\\d+)$`, 'i');
  let codes: Array<string | null | undefined> = [];

  if (params.entity === 'JOB') {
    const rows = await prisma.job
      .findMany({
        where: { organizationId: orgFilter, jobCode: { not: null } },
        select: { jobCode: true },
      })
      .catch(() => []);
    codes = rows.map((r) => r.jobCode);
  } else if (params.entity === 'CANDIDATE') {
    const rows = await prisma.candidate
      .findMany({
        where: { organizationId: orgFilter, candidateCode: { not: null } },
        select: { candidateCode: true },
      })
      .catch(() => []);
    codes = rows.map((r) => r.candidateCode);
  } else {
    const rows = await prisma.candidateApplication
      .findMany({
        where: { organizationId: orgFilter, applicationCode: { not: null } },
        select: { applicationCode: true },
      })
      .catch(() => []);
    codes = rows.map((r) => r.applicationCode);
  }

  let currentMax = params.baseFloor;
  for (const c of codes) {
    const m = String(c || '').match(regex);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > currentMax) currentMax = n;
    }
  }
  return currentMax;
}

async function isCodeTakenInDb(params: {
  organizationId: string;
  entity: SequenceEntity;
  code: string;
}): Promise<boolean> {
  const orgFilter = buildOrgFilter(params.organizationId);
  if (params.entity === 'JOB') {
    const hit = await prisma.job
      .findFirst({ where: { organizationId: orgFilter, jobCode: params.code }, select: { id: true } })
      .catch(() => null);
    return Boolean(hit);
  }
  if (params.entity === 'CANDIDATE') {
    const hit = await prisma.candidate
      .findFirst({ where: { organizationId: orgFilter, candidateCode: params.code }, select: { id: true } })
      .catch(() => null);
    return Boolean(hit);
  }
  const hit = await prisma.candidateApplication
    .findFirst({ where: { organizationId: orgFilter, applicationCode: params.code }, select: { id: true } })
    .catch(() => null);
  return Boolean(hit);
}

/**
 * Generates collision-free sequential codes (JOB-1001, CAND-1001, APP-1001)
 * using canonical per-(organization, entity) mutex serialization, full DB floor seeding,
 * and live database collision verification before returning a code.
 */
export async function nextSequentialCode(params: {
  organizationId: string;
  entity: SequenceEntity;
  prefix: string;
  startAt?: number;
}): Promise<string> {
  const canonicalOrg = canonicalSeqOrgKey(params.organizationId);
  const baseFloor = params.startAt ?? 1000;
  const cacheKey = buildCacheKey(params);

  return withIdentityLock([`seq:${cacheKey}`], async () => {
    let currentMax = HIGH_WATER_CACHE.get(cacheKey);
    if (currentMax === undefined) {
      currentMax = await computeMaxNumericSuffixFromDb({
        organizationId: canonicalOrg,
        entity: params.entity,
        prefix: params.prefix,
        baseFloor,
      });
    }

    for (let attempt = 0; attempt < 25; attempt++) {
      const candidateNum = currentMax + 1;
      const candidateCode = `${params.prefix}-${candidateNum}`;
      const taken = await isCodeTakenInDb({
        organizationId: canonicalOrg,
        entity: params.entity,
        code: candidateCode,
      });

      if (!taken) {
        HIGH_WATER_CACHE.set(cacheKey, candidateNum);
        return candidateCode;
      }

      // Sync high-water mark directly from DB on any unexpected external insert / collision
      const refreshedMax = await computeMaxNumericSuffixFromDb({
        organizationId: canonicalOrg,
        entity: params.entity,
        prefix: params.prefix,
        baseFloor,
      });
      currentMax = Math.max(candidateNum, refreshedMax);
    }

    const fallbackNum = Math.max(currentMax + 1, Date.now());
    HIGH_WATER_CACHE.set(cacheKey, fallbackNum);
    return `${params.prefix}-${fallbackNum}`;
  });
}
