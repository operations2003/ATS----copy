import { ApplicationStage, OfferStatus, TaskStatus } from '@prisma/client';
import prisma from '../config/prisma';
import { buildOrgFilter, isSuperAdminUser, isUuid } from '../utils/orgUtils';
import { normalizeToApplicationStage } from './applicationService';
import { ACTIVE_RECORD_FILTER, resolveAccessScope } from './rbacService';

export interface AnalyticsFilterInput {
  datePreset?: string; // 'today' | '7d' | '30d' | '90d' | 'all'
  dateFrom?: string;
  dateTo?: string;
  recruiterId?: string;
  team?: string;
  clientId?: string;
  jobId?: string;
  status?: string; // 'ALL' | 'ACTIVE' | 'PAUSED' | 'CLOSED' | 'DRAFT'
  misPeriod?: 'daily' | 'weekly' | 'monthly';
}

export interface AnalyticsCaller {
  userId: string;
  role?: string | null;
  email?: string | null;
  organizationId?: string | null;
  team?: string | null;
  assignedTeams?: string[] | null;
  managerId?: string | null;
}

const CANONICAL_FUNNEL_ORDER: Array<{ key: ApplicationStage; label: string; slaDays: number }> = [
  { key: ApplicationStage.NEW_CV, label: 'New CV', slaDays: 2 },
  { key: ApplicationStage.AI_SCREENING, label: 'AI Screening', slaDays: 2 },
  { key: ApplicationStage.RECRUITER_REVIEW, label: 'Recruiter Review', slaDays: 3 },
  { key: ApplicationStage.SHORTLISTED, label: 'Shortlisted', slaDays: 3 },
  { key: ApplicationStage.SUBMITTED_TO_CLIENT, label: 'Submitted to Client', slaDays: 4 },
  { key: ApplicationStage.CLIENT_REVIEW, label: 'Client Review', slaDays: 5 },
  { key: ApplicationStage.INTERVIEW_IN_PROGRESS, label: 'Interview in Progress', slaDays: 7 },
  { key: ApplicationStage.SELECTED, label: 'Selected', slaDays: 5 },
  { key: ApplicationStage.OFFERED, label: 'Offer', slaDays: 7 },
  { key: ApplicationStage.JOINED, label: 'Joined', slaDays: 30 },
];

const FUNNEL_RANK = new Map<ApplicationStage, number>(
  CANONICAL_FUNNEL_ORDER.map((s, idx) => [s.key, idx])
);

const AWAITING_REVIEW_STAGES = new Set<ApplicationStage>([
  ApplicationStage.NEW_CV,
  ApplicationStage.AI_SCREENING,
  ApplicationStage.RECRUITER_REVIEW,
]);

const TERMINAL_STAGES = new Set<ApplicationStage>([
  ApplicationStage.JOINED,
  ApplicationStage.REJECTED,
  ApplicationStage.DROPPED,
  ApplicationStage.WITHDRAWN,
]);

function mapToFunnelStage(raw?: string | null): ApplicationStage {
  const norm = normalizeToApplicationStage(raw);
  if (norm === ApplicationStage.SOURCED) return ApplicationStage.NEW_CV;
  if (norm === ApplicationStage.SCREENING) return ApplicationStage.AI_SCREENING;
  if (
    norm === ApplicationStage.ROUND_1 ||
    norm === ApplicationStage.ROUND_2 ||
    norm === ApplicationStage.ROUND_3
  ) {
    return ApplicationStage.INTERVIEW_IN_PROGRESS;
  }
  if (norm === ApplicationStage.ON_HOLD) return ApplicationStage.DROPPED;
  return norm;
}

export function resolveDateWindow(filters: AnalyticsFilterInput): {
  start: Date | null;
  end: Date | null;
  presetLabel: string;
} {
  const now = new Date();
  if (filters.misPeriod) {
    const start = new Date(now);
    if (filters.misPeriod === 'daily') {
      start.setHours(0, 0, 0, 0);
      return { start, end: now, presetLabel: 'Daily (Today)' };
    }
    if (filters.misPeriod === 'weekly') {
      start.setDate(start.getDate() - 6);
      start.setHours(0, 0, 0, 0);
      return { start, end: now, presetLabel: 'Weekly (Last 7 Days)' };
    }
    if (filters.misPeriod === 'monthly') {
      start.setDate(start.getDate() - 29);
      start.setHours(0, 0, 0, 0);
      return { start, end: now, presetLabel: 'Monthly (Last 30 Days)' };
    }
  }

  if (filters.dateFrom || filters.dateTo) {
    const start = filters.dateFrom ? new Date(`${filters.dateFrom}T00:00:00.000Z`) : null;
    const end = filters.dateTo ? new Date(`${filters.dateTo}T23:59:59.999Z`) : null;
    return {
      start: start && !Number.isNaN(start.getTime()) ? start : null,
      end: end && !Number.isNaN(end.getTime()) ? end : null,
      presetLabel: 'Custom Range',
    };
  }

  const preset = String(filters.datePreset || 'all').toLowerCase().trim();
  if (preset === 'today') {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return { start, end: now, presetLabel: 'Today' };
  }
  if (preset === '7d' || preset === '7') {
    const start = new Date(now);
    start.setDate(start.getDate() - 6);
    start.setHours(0, 0, 0, 0);
    return { start, end: now, presetLabel: 'Last 7 Days' };
  }
  if (preset === '30d' || preset === '30') {
    const start = new Date(now);
    start.setDate(start.getDate() - 29);
    start.setHours(0, 0, 0, 0);
    return { start, end: now, presetLabel: 'Last 30 Days' };
  }
  if (preset === '90d' || preset === '90') {
    const start = new Date(now);
    start.setDate(start.getDate() - 89);
    start.setHours(0, 0, 0, 0);
    return { start, end: now, presetLabel: 'Last 90 Days' };
  }
  return { start: null, end: null, presetLabel: 'All Time' };
}

function inDateWindow(dt: Date | string | null | undefined, start: Date | null, end: Date | null): boolean {
  if (!start && !end) return true;
  if (!dt) return false;
  const d = dt instanceof Date ? dt : new Date(dt);
  if (Number.isNaN(d.getTime())) return false;
  if (start && d.getTime() < start.getTime()) return false;
  if (end && d.getTime() > end.getTime()) return false;
  return true;
}

const pct = (num: number, den: number): number =>
  den > 0 ? Math.round((num / den) * 1000) / 10 : 0;

