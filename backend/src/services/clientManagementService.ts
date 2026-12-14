import { ApplicationStage, Prisma } from '@prisma/client';
import prisma from '../config/prisma';
import { buildOrgFilter, isSameOrg, isUuid } from '../utils/orgUtils';
import { recordActivityLog, recordApplicationEvent } from './activityHistoryService';
import { normalizeToApplicationStage } from './applicationService';
import { transitionApplicationStage } from './pipelineService';
import { triggerTaskForStageTransition } from './taskService';
import { ACTIVE_RECORD_FILTER } from './rbacService';
import { withIdentityLock } from './candidateLifecycleService';

export interface ClientContactPerson {
  id: string;
  name: string;
  designation?: string | null;
  email?: string | null;
  phone?: string | null;
  isPrimary?: boolean;
}

export async function generateNextClientCode(organizationId: string): Promise<string> {
  const rows = await prisma.client
    .findMany({
      where: {
        organizationId: buildOrgFilter(organizationId),
        clientCode: { not: null },
      },
      select: { clientCode: true },
    })
    .catch(() => []);

  let maxNum = 1000;
  for (const r of rows) {
    const m = String(r.clientCode || '').match(/^CL-(\d+)$/i);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return `CL-${maxNum + 1}`;
}

export function normalizeClientContacts(
  rawContacts: unknown,
  fallback?: { contactName?: string | null; designation?: string | null; email?: string | null; phone?: string | null }
): ClientContactPerson[] {
  const list: ClientContactPerson[] = [];
  if (Array.isArray(rawContacts)) {
    rawContacts.forEach((c: any, idx: number) => {
      const name = String(c?.name || '').trim();
      const email = String(c?.email || '').trim();
      const phone = String(c?.phone || '').trim();
      if (!name && !email && !phone) return;
      list.push({
        id: String(c?.id || `contact-${idx + 1}`),
        name: name || email || 'Client Contact',
        designation: c?.designation ? String(c.designation).trim() : null,
        email: email || null,
        phone: phone || null,
        isPrimary: Boolean(c?.isPrimary ?? idx === 0),
      });
    });
  }

  if (list.length === 0 && (fallback?.contactName || fallback?.email || fallback?.phone)) {
    list.push({
      id: 'contact-1',
      name: String(fallback.contactName || fallback.email || 'Primary Contact').trim(),
      designation: fallback.designation ? String(fallback.designation).trim() : null,
      email: fallback.email ? String(fallback.email).trim() : null,
      phone: fallback.phone ? String(fallback.phone).trim() : null,
      isPrimary: true,
    });
  }

  return list;
}

/**
 * Ensures any client existing in Job.client or CLIENT_PORTAL_V3 AuditLogs also has a persisted
 * Client record with clientCode so /api/clients and /clients/[id] always stay unified.
 */
export async function syncMissingClientsForOrg(organizationId: string): Promise<void> {
  try {
    const [existingClients, jobs, portalLogs] = await Promise.all([
      prisma.client.findMany({
        where: { organizationId: buildOrgFilter(organizationId) },
        select: { id: true, name: true, normalizedName: true, portalId: true, clientCode: true },
      }),
      prisma.job.findMany({
        where: { organizationId: buildOrgFilter(organizationId) },
        select: { id: true, client: true, clientId: true },
      }),
      prisma.auditLog.findMany({
        where: {
          organizationId: buildOrgFilter(organizationId),
          targetType: 'CLIENT_PORTAL_V3',
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const byNorm = new Map(existingClients.map((c) => [c.normalizedName, c]));
    let nextNum = existingClients.reduce((acc, c) => {
      const m = String(c.clientCode || '').match(/^CL-(\d+)$/i);
      return m ? Math.max(acc, parseInt(m[1], 10)) : acc;
    }, 1000);

    // 1. Hydrate from ClientPortalV3 logs
    for (const log of portalLogs) {
      const d = (log.details || {}) as any;
      const clientName = String(d.clientName || '').trim();
      if (!clientName) continue;
      const norm = clientName.toLowerCase().replace(/\s+/g, ' ').trim();
      const portalId = String(d.id || log.targetId || '').trim() || null;

      if (!byNorm.has(norm)) {
        nextNum += 1;
        const created = await prisma.client
          .create({
            data: {
              organizationId,
              clientCode: `CL-${nextNum}`,
              name: clientName,
              normalizedName: norm,
              contactName: d.contactName ? String(d.contactName).trim() : null,
              email: d.clientEmail ? String(d.clientEmail).trim() : null,
              phone: d.clientPhone ? String(d.clientPhone).trim() : null,
              portalId,
              status: 'active',
            },
          })
          .catch(() => null);
        if (created) byNorm.set(norm, created);
      } else {
        const cur = byNorm.get(norm)!;
        if (!cur.portalId && portalId) {
          await prisma.client
            .update({
              where: { id: cur.id },
              data: { portalId },
            })
            .catch(() => null);
          cur.portalId = portalId;
        }
      }
    }

    // 2. Hydrate from Jobs & link missing Job.clientId
    for (const job of jobs) {
      const clientName = String(job.client || '').trim();
      if (!clientName) continue;
      const norm = clientName.toLowerCase().replace(/\s+/g, ' ').trim();
      let clientRec = byNorm.get(norm);
      if (!clientRec) {
        nextNum += 1;
        const created = await prisma.client
          .create({
            data: {
              organizationId,
              clientCode: `CL-${nextNum}`,
              name: clientName,
              normalizedName: norm,
              status: 'active',
            },
          })
          .catch(() => null);
        if (created) {
          clientRec = created;
          byNorm.set(norm, created);
        }
      }
      if (clientRec && job.clientId !== clientRec.id) {
        await prisma.job
          .update({
            where: { id: job.id },
            data: { clientId: clientRec.id },
          })
          .catch(() => null);
      }
    }

    // Backfill missing clientCode on any existing Client
    for (const c of existingClients) {
      if (!c.clientCode) {
        nextNum += 1;
        await prisma.client
          .update({
            where: { id: c.id },
            data: { clientCode: `CL-${nextNum}` },
          })
          .catch(() => null);
      }
    }
  } catch (err) {
    console.warn('[ClientSync] syncMissingClientsForOrg notice:', err);
  }
}

export async function resolveAuthorizedClient(
  idOrCodeOrPortalId: string,
  callerOrg: string,
  isSuperAdmin: boolean
): Promise<{ client: any | null; forbidden: boolean }> {
  const key = String(idOrCodeOrPortalId || '').trim();
  if (!key) return { client: null, forbidden: false };

  let found: any = null;
  if (isUuid(key)) {
    found = await prisma.client.findUnique({ where: { id: key } }).catch(() => null);
  }
  if (!found) {
    found = await prisma.client
      .findFirst({
        where: {
          ...(isSuperAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) }),
          OR: [
            { portalId: key },
            { clientCode: key.toUpperCase() },
            { normalizedName: key.toLowerCase().replace(/\s+/g, ' ').trim() },
          ],
        },
      })
      .catch(() => null);
  }

  if (!found || found.deletedAt) return { client: null, forbidden: false };
  if (!isSuperAdmin && !isSameOrg(found.organizationId, callerOrg)) {
    return { client: null, forbidden: true };
  }
  return { client: found, forbidden: false };
}

export async function buildClientDetailsPayload(
  client: any,
  callerOrg: string,
  isSuperAdmin: boolean,
  options?: { canViewSensitivePii?: boolean; canViewCommercials?: boolean }
) {
  const canViewPii = options?.canViewSensitivePii !== false;
  const canViewCommercials = options?.canViewCommercials !== false;
  const orgFilter = isSuperAdmin ? undefined : buildOrgFilter(client.organizationId || callerOrg);

  // Fetch all Jobs linked by clientId or matching client name in org
  const jobs = await prisma.job.findMany({
    where: {
      ...(orgFilter ? { organizationId: orgFilter } : {}),
      AND: [
        ACTIVE_RECORD_FILTER,
        {
          OR: [
            { clientId: client.id },
            { client: { equals: client.name, mode: 'insensitive' } },
          ],
        },
      ],
    },
    include: {
      owner: { select: { id: true, name: true, email: true } },
      recruiters: {
        include: { user: { select: { id: true, name: true, email: true, role: true } } },
      },
      _count: { select: { applications: true, submissions: true, clientFeedbacks: true } },
    },
    orderBy: { created_at: 'desc' },
  });

  const jobIds = jobs.map((j) => j.id);
  const jobMap = new Map(jobs.map((j) => [j.id, j]));

  const [applications, submissions, feedbacks, directJobCandidates, pipelineStateLogs] = await Promise.all([
    jobIds.length > 0
      ? prisma.candidateApplication.findMany({
          where: {
            job_id: { in: jobIds },
            AND: [ACTIVE_RECORD_FILTER],
            status: { not: 'archived_orphan' },
          },
          include: {
            candidate: {
              select: {
                id: true,
                candidateCode: true,
                name: true,
                email: true,
                phone: true,
                location: true,
                current_title: true,
                total_experience: true,
                created_at: true,
                user: { select: { id: true, name: true, email: true } },
              },
            },
            job: { select: { id: true, jobCode: true, position: true, client: true } },
            assignedRecruiter: { select: { id: true, name: true, email: true } },
            evaluations: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, score: true, atsScore: true, decision: true, createdAt: true } },
            submissions: { orderBy: { submittedAt: 'desc' }, take: 1 },
            clientFeedbacks: { orderBy: { createdAt: 'desc' } },
            events: { orderBy: { createdAt: 'asc' }, take: 10 },
            hiringActivities: { orderBy: { createdAt: 'asc' }, take: 5 },
          },
          orderBy: { updated_at: 'desc' },
        })
      : Promise.resolve([]),
    prisma.submission.findMany({
      where: {
        OR: [
          { clientId: client.id },
          ...(jobIds.length > 0 ? [{ jobId: { in: jobIds } }] : []),
          { clientName: { equals: client.name, mode: 'insensitive' } },
        ],
      },
      include: {
        candidate: { select: { id: true, candidateCode: true, name: true, email: true, phone: true } },
        job: { select: { id: true, jobCode: true, position: true, client: true } },
        application: { select: { id: true, applicationCode: true, currentStage: true, stage: true, outcome: true } },
        submittedBy: { select: { id: true, name: true, email: true } },
        feedbacks: { orderBy: { createdAt: 'desc' } },
      },
      orderBy: { submittedAt: 'desc' },
    }),
    prisma.clientFeedback.findMany({
      where: {
        OR: [
          { clientId: client.id },
          ...(jobIds.length > 0 ? [{ jobId: { in: jobIds } }] : []),
        ],
      },
      include: {
        candidate: { select: { id: true, candidateCode: true, name: true, email: true } },
        job: { select: { id: true, jobCode: true, position: true, client: true } },
        application: { select: { id: true, applicationCode: true, currentStage: true } },
        submission: { select: { id: true, status: true, submittedAt: true } },
        reviewedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    }),
    jobIds.length > 0
      ? prisma.candidate.findMany({
          where: {
            job_id: { in: jobIds },
            AND: [ACTIVE_RECORD_FILTER],
          },
          select: {
            id: true,
            candidateCode: true,
            name: true,
            job_id: true,
            created_at: true,
            user: { select: { name: true, email: true } },
            evaluations: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { decision: true, atsScore: true, score: true, createdAt: true },
            },
            hiringActivities: {
              orderBy: { createdAt: 'asc' },
              take: 5,
              select: { status: true, createdAt: true, updatedBy: true },
            },
          },
          orderBy: { created_at: 'desc' },
        })
      : Promise.resolve([]),
    prisma.auditLog
      .findMany({
        where: {
          targetType: 'PIPELINE_CANDIDATE_STATE',
          ...(orgFilter ? { organizationId: orgFilter } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      })
      .catch(() => []),
  ]);

  // Deduplicate submissions across Submission rows + CandidateApplications in SUBMITTED_TO_CLIENT or later
  const submittedStages = new Set<string>([
    'SUBMITTED_TO_CLIENT',
    'CLIENT_REVIEW',
    'INTERVIEW_IN_PROGRESS',
    'ROUND_1',
    'ROUND_2',
    'ROUND_3',
    'SELECTED',
    'OFFERED',
    'JOINED',
  ]);

  const submissionMap = new Map<string, any>();
  for (const sub of submissions) {
    const key = sub.applicationId || `${sub.candidateId}:${sub.jobId || ''}`;
    const latestFb = sub.feedbacks?.[0] || null;
    submissionMap.set(key, {
      id: sub.id,
      submissionId: sub.id,
      applicationId: sub.applicationId || sub.application?.id || null,
      applicationCode: sub.application?.applicationCode || null,
      candidateId: sub.candidateId,
      candidateCode: sub.candidate?.candidateCode || null,
      candidateName: sub.candidateName || sub.candidate?.name || 'Candidate',
      candidateEmail: canViewPii ? (sub.email || sub.candidate?.email || '') : (sub.email || sub.candidate?.email ? '***' : ''),
      candidatePhone: canViewPii ? (sub.contactNumber || sub.candidate?.phone || '') : (sub.contactNumber || sub.candidate?.phone ? '****' : ''),
      jobId: sub.jobId || sub.job?.id || null,
      jobCode: sub.job?.jobCode || null,
      jobTitle: sub.jobTitle || sub.job?.position || 'Position',
      applicationStage: sub.application?.currentStage || sub.application?.stage || 'SUBMITTED_TO_CLIENT',
      submissionStatus: sub.status || 'SUBMITTED',
      atsScore: sub.atsScore !== null && sub.atsScore !== undefined ? Math.round(sub.atsScore) : null,
      submittedAt: sub.submittedAt.toISOString(),
      submittedBy: sub.submittedBy?.name || sub.submittedBy?.email || 'Recruiter',
      recruiterNotes: sub.recruiterNotes || null,
      feedbacksCount: (sub.feedbacks || []).length,
      latestFeedback: latestFb
        ? {
            id: latestFb.id,
            decision: latestFb.decision,
            comments: latestFb.comments,
            roundName: latestFb.roundName,
            rating: latestFb.rating,
            reviewerName: latestFb.reviewerName,
            createdAt: latestFb.createdAt.toISOString(),
          }
        : null,
      feedbackPending:
        !latestFb && !['SELECTED', 'REJECTED', 'DECLINED'].includes(String(sub.status || '').toUpperCase()),
    });
  }

  for (const app of applications) {
    const st = normalizeToApplicationStage(app.currentStage || app.stage);
    const hasSubRow = (app.submissions || []).length > 0;
    const isSubmittedApp = hasSubRow || submittedStages.has(st) || Boolean(app.submittedAt);
    if (!isSubmittedApp) continue;
    const key = app.id;
    if (submissionMap.has(key)) continue;

    const latestFb = app.clientFeedbacks?.[0] || null;
    const latestEval = app.evaluations?.[0] || null;
    const score =
      app.match_score !== null && app.match_score !== undefined
        ? Math.round(app.match_score)
        : latestEval
        ? Math.round(latestEval.atsScore ?? latestEval.score)
        : null;

    submissionMap.set(key, {
      id: app.id,
      submissionId: null,
      applicationId: app.id,
      applicationCode: app.applicationCode || null,
      candidateId: app.candidate_id,
      candidateCode: app.candidate?.candidateCode || null,
      candidateName: app.candidate?.name || 'Candidate',
      candidateEmail: app.candidate?.email || '',
      candidatePhone: app.candidate?.phone || '',
      jobId: app.job_id,
      jobCode: app.job?.jobCode || null,
      jobTitle: app.job?.position || 'Position',
      applicationStage: st,
      submissionStatus:
        st === 'SELECTED' || st === 'OFFERED' || st === 'JOINED'
          ? 'SELECTED'
          : st === 'REJECTED'
          ? 'REJECTED'
          : 'SUBMITTED',
      atsScore: score,
      submittedAt: (app.submittedAt || app.stageEnteredAt || app.updated_at).toISOString(),
      submittedBy: app.assignedRecruiter?.name || app.assignedRecruiter?.email || 'Recruiter',
      recruiterNotes: null,
      feedbacksCount: (app.clientFeedbacks || []).length,
      latestFeedback: latestFb
        ? {
            id: latestFb.id,
            decision: latestFb.decision,
            comments: latestFb.comments,
            roundName: latestFb.roundName,
            rating: latestFb.rating,
            reviewerName: latestFb.reviewerName,
            createdAt: latestFb.createdAt.toISOString(),
          }
        : null,
      feedbackPending: !latestFb && st !== 'SELECTED' && st !== 'OFFERED' && st !== 'JOINED' && st !== 'REJECTED',
    });
  }

  const submittedCandidates = Array.from(submissionMap.values()).sort(
    (a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime()
  );

  // KPIs
  const activeJobsCount = jobs.filter((j) =>
    ['active', 'published'].includes(String(j.status || 'active').toLowerCase())
  ).length;

  const selectedCandidates = applications.filter((a) => {
    const st = normalizeToApplicationStage(a.currentStage || a.stage);
    return st === ApplicationStage.SELECTED || st === ApplicationStage.OFFERED || st === ApplicationStage.JOINED;
  }).length;

  const joinedCandidates = applications.filter(
    (a) => normalizeToApplicationStage(a.currentStage || a.stage) === ApplicationStage.JOINED
  ).length;

  const rejectedCandidates = applications.filter((a) => {
    const st = normalizeToApplicationStage(a.currentStage || a.stage);
    return st === ApplicationStage.REJECTED || st === ApplicationStage.DROPPED;
  }).length;

  const pendingFeedback = submittedCandidates.filter((s) => s.feedbackPending).length;
  const feedbackResponded = submittedCandidates.filter((s) => !s.feedbackPending).length;
  const totalSubmissions = submittedCandidates.length;

  const scoredApps = applications
    .map((a) => a.match_score ?? a.evaluations?.[0]?.atsScore ?? a.evaluations?.[0]?.score)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const avgMatchScore =
    scoredApps.length > 0 ? Math.round(scoredApps.reduce((acc, v) => acc + v, 0) / scoredApps.length) : 0;

  // Per-job recruitment performance
  const perJobStats = jobs.map((j) => {
    const jApps = applications.filter((a) => a.job_id === j.id);
    const jSubs = submittedCandidates.filter((s) => s.jobId === j.id);
    const jSelected = jApps.filter((a) => {
      const st = normalizeToApplicationStage(a.currentStage || a.stage);
      return st === ApplicationStage.SELECTED || st === ApplicationStage.OFFERED || st === ApplicationStage.JOINED;
    }).length;
    const jJoined = jApps.filter(
      (a) => normalizeToApplicationStage(a.currentStage || a.stage) === ApplicationStage.JOINED
    ).length;
    const jPendingFb = jSubs.filter((s) => s.feedbackPending).length;
    return {
      id: j.id,
      jobCode: j.jobCode,
      position: j.position,
      status: j.status,
      openingsCount: j.openingsCount || 1,
      applicationsCount: jApps.length,
      submissionsCount: jSubs.length,
      selectedCount: jSelected,
      joinedCount: jJoined,
      pendingFeedbackCount: jPendingFb,
      fillRatePct: Math.min(100, Math.round((jJoined / Math.max(1, j.openingsCount || 1)) * 100)),
    };
  });

  // Feedback turnaround days
  const turnaroundDays: number[] = [];
  for (const fb of feedbacks) {
    if (fb.submission?.submittedAt) {
      const diff = (fb.createdAt.getTime() - new Date(fb.submission.submittedAt).getTime()) / 86_400_000;
      if (diff >= 0 && Number.isFinite(diff)) turnaroundDays.push(diff);
    }
  }
  const avgFeedbackTurnaroundDays =
    turnaroundDays.length > 0
      ? parseFloat((turnaroundDays.reduce((a, b) => a + b, 0) / turnaroundDays.length).toFixed(1))
      : null;

  const contacts = normalizeClientContacts(client.contacts, {
    contactName: client.contactName,
    designation: client.contactDesignation,
    email: client.email,
    phone: client.phone,
  });

  return {
    overview: {
      id: client.id,
      clientCode: client.clientCode,
      portalId: client.portalId,
      name: client.name,
      industry: client.industry || null,
      website: client.website || null,
      location: client.location || null,
      address: client.address || null,
      companySize: client.companySize || null,
      gstNumber: client.gstNumber || null,
      contactName: client.contactName || contacts[0]?.name || null,
      contactDesignation: client.contactDesignation || contacts[0]?.designation || null,
      email: client.email || contacts[0]?.email || null,
      phone: client.phone || contacts[0]?.phone || null,
      contacts,
      agreementStatus: client.agreementStatus || 'ACTIVE',
      agreementStartDate: client.agreementStartDate ? client.agreementStartDate.toISOString() : null,
      agreementEndDate: client.agreementEndDate ? client.agreementEndDate.toISOString() : null,
      paymentTerms: client.paymentTerms || 'Net 30',
      commercialTerms: client.commercialTerms || null,
      replacementPeriodDays: client.replacementPeriodDays ?? 90,
      replacementTerms: client.replacementTerms || null,
      notes: client.notes || null,
      status: client.status || 'active',
      createdAt: client.createdAt.toISOString(),
      updatedAt: client.updatedAt.toISOString(),
    },
    kpis: {
      activeJobs: activeJobsCount,
      totalJobs: jobs.length,
      totalApplications: applications.length,
      totalSubmissions,
      selectedCandidates,
      joinedCandidates,
      rejectedCandidates,
      pendingFeedback,
      feedbackResponded,
      responseRatePct: totalSubmissions > 0 ? Math.round((feedbackResponded / totalSubmissions) * 100) : 0,
      selectionRatePct: totalSubmissions > 0 ? Math.round((selectedCandidates / totalSubmissions) * 100) : 0,
      joinRatePct: selectedCandidates > 0 ? Math.round((joinedCandidates / selectedCandidates) * 100) : 0,
      avgMatchScore,
      avgFeedbackTurnaroundDays,
    },
    activeJobs: jobs.map((j) => {
      const perf = perJobStats.find((p) => p.id === j.id);
      return {
        id: j.id,
        jobCode: j.jobCode,
        position: j.position,
        location: j.location,
        workMode: j.work_mode,
        salary: j.salary,
        jdFileUrl: j.jd_file_url || null,
        status: j.status,
        openingsCount: j.openingsCount || 1,
        recruiters: (j.recruiters || []).map((r) => r.user),
        applicationsCount: perf?.applicationsCount ?? 0,
        submissionsCount: perf?.submissionsCount ?? 0,
        selectedCount: perf?.selectedCount ?? 0,
        joinedCount: perf?.joinedCount ?? 0,
        pendingFeedbackCount: perf?.pendingFeedbackCount ?? 0,
        createdAt: j.created_at.toISOString(),
      };
    }),
    submittedCandidates,
    feedbackHistory: (() => {
      const explicitFeedbacks = feedbacks.map((fb) => ({
        id: fb.id,
        clientId: fb.clientId,
        applicationId: fb.applicationId,
        applicationCode: fb.application?.applicationCode || null,
        submissionId: fb.submissionId,
        candidateId: fb.candidateId,
        candidateName: fb.candidate?.name || 'Candidate',
        candidateCode: fb.candidate?.candidateCode || null,
        jobId: fb.jobId,
        jobTitle: fb.job?.position || 'Position',
        jobCode: fb.job?.jobCode || null,
        feedbackType: fb.feedbackType,
        roundName: fb.roundName,
        decision: fb.decision,
        rating: fb.rating,
        comments: fb.comments,
        rejectionReason: fb.rejectionReason,
        reviewerName: fb.reviewerName || fb.reviewedBy?.name || 'Client Reviewer',
        reviewerEmail: fb.reviewerEmail || fb.reviewedBy?.email || null,
        reviewerRole: fb.reviewerRole,
        createdAt: fb.createdAt.toISOString(),
      }));

      // Include every candidate added in the Screened phase across this client's jobs with exact date & time
      const screenedEntries: any[] = [];
      const seenScreenedKeys = new Set<string>();
      const pipelineByCandId = new Map<string, any>();
      for (const log of pipelineStateLogs) {
        const d = (log.details || {}) as Record<string, any>;
        const cid = String(d.candidateId || log.targetId || '').trim();
        if (cid && !pipelineByCandId.has(cid)) {
          pipelineByCandId.set(cid, { ...d, _logCreatedAt: log.createdAt });
        }
      }

      for (const app of applications) {
        const normStage = normalizeToApplicationStage(app.currentStage || app.stage);
        const evalDecision = String((app.evaluations?.[0] as any)?.decision || app.decision || '').toUpperCase().trim();
        if (
          app.status === 'rejected' ||
          normStage === ApplicationStage.REJECTED ||
          evalDecision === 'REJECT' ||
          evalDecision === 'DO NOT SUBMIT'
        ) {
          continue;
        }
        const key = `${app.candidate_id}:${app.job_id}`;
        if (seenScreenedKeys.has(key)) continue;
        seenScreenedKeys.add(key);

        const screenedEv = (app.events || []).find((ev: any) =>
          /screen/i.test(String(ev.toStage || '')) || /screen/i.test(String(ev.title || ''))
        );
        const firstActivity = (app.hiringActivities || [])[0];
        const pipeState = pipelineByCandId.get(app.candidate_id);
        const rawScore = app.match_score ?? app.evaluations?.[0]?.atsScore ?? app.evaluations?.[0]?.score ?? null;
        const scorePct = typeof rawScore === 'number' && Number.isFinite(rawScore) ? Math.round(rawScore) : null;
        const screenedAt =
          screenedEv?.createdAt ||
          firstActivity?.createdAt ||
          app.submittedAt ||
          app.created_at ||
          pipeState?._logCreatedAt ||
          app.stageEnteredAt ||
          app.updated_at;

        screenedEntries.push({
          id: `screened-app-${app.id}`,
          clientId: client.id,
          applicationId: app.id,
          applicationCode: app.applicationCode || null,
          submissionId: null,
          candidateId: app.candidate_id,
          candidateName: app.candidate?.name || 'Candidate',
          candidateCode: app.candidate?.candidateCode || null,
          jobId: app.job_id,
          jobTitle: app.job?.position || 'Position',
          jobCode: app.job?.jobCode || null,
          feedbackType: 'SCREENED_STAGE',
          roundName: 'Screened',
          decision: 'SCREENED',
          rating: null,
          comments:
            scorePct !== null
              ? `Added in Screened phase (ATS Score: ${scorePct}%)`
              : 'Added in Screened phase',
          rejectionReason: null,
          reviewerName:
            app.assignedRecruiter?.name ||
            app.candidate?.user?.name ||
            app.assignedRecruiter?.email ||
            app.candidate?.user?.email ||
            'Recruiter',
          reviewerEmail: app.assignedRecruiter?.email || app.candidate?.user?.email || null,
          reviewerRole: 'Recruiter',
          createdAt: new Date(screenedAt).toISOString(),
        });
      }

      for (const cand of directJobCandidates) {
        if (!cand.job_id) continue;
        const evalDecision = String(cand.evaluations?.[0]?.decision || '').toUpperCase().trim();
        if (evalDecision === 'REJECT' || evalDecision === 'DO NOT SUBMIT') continue;
        const key = `${cand.id}:${cand.job_id}`;
        if (seenScreenedKeys.has(key)) continue;
        seenScreenedKeys.add(key);

        const jobRec = jobMap.get(cand.job_id);
        const firstAct = cand.hiringActivities?.[0];
        const pipeState = pipelineByCandId.get(cand.id);
        const rawScore = cand.evaluations?.[0]?.atsScore ?? cand.evaluations?.[0]?.score ?? null;
        const scorePct = typeof rawScore === 'number' && Number.isFinite(rawScore) ? Math.round(rawScore) : null;
        const screenedAt = firstAct?.createdAt || pipeState?._logCreatedAt || cand.created_at;

        screenedEntries.push({
          id: `screened-cand-${cand.id}-${cand.job_id}`,
          clientId: client.id,
          applicationId: null,
          applicationCode: null,
          submissionId: null,
          candidateId: cand.id,
          candidateName: cand.name || 'Candidate',
          candidateCode: cand.candidateCode || null,
          jobId: cand.job_id,
          jobTitle: jobRec?.position || 'Position',
          jobCode: jobRec?.jobCode || null,
          feedbackType: 'SCREENED_STAGE',
          roundName: 'Screened',
          decision: 'SCREENED',
          rating: null,
          comments:
            scorePct !== null
              ? `Added in Screened phase (ATS Score: ${scorePct}%)`
              : 'Added in Screened phase',
          rejectionReason: null,
          reviewerName: firstAct?.updatedBy || cand.user?.name || cand.user?.email || 'Recruiter',
          reviewerEmail: cand.user?.email || null,
          reviewerRole: 'Recruiter',
          createdAt: new Date(screenedAt).toISOString(),
        });
      }

      const jobIdSet = new Set(jobIds);
      const clientNameNorm = String(client.name || '').trim().toLowerCase();
      for (const log of pipelineStateLogs) {
        const d = (log.details || {}) as Record<string, any>;
        const candId = String(d.candidateId || log.targetId || '').trim();
        const reqId = String(d.requisitionId || '').trim();
        const pipeClientNorm = String(d.clientName || '').trim().toLowerCase();
        const decisionNorm = String(d.decision || '').toUpperCase().trim();
        if (!candId || decisionNorm === 'REJECT' || decisionNorm === 'DO NOT SUBMIT') continue;

        const matchesClientJob = jobIdSet.has(reqId);
        const matchesClientName = Boolean(clientNameNorm && pipeClientNorm && pipeClientNorm === clientNameNorm);
        if (!matchesClientJob && !matchesClientName) continue;

        const effectiveJobId = matchesClientJob ? reqId : jobIds[0] || '';
        const key = `${candId}:${effectiveJobId}`;
        if (seenScreenedKeys.has(key)) continue;
        seenScreenedKeys.add(key);

        const jobRec = matchesClientJob ? jobMap.get(reqId) : null;
        const scoreNum = Number(d.score);
        const scorePct = Number.isFinite(scoreNum) && scoreNum > 0 ? Math.round(scoreNum) : null;

        screenedEntries.push({
          id: `screened-pipe-${candId}-${effectiveJobId || 'client'}`,
          clientId: client.id,
          applicationId: null,
          applicationCode: null,
          submissionId: null,
          candidateId: candId,
          candidateName: String(d.name || 'Candidate'),
          candidateCode: null,
          jobId: effectiveJobId,
          jobTitle: String(jobRec?.position || d.requisitionTitle || d.role || 'Position'),
          jobCode: jobRec?.jobCode || null,
          feedbackType: 'SCREENED_STAGE',
          roundName: 'Screened',
          decision: 'SCREENED',
          rating: null,
          comments:
            scorePct !== null
              ? `Added in Screened phase (ATS Score: ${scorePct}%)`
              : 'Added in Screened phase',
          rejectionReason: null,
          reviewerName: String(d.recruiterName || log.action || 'Recruiter'),
          reviewerEmail: null,
          reviewerRole: 'Recruiter',
          createdAt: new Date(log.createdAt).toISOString(),
        });
      }

      return [...explicitFeedbacks, ...screenedEntries].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    })(),
    performance: {
      byJob: perJobStats,
      funnel: {
        totalApplications: applications.length,
        submittedToClient: totalSubmissions,
        selected: selectedCandidates,
        joined: joinedCandidates,
        rejected: rejectedCandidates,
      },
    },
  };
}

export async function createClientSubmissionAndSync(params: {
  client: any;
  organizationId: string;
  candidateId: string;
  jobId: string;
  actor: { userId: string; email?: string | null; role?: string | null };
  recruiterNotes?: string | null;
}) {
  const submissionKey = `${params.candidateId}:::${params.jobId}`;
  return withIdentityLock([`client_sub:${params.organizationId}:${submissionKey}`], async () => {
    const existingSubmission = await prisma.submission
      .findUnique({
        where: {
          organizationId_submissionKey: {
            organizationId: params.organizationId,
            submissionKey,
          },
        },
        select: { id: true, submittedAt: true },
      })
      .catch(() => null);

    if (existingSubmission) {
      const err: any = new Error('Duplicate submission blocked: this candidate has already been submitted to this job requisition.');
      err.statusCode = 409;
      err.code = 'DUPLICATE_SUBMISSION';
      throw err;
    }

    const [candidate, job, existingApp] = await Promise.all([
      prisma.candidate.findUnique({ where: { id: params.candidateId } }),
      prisma.job.findUnique({ where: { id: params.jobId } }),
      prisma.candidateApplication.findUnique({
        where: { job_id_candidate_id: { job_id: params.jobId, candidate_id: params.candidateId } },
      }),
    ]);

    if (!candidate || !job) {
      throw new Error('Valid candidate and job are required for client submission.');
    }

    let applicationId = existingApp?.id || null;
    if (!applicationId) {
      const createdApp = await prisma.candidateApplication.create({
        data: {
          organizationId: params.organizationId,
          job_id: job.id,
          candidate_id: candidate.id,
          currentStage: ApplicationStage.SUBMITTED_TO_CLIENT,
          stage: 'SUBMITTED_TO_CLIENT',
          outcome: 'SUBMITTED',
          status: 'active',
          submittedAt: new Date(),
          assignedRecruiterId: isUuid(params.actor.userId) ? params.actor.userId : null,
        },
      });
      applicationId = createdApp.id;
    } else {
      const prev = existingApp?.currentStage || existingApp?.stage || 'SCREENING';
      await prisma.candidateApplication.update({
        where: { id: applicationId },
        data: {
          currentStage: ApplicationStage.SUBMITTED_TO_CLIENT,
          stage: 'SUBMITTED_TO_CLIENT',
          outcome: 'SUBMITTED',
          stageEnteredAt: new Date(),
          submittedAt: existingApp?.submittedAt || new Date(),
        },
      });
      await recordApplicationEvent({
        organizationId: params.organizationId,
        applicationId,
        candidateId: candidate.id,
        jobId: job.id,
        eventType: 'STAGE_CHANGE',
        fromStage: String(prev),
        toStage: ApplicationStage.SUBMITTED_TO_CLIENT,
        title: `Submitted to Client (${params.client.name})`,
        description: params.recruiterNotes || undefined,
        actorId: params.actor.userId,
        actorName: params.actor.email || undefined,
        actorRole: params.actor.role || undefined,
      }).catch(() => null);
    }

    const evalRecord = await prisma.evaluation
      .findFirst({ where: { candidateId: candidate.id, jobId: job.id }, orderBy: { createdAt: 'desc' } })
      .catch(() => null);

    const submission = await prisma.submission.create({
      data: {
        organizationId: params.organizationId,
        clientId: params.client.id,
        applicationId,
        candidateId: candidate.id,
        jobId: job.id,
        submissionKey,
        submittedById: isUuid(params.actor.userId) ? params.actor.userId : null,
        clientName: params.client.name,
        jobTitle: job.position,
        status: 'SUBMITTED',
        atsScore: evalRecord?.atsScore ?? evalRecord?.score ?? existingApp?.match_score ?? null,
        candidateName: candidate.name || 'Candidate',
        contactNumber: candidate.phone || null,
        email: candidate.email || null,
        currentLocation: candidate.location || null,
        currentCtc: candidate.currentCtc || null,
        expectedCtc: candidate.expectedCtc || null,
        noticePeriod: candidate.noticePeriod || null,
        experience: candidate.total_experience || null,
        originalCvFileName: candidate.resume_file_url || null,
        recruiterNotes: params.recruiterNotes || null,
      },
    });

    await recordActivityLog({
      organizationId: params.organizationId,
      actorId: params.actor.userId,
      actorEmail: params.actor.email,
      actorRole: params.actor.role,
      action: 'CLIENT_SUBMISSION',
      entityType: 'Submission',
      entityId: submission.id,
      summary: `Submitted ${candidate.name || 'Candidate'} to ${params.client.name} for ${job.position}`,
      changes: { clientId: params.client.id, applicationId, candidateId: candidate.id, jobId: job.id },
    }).catch(() => null);

    await triggerTaskForStageTransition({
      targetStage: ApplicationStage.SUBMITTED_TO_CLIENT,
      applicationId,
      candidateId: candidate.id,
      jobId: job.id,
      submissionId: submission.id,
      organizationId: params.organizationId,
      actor: {
        userId: params.actor.userId,
        email: params.actor.email,
        role: params.actor.role,
        organizationId: params.organizationId,
      },
    }).catch(() => null);

    return submission;
  });
}

export async function recordClientFeedbackAndSync(params: {
  client: any;
  organizationId: string;
  actor: { userId: string; email?: string | null; role?: string | null };
  applicationId?: string | null;
  submissionId?: string | null;
  candidateId: string;
  jobId: string;
  decision: string;
  feedbackType?: string | null;
  roundName?: string | null;
  rating?: number | null;
  comments?: string | null;
  rejectionReason?: string | null;
  reviewerName?: string | null;
  reviewerEmail?: string | null;
  nextApplicationStage?: string | null;
}) {
  const decisionUpper = String(params.decision || 'REVIEWED').toUpperCase().trim();
  const cleanComments = params.comments ? String(params.comments).trim() : null;
  const cleanRejReason = params.rejectionReason ? String(params.rejectionReason).trim() : null;

  const feedback = await prisma.clientFeedback.create({
    data: {
      organizationId: params.organizationId,
      clientId: params.client.id,
      applicationId: params.applicationId && isUuid(params.applicationId) ? params.applicationId : null,
      submissionId: params.submissionId && isUuid(params.submissionId) ? params.submissionId : null,
      candidateId: params.candidateId,
      jobId: params.jobId,
      reviewedByUserId: isUuid(params.actor.userId) ? params.actor.userId : null,
      feedbackType: String(params.feedbackType || 'CLIENT_RESPONSE').trim(),
      roundName: params.roundName ? String(params.roundName).trim() : null,
      decision: decisionUpper,
      rating: typeof params.rating === 'number' && params.rating >= 1 && params.rating <= 5 ? params.rating : null,
      comments: cleanComments,
      rejectionReason: cleanRejReason,
      reviewerName: params.reviewerName || params.actor.email || 'Client Reviewer',
      reviewerEmail: params.reviewerEmail || params.actor.email || null,
      reviewerRole: 'CLIENT',
    },
  });

  if (params.submissionId && isUuid(params.submissionId)) {
    await prisma.submission
      .update({
        where: { id: params.submissionId },
        data: { status: decisionUpper },
      })
      .catch(() => null);
  }

  let resolvedAppId = params.applicationId;
  if (!resolvedAppId && isUuid(params.candidateId) && isUuid(params.jobId)) {
    const appRow = await prisma.candidateApplication
      .findUnique({ where: { job_id_candidate_id: { job_id: params.jobId, candidate_id: params.candidateId } }, select: { id: true } })
      .catch(() => null);
    resolvedAppId = appRow?.id || null;
  }

  if (resolvedAppId && isUuid(resolvedAppId)) {
    await recordApplicationEvent({
      organizationId: params.organizationId,
      applicationId: resolvedAppId,
      candidateId: params.candidateId,
      jobId: params.jobId,
      eventType: 'CLIENT_FEEDBACK',
      title: `Client Response: ${decisionUpper}${params.roundName ? ` (${params.roundName})` : ''}`,
      description: cleanRejReason || cleanComments || undefined,
      actorId: params.actor.userId,
      actorName: params.reviewerName || params.actor.email || undefined,
      actorRole: params.actor.role || undefined,
      metadata: { clientId: params.client.id, decision: decisionUpper, rating: params.rating || null },
    }).catch(() => null);

    if (params.nextApplicationStage) {
      await transitionApplicationStage({
        applicationId: resolvedAppId,
        targetStage: params.nextApplicationStage,
        actor: {
          userId: params.actor.userId,
          email: params.actor.email,
          role: params.actor.role,
          organizationId: params.organizationId,
        },
        reason: cleanRejReason || cleanComments || `Client response: ${decisionUpper}`,
      });
    } else if (decisionUpper === 'SELECTED') {
      await triggerTaskForStageTransition({
        targetStage: ApplicationStage.SELECTED,
        applicationId: resolvedAppId,
        candidateId: params.candidateId,
        jobId: params.jobId,
        organizationId: params.organizationId,
        actor: {
          userId: params.actor.userId,
          email: params.actor.email,
          role: params.actor.role,
          organizationId: params.organizationId,
        },
      }).catch(() => null);
    }
  }

  return feedback;
}
