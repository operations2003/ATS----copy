import { ApplicationStage, OfferStatus } from '@prisma/client';
import prisma from '../config/prisma';
import { buildOrgFilter, isUuid } from '../utils/orgUtils';
import { validateJobPayload } from '../utils/dbValidation';
import { recordActivityLog } from './activityHistoryService';
import { ACTIVE_RECORD_FILTER } from './rbacService';

export const ALLOWED_JOB_STATUSES = ['draft', 'active', 'published', 'paused', 'closed', 'archived'] as const;
export type CanonicalJobStatus = (typeof ALLOWED_JOB_STATUSES)[number];

export function normalizeSkillArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.map((s) => String(s || '').trim()).filter(Boolean)));
  }
  if (typeof raw === 'string') {
    return Array.from(
      new Set(
        raw
          .split(/[,;\n]/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );
  }
  return [];
}

export async function generateNextJobCode(organizationId: string): Promise<string> {
  const rows = await prisma.job
    .findMany({
      where: {
        organizationId: buildOrgFilter(organizationId),
        jobCode: { not: null },
      },
      select: { jobCode: true },
    })
    .catch(() => []);

  let maxNum = 1000;
  for (const r of rows) {
    const m = String(r.jobCode || '').match(/^JOB-(\d+)$/i);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return `JOB-${maxNum + 1}`;
}

export async function resolveOrUpsertClient(params: {
  organizationId: string;
  clientName: string;
  clientId?: string | null;
}): Promise<{ id: string; name: string; portalId: string | null }> {
  const cleanName = String(params.clientName || '').trim() || 'Enterprise Client';
  const normName = cleanName.toLowerCase().replace(/\s+/g, ' ').trim();
  const orgId = params.organizationId || 'org-tasknera';

  if (params.clientId && isUuid(params.clientId)) {
    const byId = await prisma.client
      .findUnique({ where: { id: params.clientId } })
      .catch(() => null);
    if (byId) {
      return { id: byId.id, name: byId.name, portalId: byId.portalId || null };
    }
  }

  // Try matching across org variants first
  const existing = await prisma.client
    .findFirst({
      where: {
        organizationId: buildOrgFilter(orgId),
        normalizedName: normName,
      },
    })
    .catch(() => null);

  if (existing) {
    return { id: existing.id, name: existing.name, portalId: existing.portalId || null };
  }

  // Check CLIENT_PORTAL audit log for optional portalId/contact info
  const portalLogs = await prisma.auditLog
    .findMany({
      where: {
        organizationId: buildOrgFilter(orgId),
        targetType: 'CLIENT_PORTAL',
      },
      select: { targetId: true, details: true },
    })
    .catch(() => []);

  const matchedPortal = portalLogs.find((pl: any) => {
    const pName = String(pl?.details?.clientName || pl?.details?.companyName || '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
    return pName === normName;
  });
  const portalDetails = (matchedPortal?.details || {}) as any;

  const created = await prisma.client.upsert({
    where: {
      organizationId_normalizedName: {
        organizationId: orgId,
        normalizedName: normName,
      },
    },
    update: {
      name: cleanName,
      ...(matchedPortal?.targetId ? { portalId: matchedPortal.targetId } : {}),
    },
    create: {
      organizationId: orgId,
      name: cleanName,
      normalizedName: normName,
      contactName: portalDetails.contactName || null,
      email: portalDetails.clientEmail || null,
      phone: portalDetails.clientPhone || null,
      portalId: matchedPortal?.targetId || null,
      status: 'active',
    },
  });

  return { id: created.id, name: created.name, portalId: created.portalId || null };
}

export async function listOrganizationClients(organizationId: string, isSuperAdmin: boolean) {
  const orgWhere = isSuperAdmin ? {} : { organizationId: buildOrgFilter(organizationId) };
  const [clients, portalLogs, jobs] = await Promise.all([
    prisma.client.findMany({
      where: orgWhere,
      orderBy: { name: 'asc' },
      include: { _count: { select: { jobs: true } } },
    }).catch(() => []),
    prisma.auditLog
      .findMany({
        where: { ...orgWhere, targetType: 'CLIENT_PORTAL' },
        select: { targetId: true, details: true, organizationId: true },
      })
      .catch(() => []),
    prisma.job
      .findMany({
        where: orgWhere,
        select: { client: true, clientId: true },
      })
      .catch(() => []),
  ]);

  const byNormName = new Map<string, any>();

  for (const c of clients) {
    const key = c.normalizedName;
    byNormName.set(key, {
      id: c.id,
      name: c.name,
      contactName: c.contactName,
      email: c.email,
      phone: c.phone,
      portalId: c.portalId || null,
      jobsCount: c._count?.jobs || 0,
      status: c.status,
    });
  }

  for (const pl of portalLogs) {
    const det = (pl.details || {}) as any;
    const rawName = String(det.clientName || det.companyName || '').trim();
    if (!rawName) continue;
    const key = rawName.toLowerCase().replace(/\s+/g, ' ').trim();
    if (!byNormName.has(key)) {
      byNormName.set(key, {
        id: pl.targetId || key,
        name: rawName,
        contactName: det.contactName || null,
        email: det.clientEmail || null,
        phone: det.clientPhone || null,
        portalId: pl.targetId || null,
        jobsCount: Array.isArray(det.jds) ? det.jds.length : 0,
        status: 'active',
      });
    } else if (!byNormName.get(key).portalId && pl.targetId) {
      byNormName.get(key).portalId = pl.targetId;
    }
  }

  for (const j of jobs) {
    const rawName = String(j.client || '').trim();
    if (!rawName) continue;
    const key = rawName.toLowerCase().replace(/\s+/g, ' ').trim();
    if (!byNormName.has(key)) {
      byNormName.set(key, {
        id: j.clientId || key,
        name: rawName,
        contactName: null,
        email: null,
        phone: null,
        portalId: null,
        jobsCount: 1,
        status: 'active',
      });
    }
  }

  return Array.from(byNormName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export async function syncSkillRequirementsOnJob(params: {
  jobId: string;
  mandatorySkills: string[];
  preferredSkills: string[];
}): Promise<void> {
  if (!isUuid(params.jobId)) return;
  const existingReqs = await prisma.requirement
    .findMany({ where: { job_id: params.jobId } })
    .catch(() => []);

  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const byNorm = new Map(existingReqs.map((r) => [norm(r.requirement), r]));

  for (const skill of params.mandatorySkills) {
    const key = norm(skill);
    if (!key) continue;
    const hit = byNorm.get(key);
    if (hit) {
      if (!hit.is_mandatory) {
        await prisma.requirement.update({
          where: { id: hit.id },
          data: { is_mandatory: true, weight: Math.max(2.0, hit.weight || 2.0) },
        }).catch(() => null);
      }
    } else {
      await prisma.requirement.create({
        data: {
          job_id: params.jobId,
          requirement: skill,
          category: 'Skills',
          is_mandatory: true,
          weight: 2.0,
          evidence_required: true,
          recruiter_confirmed: true,
          source_evidence: 'Configured Mandatory Skill',
        },
      }).catch(() => null);
    }
  }

  for (const skill of params.preferredSkills) {
    const key = norm(skill);
    if (!key) continue;
    if (params.mandatorySkills.some((m) => norm(m) === key)) continue;
    const hit = byNorm.get(key);
    if (hit) {
      if (hit.is_mandatory) {
        await prisma.requirement.update({
          where: { id: hit.id },
          data: { is_mandatory: false, weight: 1.0 },
        }).catch(() => null);
      }
    } else {
      await prisma.requirement.create({
        data: {
          job_id: params.jobId,
          requirement: skill,
          category: 'Skills',
          is_mandatory: false,
          weight: 1.0,
          evidence_required: false,
          recruiter_confirmed: true,
          source_evidence: 'Configured Preferred Skill',
        },
      }).catch(() => null);
    }
  }
}

export async function syncJobRecruiters(params: {
  organizationId: string;
  jobId: string;
  recruiters: Array<{ userId: string; assignmentRole?: string }>;
  assignedById?: string | null;
  replaceExisting?: boolean;
}): Promise<any[]> {
  const { organizationId, jobId, recruiters, assignedById, replaceExisting = true } = params;
  if (!isUuid(jobId)) return [];

  const validRecruiters = recruiters.filter((r) => isUuid(r.userId));
  const selectedIds = new Set(validRecruiters.map((r) => r.userId));

  if (replaceExisting) {
    const existing = await prisma.jobRecruiter
      .findMany({ where: { jobId } })
      .catch(() => []);
    for (const row of existing) {
      if (!selectedIds.has(row.userId) && row.isActive) {
        await prisma.jobRecruiter
          .update({ where: { id: row.id }, data: { isActive: false } })
          .catch(() => null);
      }
    }
  }

  for (const r of validRecruiters) {
    await prisma.jobRecruiter
      .upsert({
        where: { jobId_userId: { jobId, userId: r.userId } },
        update: {
          isActive: true,
          assignmentRole: String(r.assignmentRole || 'RECRUITER').trim() || 'RECRUITER',
          ...(assignedById && isUuid(assignedById) ? { assignedById } : {}),
        },
        create: {
          organizationId,
          jobId,
          userId: r.userId,
          assignmentRole: String(r.assignmentRole || 'RECRUITER').trim() || 'RECRUITER',
          isActive: true,
          ...(assignedById && isUuid(assignedById) ? { assignedById } : {}),
        },
      })
      .catch(() => null);
  }

  return prisma.jobRecruiter.findMany({
    where: { jobId, isActive: true },
    include: {
      user: { select: { id: true, name: true, email: true, role: true, customRole: true } },
    },
    orderBy: { assignedAt: 'asc' },
  });
}

/**
 * Computes live recruitment & closure metrics for a Job Details page.
 */
export async function buildJobDetailsOverview(
  jobId: string,
  organizationId: string,
  options?: { canViewSensitivePii?: boolean }
) {
  const canViewPii = options?.canViewSensitivePii !== false;
  const [applications, submissions, offers, activityLogs] = await Promise.all([
    prisma.candidateApplication
      .findMany({
        where: { job_id: jobId, AND: [ACTIVE_RECORD_FILTER], status: { not: 'archived_orphan' } },
        include: {
          candidate: {
            select: {
              id: true,
              candidateCode: true,
              name: true,
              email: true,
              phone: true,
              location: true,
              total_experience: true,
              current_title: true,
              current_company: true,
            },
          },
          assignedRecruiter: {
            select: { id: true, name: true, email: true },
          },
        },
        orderBy: { updated_at: 'desc' },
      })
      .catch(() => []),
    prisma.submission
      .findMany({
        where: { jobId },
        select: { id: true, candidateId: true, status: true, submittedAt: true },
      })
      .catch(() => []),
    prisma.offerPlacement
      .findMany({
        where: { jobId },
        select: { id: true, candidateId: true, offerStatus: true, placementStatus: true, actualJoiningDate: true },
      })
      .catch(() => []),
    prisma.activityLog
      .findMany({
        where: {
          organizationId: buildOrgFilter(organizationId),
          entityType: 'Job',
          entityId: jobId,
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      })
      .catch(() => []),
  ]);

  const submittedStageSet = new Set<string>([
    ApplicationStage.SHORTLISTED,
    ApplicationStage.ROUND_1,
    ApplicationStage.ROUND_2,
    ApplicationStage.ROUND_3,
    ApplicationStage.SELECTED,
    ApplicationStage.OFFERED,
    ApplicationStage.JOINED,
  ]);
  const selectedStageSet = new Set<string>([
    ApplicationStage.SELECTED,
    ApplicationStage.OFFERED,
    ApplicationStage.JOINED,
  ]);

  const submittedCandidateIds = new Set<string>();
  const selectedCandidateIds = new Set<string>();
  const joinedCandidateIds = new Set<string>();

  for (const s of submissions) submittedCandidateIds.add(s.candidateId);
  for (const app of applications) {
    const st = String(app.currentStage || app.stage || '').toUpperCase();
    if (submittedStageSet.has(st)) submittedCandidateIds.add(app.candidate_id);
    if (selectedStageSet.has(st)) selectedCandidateIds.add(app.candidate_id);
    if (st === ApplicationStage.JOINED) joinedCandidateIds.add(app.candidate_id);
  }
  for (const offer of offers) {
    if (offer.offerStatus === OfferStatus.ACCEPTED || offer.offerStatus === OfferStatus.JOINED) {
      selectedCandidateIds.add(offer.candidateId);
    }
    if (offer.offerStatus === OfferStatus.JOINED || offer.placementStatus === 'ACTIVE' || offer.placementStatus === 'COMPLETED') {
      joinedCandidateIds.add(offer.candidateId);
    }
  }

  return {
    metrics: {
      applicationsCount: applications.length,
      submittedCount: submittedCandidateIds.size,
      selectedCount: selectedCandidateIds.size,
      joinedCount: joinedCandidateIds.size,
    },
    applications: applications.map((a: any) => ({
      id: a.id,
      applicationCode: a.applicationCode || null,
      candidateId: a.candidate_id,
      candidateCode: a.candidate?.candidateCode || null,
      candidateName: a.candidate?.name || 'Candidate',
      candidateEmail: canViewPii
        ? a.candidate?.email || null
        : a.candidate?.email
        ? `${String(a.candidate.email).slice(0, 1)}***@${String(a.candidate.email).split('@')[1] || '***'}`
        : null,
      candidatePhone: canViewPii
        ? a.candidate?.phone || null
        : a.candidate?.phone
        ? `****${String(a.candidate.phone).slice(-4)}`
        : null,
      location: a.candidate?.location || null,
      experience: a.candidate?.total_experience || null,
      currentTitle: a.candidate?.current_title || null,
      currentStage: a.currentStage || a.stage,
      stage: a.stage,
      outcome: a.outcome || 'IN_PROGRESS',
      source: a.source || null,
      stageEnteredAt: a.stageEnteredAt || a.updated_at,
      status: a.status,
      matchScore: a.match_score ?? null,
      decision: a.decision,
      assignedRecruiterName: a.assignedRecruiter?.name || null,
      createdAt: a.created_at,
      updatedAt: a.updated_at,
    })),
    activityHistory: activityLogs,
  };
}

export async function recordJobActivity(params: {
  organizationId: string;
  jobId: string;
  actorId?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  action: string;
  summary: string;
  previousValue?: unknown;
  newValue?: unknown;
  changes?: Record<string, unknown>;
}) {
  await recordActivityLog({
    organizationId: params.organizationId,
    actorId: params.actorId || null,
    actorEmail: params.actorEmail || null,
    actorRole: params.actorRole || null,
    action: params.action,
    entityType: 'Job',
    entityId: params.jobId,
    summary: params.summary,
    previousValue: params.previousValue,
    newValue: params.newValue,
    changes: params.changes,
  });
}

export function safeValidateJobUpdateFields(body: Record<string, any>) {
  const result: Record<string, any> = {};
  if (body.client !== undefined && body.position !== undefined) {
    const checked = validateJobPayload(body);
    result.client = checked.client;
    result.position = checked.position;
    result.openingsCount = checked.openingsCount;
    result.minExperience = checked.minExperience;
    result.maxExperience = checked.maxExperience;
    result.priority = checked.priority;
  } else {
    if (body.client !== undefined) result.client = String(body.client || '').trim();
    if (body.position !== undefined) result.position = String(body.position || '').trim();
    if (body.openingsCount !== undefined) {
      const n = Math.max(1, Math.round(Number(body.openingsCount)));
      if (!Number.isFinite(n)) throw new Error('Vacancy count must be a positive integer.');
      result.openingsCount = n;
    }
    if (body.minExperience !== undefined) {
      result.minExperience = body.minExperience === null || body.minExperience === '' ? null : Number(body.minExperience);
    }
    if (body.maxExperience !== undefined) {
      result.maxExperience = body.maxExperience === null || body.maxExperience === '' ? null : Number(body.maxExperience);
    }
    if (
      result.minExperience !== undefined &&
      result.minExperience !== null &&
      result.maxExperience !== undefined &&
      result.maxExperience !== null &&
      result.minExperience > result.maxExperience
    ) {
      throw new Error('Minimum experience cannot exceed maximum experience.');
    }
    if (body.priority !== undefined) {
      const p = String(body.priority || 'MEDIUM').trim().toUpperCase();
      result.priority = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(p) ? p : 'MEDIUM';
    }
  }
  return result;
}