export const METRIC_FORMULAS: Record<string, string> = {
  cvsAwaitingReview: 'Active applications in New CV / AI Screening / Recruiter Review stages within filter scope',
  pendingTasks: 'Tasks with status IN (OPEN, IN_PROGRESS, BLOCKED)',
  clientResponsesDue: 'Submissions awaiting ClientFeedback (status SUBMITTED / CLIENT_REVIEW with 0 feedback rows)',
  overdueActions: 'Overdue tasks (dueAt < now) + applications exceeding stage SLA days + overdue accepted offers past joining date + client responses pending > 48h',
  stageConversionPct: 'Cumulative applications reaching Stage[i] or downstream divided by Stage[i-1] (step) or total applications (overall)',
  stagePendingDays: 'Mean & max (now - stageEnteredAt) in calendar days for applications currently in Stage[i]',
  recruiterEvaluated: 'Unique (candidateId, jobId) evaluations performed by or assigned to the recruiter',
  recruiterShortlisted: 'Applications attributed to recruiter reaching Shortlisted or further downstream stages',
  recruiterSubmitted: 'Applications/Submissions reaching Submitted to Client or further downstream stages',
  recruiterSelected: 'Applications reaching Selected, Offer, or Joined',
  recruiterJoined: 'Applications in Joined stage or OfferPlacement with offerStatus = JOINED',
  jobClosurePct: 'min(100, round(joined / max(1, openingsCount) * 100))',
  clientAvgResponseDelayHours: 'Mean (ClientFeedback.createdAt - Submission.submittedAt) in hours for responded submissions; pending wait tracked separately',
  clientConversionRatePct: 'Submission-to-Selection % = (Selections / Submissions) * 100; Selection-to-Join % = (Joined / Selections) * 100',
  offerAcceptanceRatePct: '((Accepted + Joined) / Non-Draft Offers) * 100',
};

type HireIqAnalyticsResult = Awaited<ReturnType<typeof computeHireIqAnalytics>>;
const ANALYTICS_CACHE = new Map<string, { expiresAt: number; payload: HireIqAnalyticsResult }>();
const ANALYTICS_INFLIGHT = new Map<string, Promise<HireIqAnalyticsResult>>();
const ANALYTICS_CACHE_TTL_MS = 2500;

export function invalidateAnalyticsCache(organizationId?: string): void {
  if (!organizationId) {
    ANALYTICS_CACHE.clear();
    return;
  }
  for (const k of ANALYTICS_CACHE.keys()) {
    if (k.startsWith(`${organizationId}:`)) ANALYTICS_CACHE.delete(k);
  }
}

export async function buildHireIqAnalytics(
  caller: AnalyticsCaller,
  rawFilters: AnalyticsFilterInput = {}
): Promise<HireIqAnalyticsResult> {
  const callerOrg = caller.organizationId || 'org-tasknera';
  const cacheKey = `${callerOrg}:${caller.userId}:${caller.role || ''}:${JSON.stringify(rawFilters)}`;
  const cached = ANALYTICS_CACHE.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.payload;
  }
  const existingFlight = ANALYTICS_INFLIGHT.get(cacheKey);
  if (existingFlight) {
    return existingFlight;
  }

  const runPromise = computeHireIqAnalytics(caller, rawFilters)
    .then((payload) => {
      if (ANALYTICS_CACHE.size > 100) ANALYTICS_CACHE.clear();
      ANALYTICS_CACHE.set(cacheKey, { expiresAt: Date.now() + ANALYTICS_CACHE_TTL_MS, payload });
      return payload;
    })
    .finally(() => {
      ANALYTICS_INFLIGHT.delete(cacheKey);
    });

  ANALYTICS_INFLIGHT.set(cacheKey, runPromise);
  return runPromise;
}

