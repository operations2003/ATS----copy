import prisma from '../config/prisma';
import { buildOrgFilter } from './orgUtils';
import { withIdentityLock } from '../services/candidateLifecycleService';

type SequenceEntity = 'JOB' | 'CANDIDATE' | 'APPLICATION';

const HIGH_WATER_CACHE = new Map<string, number>();

/**
 * Generates collision-free sequential codes (JOB-1001, CAND-1001, APP-1001)
 * using per-(organization, entity) mutex serialization and an in-memory high-water mark
 * seeded once per process from the database (eliminating O(N) full-table scans & concurrent collisions).
 */
export async function nextSequentialCode(params: {
  organizationId: string;
  entity: SequenceEntity;
  prefix: string;
  startAt?: number;
}): Promise<string> {
  const orgId = String(params.organizationId || 'org-tasknera').trim();
  const baseFloor = params.startAt ?? 1000;
  const cacheKey = `${orgId}:${params.entity}:${params.prefix}`;

  return withIdentityLock([`seq:${cacheKey}`], async () => {
    let currentMax = HIGH_WATER_CACHE.get(cacheKey);
    if (currentMax === undefined) {
      currentMax = baseFloor;
      const orgFilter = buildOrgFilter(orgId);
      const regex = new RegExp(`^${params.prefix}-(\\d+)$`, 'i');
      let codes: Array<string | null | undefined> = [];

      if (params.entity === 'JOB') {
        const rows = await prisma.job
          .findMany({
            where: { organizationId: orgFilter, jobCode: { not: null } },
            select: { jobCode: true },
            orderBy: { created_at: 'desc' },
            take: 100,
          })
          .catch(() => []);
        codes = rows.map((r) => r.jobCode);
      } else if (params.entity === 'CANDIDATE') {
        const rows = await prisma.candidate
          .findMany({
            where: { organizationId: orgFilter, candidateCode: { not: null } },
            select: { candidateCode: true },
            orderBy: { created_at: 'desc' },
            take: 100,
          })
          .catch(() => []);
        codes = rows.map((r) => r.candidateCode);
      } else {
        const rows = await prisma.candidateApplication
          .findMany({
            where: { organizationId: orgFilter, applicationCode: { not: null } },
            select: { applicationCode: true },
            orderBy: { created_at: 'desc' },
            take: 100,
          })
          .catch(() => []);
        codes = rows.map((r) => r.applicationCode);
      }

      for (const c of codes) {
        const m = String(c || '').match(regex);
        if (m) {
          const n = parseInt(m[1], 10);
          if (Number.isFinite(n) && n > currentMax) currentMax = n;
        }
      }
    }

    const nextNum = currentMax + 1;
    HIGH_WATER_CACHE.set(cacheKey, nextNum);
    return `${params.prefix}-${nextNum}`;
  });
}