async function computeHireIqAnalytics(
  caller: AnalyticsCaller,
  rawFilters: AnalyticsFilterInput = {}
) {
  const callerOrg = caller.organizationId || 'org-tasknera';
  const superAdmin = isSuperAdminUser(caller);
  const scope = await resolveAccessScope(caller as any);
  const isManagerOrAdmin = scope.isAdmin || scope.isManager || scope.isTeamLead;

  const orgWhere = superAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) };
  const dateWindow = resolveDateWindow(rawFilters);
  const now = new Date();

  const [
    users,
    clients,
    jobs,
    applications,
    evaluations,
    submissions,
    feedbacks,
    tasks,
    offers,
    candidateCreatorRows,
  ] = await Promise.all([
    prisma.user.findMany({
      where: { ...orgWhere, isActive: true },
      select: { id: true, name: true, email: true, role: true, team: true, customRole: true },
      orderBy: [{ name: 'asc' }],
      take: 500,
    }),
    prisma.client.findMany({
      where: { ...orgWhere, AND: [ACTIVE_RECORD_FILTER] },
      select: { id: true, clientCode: true, name: true, status: true, replacementPeriodDays: true },
      orderBy: { name: 'asc' },
      take: 500,
    }),
    prisma.job.findMany({
      where: { ...orgWhere, AND: [ACTIVE_RECORD_FILTER] },
      select: {
        id: true,
        jobCode: true,
        position: true,
        client: true,
        clientId: true,
        status: true,
        openingsCount: true,
        ownerId: true,
        created_by: true,
        created_at: true,
        recruiters: { select: { userId: true } },
      },
      orderBy: { created_at: 'desc' },
      take: 1000,
    }),
    prisma.candidateApplication.findMany({
      where: { ...orgWhere, AND: [ACTIVE_RECORD_FILTER], status: { not: 'archived_orphan' } },
      select: {
        id: true,
        applicationCode: true,
        job_id: true,
        candidate_id: true,
        currentStage: true,
        stage: true,
        outcome: true,
        status: true,
        decision: true,
        match_score: true,
        assignedRecruiterId: true,
        stageEnteredAt: true,
        shortlistedAt: true,
        submittedAt: true,
        offeredAt: true,
        joinedAt: true,
        created_at: true,
        updated_at: true,
      },
      orderBy: { updated_at: 'desc' },
      take: 4000,
    }),
    prisma.evaluation.findMany({
      where: orgWhere,
      select: {
        id: true,
        candidateId: true,
        jobId: true,
        applicationId: true,
        score: true,
        atsScore: true,
        decision: true,
        evaluatedBy: true,
        createdByUserId: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 4000,
    }),
    prisma.submission.findMany({
      where: orgWhere,
      select: {
        id: true,
        applicationId: true,
        clientId: true,
        jobId: true,
        candidateId: true,
        submittedById: true,
        clientName: true,
        jobTitle: true,
        candidateName: true,
        status: true,
        submittedAt: true,
      },
      orderBy: { submittedAt: 'desc' },
      take: 3000,
    }),
    prisma.clientFeedback.findMany({
      where: orgWhere,
      select: {
        id: true,
        submissionId: true,
        applicationId: true,
        clientId: true,
        jobId: true,
        candidateId: true,
        decision: true,
        createdAt: true,
      },
      take: 3000,
    }),
    prisma.task.findMany({
      where: { ...orgWhere, AND: [ACTIVE_RECORD_FILTER] },
      select: {
        id: true,
        taskCode: true,
        title: true,
        status: true,
        priority: true,
        taskType: true,
        dueAt: true,
        assignedToId: true,
        createdById: true,
        jobId: true,
        candidateId: true,
        applicationId: true,
        clientId: true,
        createdAt: true,
      },
      take: 3000,
    }),
    prisma.offerPlacement.findMany({
      where: { ...orgWhere, AND: [ACTIVE_RECORD_FILTER] },
      select: {
        id: true,
        placementCode: true,
        applicationId: true,
        candidateId: true,
        jobId: true,
        clientId: true,
        createdById: true,
        offerStatus: true,
        placementStatus: true,
        offeredCtc: true,
        offerDate: true,
        expectedJoiningDate: true,
        actualJoiningDate: true,
        replacementPeriodDays: true,
        replacementEndDate: true,
        replacementStatus: true,
        invoiceStatus: true,
        createdAt: true,
        updatedAt: true,
      },
      take: 2000,
    }),
    prisma.candidate.findMany({
      where: { ...orgWhere, AND: [ACTIVE_RECORD_FILTER] },
      select: { id: true, created_by: true },
      take: 4000,
    }),
  ]);

  const userMap = new Map(users.map((u) => [u.id, u]));
  const clientMap = new Map(clients.map((c) => [c.id, c]));
  const clientByName = new Map(clients.map((c) => [c.name.toLowerCase().trim(), c]));
  const jobMap = new Map(jobs.map((j) => [j.id, j]));
  const appMap = new Map(applications.map((a) => [a.id, a]));
  const candCreatorMap = new Map(candidateCreatorRows.map((c) => [c.id, c.created_by]));

  // Team & Recruiter Filter Resolution
  const teamFilterNorm = rawFilters.team && rawFilters.team !== 'ALL' ? rawFilters.team.trim().toLowerCase() : null;
  let effectiveRecruiterId =
    rawFilters.recruiterId && rawFilters.recruiterId !== 'ALL' && isUuid(rawFilters.recruiterId)
      ? rawFilters.recruiterId
      : null;

  // For individual employee (not admin/team_leader), default scope allows personal visibility cleanly unless filtering own team
  if (!isManagerOrAdmin && !effectiveRecruiterId && isUuid(caller.userId)) {
    effectiveRecruiterId = caller.userId;
  }

  const teamUserIds = teamFilterNorm
    ? new Set(
        users
          .filter((u) => String(u.team || 'General').toLowerCase().trim() === teamFilterNorm)
          .map((u) => u.id)
      )
    : null;

  const matchesUserFilter = (uid?: string | null): boolean => {
    if (!scope.isAdmin && (!uid || !scope.teamUserIds.has(uid))) return false;
    if (effectiveRecruiterId && uid !== effectiveRecruiterId) return false;
    if (teamUserIds && (!uid || !teamUserIds.has(uid))) return false;
    return true;
  };

  const clientFilterVal = rawFilters.clientId && rawFilters.clientId !== 'ALL' ? rawFilters.clientId.trim() : null;
  const jobFilterVal = rawFilters.jobId && rawFilters.jobId !== 'ALL' ? rawFilters.jobId.trim() : null;
  const statusFilterUpper = rawFilters.status && rawFilters.status !== 'ALL' ? rawFilters.status.toUpperCase().trim() : null;

  // Filter Jobs
  const filteredJobs = jobs.filter((j) => {
    if (jobFilterVal && j.id !== jobFilterVal) return false;
    if (clientFilterVal) {
      const linkedClient = j.clientId ? clientMap.get(j.clientId) : clientByName.get((j.client || '').toLowerCase().trim());
      if (linkedClient?.id !== clientFilterVal && j.clientId !== clientFilterVal) return false;
    }
    if (statusFilterUpper) {
      const js = String(j.status || 'active').toUpperCase();
      if (statusFilterUpper === 'ACTIVE' && !['ACTIVE', 'PUBLISHED'].includes(js)) return false;
      if (statusFilterUpper !== 'ACTIVE' && js !== statusFilterUpper) return false;
    }
    if (effectiveRecruiterId || teamUserIds) {
      const involvedIds = [
        j.ownerId,
        j.created_by,
        ...(j.recruiters || []).map((r) => r.userId),
      ].filter(Boolean) as string[];
      if (involvedIds.length > 0 && !involvedIds.some((id) => matchesUserFilter(id))) {
        return false;
      }
    }
    return true;
  });

  const filteredJobIdSet = new Set(filteredJobs.map((j) => j.id));

  // Build application owner resolver
  const appEvaluatorMap = new Map<string, string>();
  for (const ev of evaluations) {
    const uid = ev.evaluatedBy || ev.createdByUserId || null;
    if (!uid) continue;
    if (ev.applicationId && !appEvaluatorMap.has(ev.applicationId)) {
      appEvaluatorMap.set(ev.applicationId, uid);
    }
  }

  const resolveAppOwnerId = (a: (typeof applications)[number]): string | null => {
    if (a.assignedRecruiterId) return a.assignedRecruiterId;
    if (appEvaluatorMap.has(a.id)) return appEvaluatorMap.get(a.id)!;
    const job = jobMap.get(a.job_id);
    return job?.ownerId || job?.created_by || candCreatorMap.get(a.candidate_id) || null;
  };

  // Filter Applications (by job/client/status + recruiter/team + date window)
  const scopedApplicationsNoDate = applications.filter((a) => {
    if (!filteredJobIdSet.has(a.job_id)) return false;
    const ownerId = resolveAppOwnerId(a);
    if ((effectiveRecruiterId || teamUserIds) && !matchesUserFilter(ownerId)) return false;
    return true;
  });

  const filteredApplications = scopedApplicationsNoDate.filter((a) =>
    inDateWindow(a.updated_at || a.created_at, dateWindow.start, dateWindow.end)
  );
  const filteredAppIdSet = new Set(filteredApplications.map((a) => a.id));

  const filteredEvaluations = evaluations.filter((ev) => {
    if (ev.jobId && !filteredJobIdSet.has(ev.jobId)) return false;
    const actor = ev.evaluatedBy || ev.createdByUserId || null;
    if ((effectiveRecruiterId || teamUserIds) && !matchesUserFilter(actor)) return false;
    return inDateWindow(ev.createdAt, dateWindow.start, dateWindow.end);
  });

  const feedbacksBySubmission = new Map<string, typeof feedbacks>();
  for (const fb of feedbacks) {
    if (fb.submissionId) {
      const list = feedbacksBySubmission.get(fb.submissionId) || [];
      list.push(fb);
      feedbacksBySubmission.set(fb.submissionId, list);
    }
  }

  const filteredSubmissions = submissions.filter((s) => {
    if (s.jobId && !filteredJobIdSet.has(s.jobId)) return false;
    if (clientFilterVal && s.clientId !== clientFilterVal) {
      const job = s.jobId ? jobMap.get(s.jobId) : null;
      if (job?.clientId !== clientFilterVal) return false;
    }
    const actor = s.submittedById || (s.applicationId ? resolveAppOwnerId(appMap.get(s.applicationId)!) : null);
    if ((effectiveRecruiterId || teamUserIds) && !matchesUserFilter(actor)) return false;
    return inDateWindow(s.submittedAt, dateWindow.start, dateWindow.end);
  });

  const filteredTasks = tasks.filter((t) => {
    if (jobFilterVal && t.jobId !== jobFilterVal) return false;
    if (clientFilterVal && t.clientId !== clientFilterVal) return false;
    if (statusFilterUpper && t.jobId && !filteredJobIdSet.has(t.jobId)) return false;
    const owner = t.assignedToId || t.createdById;
    if ((effectiveRecruiterId || teamUserIds) && !matchesUserFilter(owner)) return false;
    return inDateWindow(t.dueAt || t.createdAt, dateWindow.start, dateWindow.end);
  });

  const filteredOffers = offers.filter((o) => {
    if (!filteredJobIdSet.has(o.jobId)) return false;
    const app = appMap.get(o.applicationId);
    const owner = (app ? resolveAppOwnerId(app) : null) || o.createdById || null;
    if ((effectiveRecruiterId || teamUserIds) && !matchesUserFilter(owner)) return false;
    return inDateWindow(o.offerDate || o.updatedAt || o.createdAt, dateWindow.start, dateWindow.end);
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 1: TODAY'S WORK (Actionable current backlog respecting entity/user filters)
  // ─────────────────────────────────────────────────────────────────────────────
  const cvsAwaitingReviewApps = scopedApplicationsNoDate.filter((a) =>
    AWAITING_REVIEW_STAGES.has(mapToFunnelStage(a.currentStage || a.stage))
  );

  const activeTasksNow = tasks.filter((t) => {
    if (jobFilterVal && t.jobId !== jobFilterVal) return false;
    if (clientFilterVal && t.clientId !== clientFilterVal) return false;
    const owner = t.assignedToId || t.createdById;
    if ((effectiveRecruiterId || teamUserIds) && !matchesUserFilter(owner)) return false;
    return t.status === TaskStatus.OPEN || t.status === TaskStatus.IN_PROGRESS || t.status === TaskStatus.BLOCKED;
  });

  const overdueTasksNow = activeTasksNow.filter((t) => t.dueAt && new Date(t.dueAt).getTime() < now.getTime());

  const clientResponsesPendingNow = submissions.filter((s) => {
    if (s.jobId && !filteredJobIdSet.has(s.jobId)) return false;
    const st = String(s.status || '').toUpperCase();
    const fbs = feedbacksBySubmission.get(s.id) || [];
    return fbs.length === 0 && ['SUBMITTED', 'CLIENT_REVIEW'].includes(st);
  });
  const feedbackCutoffMs = now.getTime() - 48 * 3_600_000;
  const overdueClientResponsesNow = clientResponsesPendingNow.filter(
    (s) => new Date(s.submittedAt).getTime() <= feedbackCutoffMs
  );

  const overduePipelineAppsNow = scopedApplicationsNoDate.filter((a) => {
    const fStage = mapToFunnelStage(a.currentStage || a.stage);
    if (TERMINAL_STAGES.has(fStage)) return false;
    const sla = CANONICAL_FUNNEL_ORDER.find((c) => c.key === fStage)?.slaDays ?? 5;
    const refTime = new Date(a.stageEnteredAt || a.updated_at || a.created_at).getTime();
    return (now.getTime() - refTime) / 86_400_000 > sla;
  });

  const overdueJoiningOffersNow = offers.filter((o) => {
    if (!filteredJobIdSet.has(o.jobId)) return false;
    return (
      o.offerStatus === OfferStatus.ACCEPTED &&
      Boolean(o.expectedJoiningDate && new Date(o.expectedJoiningDate).getTime() < now.getTime()) &&
      !o.actualJoiningDate
    );
  });

  const todaysWork = {
    cvsAwaitingReview: cvsAwaitingReviewApps.length,
    pendingTasks: activeTasksNow.length,
    clientResponsesDue: clientResponsesPendingNow.length,
    clientResponsesOverdue: overdueClientResponsesNow.length,
    overdueActions:
      overdueTasksNow.length +
      overdueClientResponsesNow.length +
      overduePipelineAppsNow.length +
      overdueJoiningOffersNow.length,
    overdueBreakdown: {
      overdueTasks: overdueTasksNow.length,
      overdueClientFeedback: overdueClientResponsesNow.length,
      overduePipelineStages: overduePipelineAppsNow.length,
      overdueJoiningConfirmations: overdueJoiningOffersNow.length,
    },
  };

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 2: RECRUITMENT FUNNEL (Applications by stage, conversion, pending days)
  // ─────────────────────────────────────────────────────────────────────────────
  const stageCurrentCounts = new Map<ApplicationStage, number>();
  const stagePendingDaysList = new Map<ApplicationStage, number[]>();

  for (const col of CANONICAL_FUNNEL_ORDER) {
    stageCurrentCounts.set(col.key, 0);
    stagePendingDaysList.set(col.key, []);
  }
  let rejectedCount = 0;
  let droppedCount = 0;

  for (const a of filteredApplications) {
    const st = mapToFunnelStage(a.currentStage || a.stage);
    if (st === ApplicationStage.REJECTED) {
      rejectedCount += 1;
    } else if (st === ApplicationStage.DROPPED || st === ApplicationStage.WITHDRAWN) {
      droppedCount += 1;
    } else {
      stageCurrentCounts.set(st, (stageCurrentCounts.get(st) || 0) + 1);
      const enteredAt = new Date(a.stageEnteredAt || a.updated_at || a.created_at).getTime();
      const pendingDays = Math.max(0, (now.getTime() - enteredAt) / 86_400_000);
      const list = stagePendingDaysList.get(st) || [];
      list.push(pendingDays);
      stagePendingDaysList.set(st, list);
    }
  }

  // Cumulative progression counts so stage[i] conversion accurately reflects every app that reached stage >= i
  const funnelTotalApps = filteredApplications.length;
  const reachedAtOrPast = new Map<ApplicationStage, number>();
  for (const col of CANONICAL_FUNNEL_ORDER) {
    const targetRank = FUNNEL_RANK.get(col.key) ?? 0;
    let cumulative = 0;
    for (const a of filteredApplications) {
      const st = mapToFunnelStage(a.currentStage || a.stage);
      const r = FUNNEL_RANK.get(st);
      if (r !== undefined && r >= targetRank) {
        cumulative += 1;
      } else if (st === ApplicationStage.REJECTED || st === ApplicationStage.DROPPED || st === ApplicationStage.WITHDRAWN) {
        // Count historical milestone timestamps if available
        if (col.key === ApplicationStage.NEW_CV) cumulative += 1;
        else if (col.key === ApplicationStage.SHORTLISTED && a.shortlistedAt) cumulative += 1;
        else if (col.key === ApplicationStage.SUBMITTED_TO_CLIENT && a.submittedAt) cumulative += 1;
        else if (col.key === ApplicationStage.OFFERED && a.offeredAt) cumulative += 1;
        else if (col.key === ApplicationStage.JOINED && a.joinedAt) cumulative += 1;
      }
    }
    reachedAtOrPast.set(col.key, cumulative);
  }

  const recruitmentFunnelStages = CANONICAL_FUNNEL_ORDER.map((col, idx) => {
    const count = stageCurrentCounts.get(col.key) || 0;
    const cumulativeReached = reachedAtOrPast.get(col.key) || 0;
    const prevCumulative = idx > 0 ? reachedAtOrPast.get(CANONICAL_FUNNEL_ORDER[idx - 1].key) || 0 : funnelTotalApps;
    const stepConversionPct = idx === 0 ? (funnelTotalApps > 0 ? 100 : 0) : pct(cumulativeReached, prevCumulative);
    const overallConversionPct = pct(cumulativeReached, funnelTotalApps);
    const pList = stagePendingDaysList.get(col.key) || [];
    const avgPendingDays =
      pList.length > 0 ? Math.round((pList.reduce((acc, v) => acc + v, 0) / pList.length) * 10) / 10 : 0;
    const maxPendingDays = pList.length > 0 ? Math.round(Math.max(...pList) * 10) / 10 : 0;

    return {
      stageKey: col.key,
      stage: col.label,
      count,
      cumulativeReached,
      stepConversionPct,
      overallConversionPct,
      avgPendingDays,
      maxPendingDays,
      slaDays: col.slaDays,
    };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 3: RECRUITER PERFORMANCE
  // ─────────────────────────────────────────────────────────────────────────────
  const recruiterStatsMap = new Map<
    string,
    {
      recruiterId: string;
      name: string;
      email: string;
      team: string;
      role: string;
      evaluatedSet: Set<string>;
      shortlistedSet: Set<string>;
      submittedSet: Set<string>;
      selectedSet: Set<string>;
      joinedSet: Set<string>;
    }
  >();

  const ensureRecruiterBucket = (uid: string) => {
    let bucket = recruiterStatsMap.get(uid);
    if (!bucket) {
      const u = userMap.get(uid);
      bucket = {
        recruiterId: uid,
        name: u?.name || u?.email || 'Recruiter',
        email: u?.email || '',
        team: u?.team || 'General',
        role: u?.role || 'RECRUITER',
        evaluatedSet: new Set(),
        shortlistedSet: new Set(),
        submittedSet: new Set(),
        selectedSet: new Set(),
        joinedSet: new Set(),
      };
      recruiterStatsMap.set(uid, bucket);
    }
    return bucket;
  };

  for (const u of users) {
    if (!matchesUserFilter(u.id)) continue;
    if (['RECRUITER', 'MEMBER', 'TEAM_LEADER', 'ADMIN', 'CLIENT_ADMIN'].includes(String(u.role || '').toUpperCase())) {
      ensureRecruiterBucket(u.id);
    }
  }

  for (const ev of filteredEvaluations) {
    const uid = ev.evaluatedBy || ev.createdByUserId || (ev.applicationId ? resolveAppOwnerId(appMap.get(ev.applicationId)!) : null);
    if (!uid || !matchesUserFilter(uid)) continue;
    ensureRecruiterBucket(uid).evaluatedSet.add(`${ev.candidateId}:::${ev.jobId}`);
  }

  const offerByAppId = new Map(offers.map((o) => [o.applicationId, o]));

  for (const a of filteredApplications) {
    const uid = resolveAppOwnerId(a);
    if (!uid || !matchesUserFilter(uid)) continue;
    const bucket = ensureRecruiterBucket(uid);
    const st = mapToFunnelStage(a.currentStage || a.stage);
    const rank = FUNNEL_RANK.get(st);
    const offer = offerByAppId.get(a.id);

    if (a.match_score !== null && a.match_score !== undefined) {
      bucket.evaluatedSet.add(`${a.candidate_id}:::${a.job_id}`);
    }
    if (a.shortlistedAt || (rank !== undefined && rank >= (FUNNEL_RANK.get(ApplicationStage.SHORTLISTED) ?? 3))) {
      bucket.shortlistedSet.add(a.id);
    }
    if (a.submittedAt || (rank !== undefined && rank >= (FUNNEL_RANK.get(ApplicationStage.SUBMITTED_TO_CLIENT) ?? 4))) {
      bucket.submittedSet.add(a.id);
    }
    if (
      (rank !== undefined && rank >= (FUNNEL_RANK.get(ApplicationStage.SELECTED) ?? 7)) ||
      offer?.offerStatus === OfferStatus.ACCEPTED ||
      offer?.offerStatus === OfferStatus.JOINED
    ) {
      bucket.selectedSet.add(a.id);
    }
    if (st === ApplicationStage.JOINED || offer?.offerStatus === OfferStatus.JOINED) {
      bucket.joinedSet.add(a.id);
    }
  }

  for (const s of filteredSubmissions) {
    const uid = s.submittedById;
    if (!uid || !matchesUserFilter(uid)) continue;
    ensureRecruiterBucket(uid).submittedSet.add(s.applicationId || s.id);
  }

  const recruiterPerformance = Array.from(recruiterStatsMap.values())
    .map((b) => {
      const evaluated = b.evaluatedSet.size;
      const shortlisted = b.shortlistedSet.size;
      const submitted = b.submittedSet.size;
      const selected = b.selectedSet.size;
      const joined = b.joinedSet.size;
      return {
        recruiterId: b.recruiterId,
        name: b.name,
        email: b.email,
        team: b.team,
        role: b.role,
        evaluated,
        shortlisted,
        submitted,
        selected,
        joined,
        submitToSelectPct: pct(selected, submitted),
        selectToJoinPct: pct(joined, selected),
      };
    })
    .filter((r) => r.evaluated + r.shortlisted + r.submitted + r.selected + r.joined > 0 || effectiveRecruiterId === r.recruiterId || teamUserIds?.has(r.recruiterId))
    .sort((a, b) => b.joined - a.joined || b.selected - a.selected || b.submitted - a.submitted || b.evaluated - a.evaluated);

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 4: JOB PERFORMANCE
  // ─────────────────────────────────────────────────────────────────────────────
  const jobPerformance = filteredJobs.map((j) => {
    const jApps = filteredApplications.filter((a) => a.job_id === j.id);
    const jSubs = filteredSubmissions.filter((s) => s.jobId === j.id);
    const jOffers = filteredOffers.filter((o) => o.jobId === j.id);

    const activePipeline = jApps.filter((a) => !TERMINAL_STAGES.has(mapToFunnelStage(a.currentStage || a.stage))).length;

    const submissionAppKeys = new Set<string>();
    for (const s of jSubs) submissionAppKeys.add(s.applicationId || s.id);
    for (const a of jApps) {
      const st = mapToFunnelStage(a.currentStage || a.stage);
      const r = FUNNEL_RANK.get(st);
      if (a.submittedAt || (r !== undefined && r >= (FUNNEL_RANK.get(ApplicationStage.SUBMITTED_TO_CLIENT) ?? 4))) {
        submissionAppKeys.add(a.id);
      }
    }

    const selectedKeys = new Set<string>();
    const joinedKeys = new Set<string>();
    for (const a of jApps) {
      const st = mapToFunnelStage(a.currentStage || a.stage);
      const r = FUNNEL_RANK.get(st);
      if (r !== undefined && r >= (FUNNEL_RANK.get(ApplicationStage.SELECTED) ?? 7)) {
        selectedKeys.add(a.id);
      }
      if (st === ApplicationStage.JOINED) joinedKeys.add(a.id);
    }
    for (const o of jOffers) {
      if (o.offerStatus === OfferStatus.ACCEPTED || o.offerStatus === OfferStatus.JOINED) {
        selectedKeys.add(o.applicationId);
      }
      if (o.offerStatus === OfferStatus.JOINED) joinedKeys.add(o.applicationId);
    }

    const vacancies = Math.max(1, Number(j.openingsCount || 1));
    const joined = joinedKeys.size;
    const remainingVacancies = Math.max(0, vacancies - joined);
    const closurePct = Math.min(100, Math.round((joined / vacancies) * 100));
    const statusUpper = String(j.status || 'active').toUpperCase();
    const jobClosureStatus =
      statusUpper === 'CLOSED'
        ? joined >= vacancies
          ? 'Filled & Closed'
          : 'Closed'
        : statusUpper === 'PAUSED'
        ? 'Paused'
        : joined >= vacancies
        ? 'Vacancies Filled'
        : joined > 0
        ? 'Partially Filled'
        : 'Open / Sourcing';

    return {
      jobId: j.id,
      jobCode: j.jobCode || null,
      title: j.position,
      client: j.client,
      status: statusUpper,
      vacancies,
      activePipeline,
      submissions: submissionAppKeys.size,
      selections: selectedKeys.size,
      joined,
      remainingVacancies,
      closurePct,
      jobClosureStatus,
    };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 5: CLIENT PERFORMANCE
  // ─────────────────────────────────────────────────────────────────────────────
  const clientPerfMap = new Map<
    string,
    {
      clientId: string | null;
      name: string;
      activeJobs: number;
      totalJobs: number;
      submissionIds: Set<string>;
      selectionIds: Set<string>;
      joinedIds: Set<string>;
      pendingResponses: number;
      delayedResponses: number;
      responseDelayHours: number[];
    }
  >();

  const ensureClientBucket = (cId: string | null, cName: string) => {
    const key = cId || `name:${cName.toLowerCase().trim()}`;
    let b = clientPerfMap.get(key);
    if (!b) {
      b = {
        clientId: cId,
        name: cName,
        activeJobs: 0,
        totalJobs: 0,
        submissionIds: new Set(),
        selectionIds: new Set(),
        joinedIds: new Set(),
        pendingResponses: 0,
        delayedResponses: 0,
        responseDelayHours: [],
      };
      clientPerfMap.set(key, b);
    }
    return b;
  };

  for (const j of filteredJobs) {
    const cRec = j.clientId ? clientMap.get(j.clientId) : clientByName.get((j.client || '').toLowerCase().trim());
    const bucket = ensureClientBucket(cRec?.id || null, cRec?.name || j.client || 'Direct Client');
    bucket.totalJobs += 1;
    if (['ACTIVE', 'PUBLISHED'].includes(String(j.status || 'active').toUpperCase())) {
      bucket.activeJobs += 1;
    }
  }

  for (const s of filteredSubmissions) {
    const j = s.jobId ? jobMap.get(s.jobId) : null;
    const cRec = s.clientId
      ? clientMap.get(s.clientId)
      : j?.clientId
      ? clientMap.get(j.clientId)
      : clientByName.get((s.clientName || '').toLowerCase().trim());
    const bucket = ensureClientBucket(cRec?.id || null, cRec?.name || s.clientName || 'Client');
    bucket.submissionIds.add(s.applicationId || s.id);

    const fbs = feedbacksBySubmission.get(s.id) || [];
    if (fbs.length > 0) {
      const firstFb = fbs[fbs.length - 1];
      const hrs = Math.max(0, (new Date(firstFb.createdAt).getTime() - new Date(s.submittedAt).getTime()) / 3_600_000);
      if (Number.isFinite(hrs)) bucket.responseDelayHours.push(hrs);
    } else if (['SUBMITTED', 'CLIENT_REVIEW'].includes(String(s.status || '').toUpperCase())) {
      bucket.pendingResponses += 1;
      const waitHrs = (now.getTime() - new Date(s.submittedAt).getTime()) / 3_600_000;
      if (waitHrs >= 48) bucket.delayedResponses += 1;
    }
  }

  for (const a of filteredApplications) {
    const j = jobMap.get(a.job_id);
    if (!j) continue;
    const cRec = j.clientId ? clientMap.get(j.clientId) : clientByName.get((j.client || '').toLowerCase().trim());
    const bucket = ensureClientBucket(cRec?.id || null, cRec?.name || j.client || 'Client');
    const st = mapToFunnelStage(a.currentStage || a.stage);
    const r = FUNNEL_RANK.get(st);
    const offer = offerByAppId.get(a.id);

    if (a.submittedAt || (r !== undefined && r >= (FUNNEL_RANK.get(ApplicationStage.SUBMITTED_TO_CLIENT) ?? 4))) {
      bucket.submissionIds.add(a.id);
    }
    if ((r !== undefined && r >= (FUNNEL_RANK.get(ApplicationStage.SELECTED) ?? 7)) || offer?.offerStatus === OfferStatus.ACCEPTED || offer?.offerStatus === OfferStatus.JOINED) {
      bucket.selectionIds.add(a.id);
    }
    if (st === ApplicationStage.JOINED || offer?.offerStatus === OfferStatus.JOINED) {
      bucket.joinedIds.add(a.id);
    }
  }

  const clientPerformance = Array.from(clientPerfMap.values())
    .map((b) => {
      const subsCount = b.submissionIds.size;
      const selCount = b.selectionIds.size;
      const joinCount = b.joinedIds.size;
      const avgResponseDelayHours =
        b.responseDelayHours.length > 0
          ? Math.round((b.responseDelayHours.reduce((acc, v) => acc + v, 0) / b.responseDelayHours.length) * 10) / 10
          : null;
      return {
        clientId: b.clientId,
        name: b.name,
        activeJobs: b.activeJobs,
        totalJobs: b.totalJobs,
        submissions: subsCount,
        selections: selCount,
        joined: joinCount,
        pendingResponses: b.pendingResponses,
        delayedResponses: b.delayedResponses,
        avgResponseDelayHours,
        submissionToSelectionPct: pct(selCount, subsCount),
        selectionToJoinPct: pct(joinCount, selCount),
        overallConversionPct: pct(joinCount, subsCount),
      };
    })
    .sort((a, b) => b.submissions - a.submissions || b.activeJobs - a.activeJobs);

  // ─────────────────────────────────────────────────────────────────────────────
  // SECTION 6: PLACEMENT OUTCOMES
  // ─────────────────────────────────────────────────────────────────────────────
  const joinedAppIds = new Set<string>(
    filteredOffers.filter((o) => o.offerStatus === OfferStatus.JOINED).map((o) => o.applicationId)
  );
  for (const a of filteredApplications) {
    if (mapToFunnelStage(a.currentStage || a.stage) === ApplicationStage.JOINED) {
      joinedAppIds.add(a.id);
    }
  }

  const offersCount = filteredOffers.length;
  const extendedOffers = filteredOffers.filter((o) => o.offerStatus === OfferStatus.EXTENDED).length;
  const acceptedAwaitingJoin = filteredOffers.filter((o) => o.offerStatus === OfferStatus.ACCEPTED).length;
  const acceptedTotal = filteredOffers.filter(
    (o) => o.offerStatus === OfferStatus.ACCEPTED || o.offerStatus === OfferStatus.JOINED
  ).length;
  const declinedOffers = filteredOffers.filter(
    (o) => o.offerStatus === OfferStatus.DECLINED || o.offerStatus === OfferStatus.WITHDRAWN
  ).length;
  const noShowCount = filteredOffers.filter((o) => o.offerStatus === OfferStatus.NO_SHOW).length;
  const offerDropoutCount = filteredOffers.filter((o) => o.offerStatus === OfferStatus.DROPPED).length;
  const appDroppedCount = filteredApplications.filter(
    (a) => mapToFunnelStage(a.currentStage || a.stage) === ApplicationStage.DROPPED && !offerByAppId.has(a.id)
  ).length;
  const totalDropouts = noShowCount + offerDropoutCount + appDroppedCount;

  const replacementRequestedCount = filteredOffers.filter((o) => o.replacementStatus === 'REPLACEMENT_REQUESTED').length;
  const activeReplacementsCount = filteredOffers.filter(
    (o) =>
      o.replacementStatus === 'ACTIVE' &&
      Boolean(o.replacementEndDate && new Date(o.replacementEndDate).getTime() >= now.getTime())
  ).length;
  const replacedCount = filteredOffers.filter((o) => o.replacementStatus === 'REPLACED').length;
  const replacementCasesTotal = filteredOffers.filter((o) =>
    ['ACTIVE', 'REPLACEMENT_REQUESTED', 'REPLACED', 'COMPLETED'].includes(String(o.replacementStatus || '').toUpperCase())
  ).length;

  const nonDraftOffers = Math.max(0, offersCount - filteredOffers.filter((o) => o.offerStatus === OfferStatus.DRAFT).length);

  const placementOutcomes = {
    offers: offersCount,
    extendedOffers,
    acceptedOffers: acceptedTotal,
    acceptedAwaitingJoin,
    declinedOffers,
    offerAcceptanceRatePct: pct(acceptedTotal, nonDraftOffers),
    joinedCandidates: joinedAppIds.size,
    dropouts: totalDropouts,
    noShows: noShowCount,
    postOfferDropouts: offerDropoutCount + appDroppedCount,
    replacementCases: replacementCasesTotal,
    activeReplacements: activeReplacementsCount,
    replacementRequested: replacementRequestedCount,
    replacedCount,
    invoicesRaised: filteredOffers.filter((o) => o.invoiceStatus === 'RAISED').length,
    invoicesPaid: filteredOffers.filter((o) => o.invoiceStatus === 'PAID').length,
  };

  // Distinct Teams lookup
  const teams = Array.from(
    new Set(users.map((u) => String(u.team || 'General').trim()).filter(Boolean))
  ).sort();

  // Preserve Legacy Executive KPIs compatibility fields for /dashboard/summary consumers
  const validScores = filteredEvaluations
    .map((e) => e.atsScore ?? e.score)
    .filter((s): s is number => typeof s === 'number' && Number.isFinite(s) && s > 0);
  const avgMatchScore =
    validScores.length > 0 ? Math.round((validScores.reduce((acc, v) => acc + v, 0) / validScores.length) * 10) / 10 : null;

  return {
    generatedAt: now.toISOString(),
    dateRange: {
      preset: rawFilters.misPeriod || rawFilters.datePreset || 'all',
      label: dateWindow.presetLabel,
      from: dateWindow.start ? dateWindow.start.toISOString() : null,
      to: dateWindow.end ? dateWindow.end.toISOString() : null,
    },
    isManagerOrAdmin,
    formulas: METRIC_FORMULAS,
    todaysWork,
    recruitmentFunnel: {
      totalApplications: funnelTotalApps,
      rejectedCount,
      droppedCount,
      stages: recruitmentFunnelStages,
    },
    recruiterPerformance,
    jobPerformance,
    clientPerformance,
    placementOutcomes,
    filterOptions: {
      recruiters: users.map((u) => ({
        id: u.id,
        name: u.name || u.email,
        email: u.email,
        team: u.team || 'General',
        role: u.role,
      })),
      teams,
      clients: clients.map((c) => ({ id: c.id, name: c.name, clientCode: c.clientCode })),
      jobs: jobs.map((j) => ({
        id: j.id,
        jobCode: j.jobCode,
        title: j.position,
        client: j.client,
        clientId: j.clientId,
        status: j.status,
      })),
    },
    legacySummary: {
      totalEvaluations: filteredEvaluations.length,
      avgMatchScore,
    },
  };
}

function csvCell(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvRow(cells: unknown[]): string {
  return cells.map(csvCell).join(',');
}

export async function generateMisCsvExport(
  caller: AnalyticsCaller,
  filters: AnalyticsFilterInput & { period: 'daily' | 'weekly' | 'monthly' }
): Promise<{ fileName: string; csv: string; data: Awaited<ReturnType<typeof buildHireIqAnalytics>> }> {
  const data = await buildHireIqAnalytics(caller, {
    ...filters,
    misPeriod: filters.period,
  });

  const lines: string[] = [];
  lines.push(csvRow(['HireIQ ATS MIS Report', data.dateRange.label, `Generated: ${data.generatedAt}`]));
  lines.push('');

  // Section 1: Today's Work
  lines.push(csvRow(['=== SECTION 1: TODAYS WORK ===']));
  lines.push(csvRow(['Metric', 'Count', 'Formula']));
  lines.push(csvRow(['CVs Awaiting Review', data.todaysWork.cvsAwaitingReview, METRIC_FORMULAS.cvsAwaitingReview]));
  lines.push(csvRow(['Pending Tasks', data.todaysWork.pendingTasks, METRIC_FORMULAS.pendingTasks]));
  lines.push(csvRow(['Client Responses Due', data.todaysWork.clientResponsesDue, METRIC_FORMULAS.clientResponsesDue]));
  lines.push(csvRow(['Overdue Actions (Total)', data.todaysWork.overdueActions, METRIC_FORMULAS.overdueActions]));
  lines.push('');

  // Section 2: Recruitment Funnel
  lines.push(csvRow(['=== SECTION 2: RECRUITMENT FUNNEL ===']));
  lines.push(csvRow(['Stage', 'Current Apps', 'Cumulative Reached', 'Step Conversion %', 'Overall Conversion %', 'Avg Pending Days', 'Max Pending Days', 'SLA Days']));
  for (const s of data.recruitmentFunnel.stages) {
    lines.push(
      csvRow([
        s.stage,
        s.count,
        s.cumulativeReached,
        `${s.stepConversionPct}%`,
        `${s.overallConversionPct}%`,
        s.avgPendingDays,
        s.maxPendingDays,
        s.slaDays,
      ])
    );
  }
  lines.push(csvRow(['Rejected', data.recruitmentFunnel.rejectedCount]));
  lines.push(csvRow(['Dropped / Withdrawn / On Hold', data.recruitmentFunnel.droppedCount]));
  lines.push('');

  // Section 3: Recruiter Performance
  lines.push(csvRow(['=== SECTION 3: RECRUITER PERFORMANCE ===']));
  lines.push(csvRow(['Recruiter', 'Email', 'Team', 'Evaluated', 'Shortlisted', 'Submitted', 'Selected', 'Joined', 'Submit->Select %', 'Select->Join %']));
  for (const r of data.recruiterPerformance) {
    lines.push(
      csvRow([
        r.name,
        r.email,
        r.team,
        r.evaluated,
        r.shortlisted,
        r.submitted,
        r.selected,
        r.joined,
        `${r.submitToSelectPct}%`,
        `${r.selectToJoinPct}%`,
      ])
    );
  }
  lines.push('');

  // Section 4: Job Performance
  lines.push(csvRow(['=== SECTION 4: JOB PERFORMANCE ===']));
  lines.push(csvRow(['Job Code', 'Position', 'Client', 'Status', 'Vacancies', 'Active Pipeline', 'Submissions', 'Selections', 'Joined', 'Closure %', 'Closure Status']));
  for (const j of data.jobPerformance) {
    lines.push(
      csvRow([
        j.jobCode || j.jobId,
        j.title,
        j.client,
        j.status,
        j.vacancies,
        j.activePipeline,
        j.submissions,
        j.selections,
        j.joined,
        `${j.closurePct}%`,
        j.jobClosureStatus,
      ])
    );
  }
  lines.push('');

  // Section 5: Client Performance
  lines.push(csvRow(['=== SECTION 5: CLIENT PERFORMANCE ===']));
  lines.push(csvRow(['Client', 'Active Jobs', 'Total Jobs', 'Submissions', 'Selections', 'Joined', 'Pending Responses', 'Delayed (>48h)', 'Avg Response Delay (Hours)', 'Sub->Select %', 'Select->Join %', 'Overall Conversion %']));
  for (const c of data.clientPerformance) {
    lines.push(
      csvRow([
        c.name,
        c.activeJobs,
        c.totalJobs,
        c.submissions,
        c.selections,
        c.joined,
        c.pendingResponses,
        c.delayedResponses,
        c.avgResponseDelayHours !== null ? c.avgResponseDelayHours : 'N/A',
        `${c.submissionToSelectionPct}%`,
        `${c.selectionToJoinPct}%`,
        `${c.overallConversionPct}%`,
      ])
    );
  }
  lines.push('');

  // Section 6: Placement Outcomes
  lines.push(csvRow(['=== SECTION 6: PLACEMENT OUTCOMES ===']));
  lines.push(csvRow(['Metric', 'Value']));
  lines.push(csvRow(['Total Offers', data.placementOutcomes.offers]));
  lines.push(csvRow(['Extended Offers', data.placementOutcomes.extendedOffers]));
  lines.push(csvRow(['Accepted Offers', data.placementOutcomes.acceptedOffers]));
  lines.push(csvRow(['Declined / Withdrawn Offers', data.placementOutcomes.declinedOffers]));
  lines.push(csvRow(['Offer Acceptance Rate %', `${data.placementOutcomes.offerAcceptanceRatePct}%`]));
  lines.push(csvRow(['Joined Candidates', data.placementOutcomes.joinedCandidates]));
  lines.push(csvRow(['Dropouts (No-Show + Dropout)', data.placementOutcomes.dropouts]));
  lines.push(csvRow(['Replacement Cases (Total)', data.placementOutcomes.replacementCases]));
  lines.push(csvRow(['Active Replacements', data.placementOutcomes.activeReplacements]));
  lines.push(csvRow(['Replacement Requested', data.placementOutcomes.replacementRequested]));
  lines.push(csvRow(['Invoices Raised / Paid', `${data.placementOutcomes.invoicesRaised} / ${data.placementOutcomes.invoicesPaid}`]));

  const dateTag = new Date().toISOString().slice(0, 10);
  const fileName = `HireIQ_MIS_${filters.period.toUpperCase()}_${dateTag}.csv`;
  return { fileName, csv: lines.join('\r\n'), data };
}
