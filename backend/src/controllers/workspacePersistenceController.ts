import { Response } from 'express';
import { ApplicationStage } from '@prisma/client';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';
import { isUuid, isSameOrg as isSameLogicalOrg, buildOrgFilter, resolveAuditOrgId } from '../utils/orgUtils';
import { withIdentityLock } from '../services/candidateLifecycleService';
import { triggerTaskForStageTransition } from '../services/taskService';
import {
  ACTIVE_RECORD_FILTER,
  buildCandidateScopeWhere,
  maskEmailAddress,
  maskPhoneNumber,
  resolveAccessScope,
  userHasPermission,
} from '../services/rbacService';

const isSuperAdminUser = (user?: AuthRequest['user']): boolean => {
  if (!user) return false;
  return String(user.role || '').toUpperCase().trim() === 'SUPER_ADMIN';
};

const isAdminUser = (user?: AuthRequest['user']): boolean => {
  if (!user) return false;
  const role = String(user.role || '').toUpperCase().trim();
  return isSuperAdminUser(user) || ['CLIENT_ADMIN', 'ADMIN'].includes(role);
};

const getCallerOrgId = (user?: AuthRequest['user']): string => {
  return String(user?.organizationId || 'org-tasknera').trim() || 'org-tasknera';
};

const resolveAuditFkOrgId = async (logicalOrgId?: string | null): Promise<string | null> => {
  return resolveAuditOrgId(prisma, logicalOrgId);
};

/**
 * Upserts a JSON state document inside PostgreSQL audit_logs keyed by (targetType, targetId, logicalOrgId).
 */
async function upsertScopedJsonState(params: {
  targetType: string;
  targetId: string;
  action: string;
  user: AuthRequest['user'];
  payload: Record<string, any>;
  logicalOrgId?: string;
}): Promise<any> {
  return withIdentityLock([`state:${params.targetType}:${params.targetId}`], async () => {
    const logicalOrgId = params.logicalOrgId || getCallerOrgId(params.user);
    const fkOrgId = await resolveAuditFkOrgId(logicalOrgId);
    const userId = isUuid(params.user?.userId) ? params.user!.userId : null;

    const existingLogs = await prisma.auditLog.findMany({
      where: {
        targetType: params.targetType,
        targetId: params.targetId,
      },
      orderBy: { createdAt: 'desc' },
    });

    const existingForOrg = existingLogs.find((log) => {
      const detailsOrg = (log.details as any)?.logicalOrgId || log.organizationId;
      return isSameLogicalOrg(detailsOrg, logicalOrgId);
    });

    const detailsPayload = {
      ...params.payload,
      logicalOrgId,
      updatedAt: new Date().toISOString(),
    };

    if (existingForOrg) {
      return prisma.auditLog.update({
        where: { id: existingForOrg.id },
        data: {
          action: params.action,
          userId,
          organizationId: fkOrgId,
          details: detailsPayload as any,
        },
      });
    }

    return prisma.auditLog.create({
      data: {
        organizationId: fkOrgId,
        userId,
        action: params.action,
        targetType: params.targetType,
        targetId: params.targetId,
        details: detailsPayload as any,
      },
    });
  });
}

async function listScopedJsonStates(
  targetType: string,
  user?: AuthRequest['user'],
  options?: { take?: number }
): Promise<any[]> {
  const isSuper = isSuperAdminUser(user);
  const callerOrg = getCallerOrgId(user);

  const logs = await prisma.auditLog.findMany({
    where: {
      targetType,
      ...(!isSuper
        ? {
            OR: [
              { organizationId: buildOrgFilter(callerOrg) },
              { organizationId: null },
            ],
          }
        : {}),
    },
    ...(options?.take ? { take: options.take } : {}),
    orderBy: { createdAt: 'desc' },
  });

  return logs.filter((log) => {
    if (isSuper) return true;
    const detailsOrg = (log.details as any)?.logicalOrgId || log.organizationId;
    return isSameLogicalOrg(detailsOrg, callerOrg);
  });
}

const mapStageToDbStage = (uiStage?: string): string => {
  const s = String(uiStage || '').toLowerCase().trim();
  if (s === 'joined' || s.includes('join')) return 'JOINED';
  if (s === 'offered' || s.includes('offer')) return 'OFFERED';
  if (s.includes('select')) return 'SELECTED';
  if (s.includes('round 3') || s.includes('round_3')) return 'INTERVIEW_ROUND_3';
  if (s.includes('round 2') || s.includes('round_2')) return 'INTERVIEW_ROUND_2';
  if (s.includes('round 1') || s.includes('round_1') || s.includes('interview')) return 'INTERVIEW_ROUND_1';
  if (s.includes('client review') || s.includes('client_review')) return 'CLIENT_REVIEW';
  if (s.includes('submitted')) return 'SUBMITTED_TO_CLIENT';
  if (s.includes('shortlist')) return 'SHORTLISTED';
  return 'SCREENING';
};

const mapStageToAppStage = (uiStage?: string): ApplicationStage => {
  const s = String(uiStage || '').toLowerCase().trim();
  if (s === 'joined' || s.includes('join')) return ApplicationStage.JOINED;
  if (s === 'offered' || s.includes('offer')) return ApplicationStage.OFFERED;
  if (s.includes('select')) return ApplicationStage.SELECTED;
  if (s.includes('round 3') || s.includes('round_3')) return ApplicationStage.INTERVIEW_IN_PROGRESS;
  if (s.includes('round 2') || s.includes('round_2')) return ApplicationStage.ROUND_2;
  if (s.includes('round 1') || s.includes('round_1') || s.includes('interview')) return ApplicationStage.ROUND_1;
  if (s.includes('client review') || s.includes('client_review')) return ApplicationStage.CLIENT_REVIEW;
  if (s.includes('submitted')) return ApplicationStage.SUBMITTED_TO_CLIENT;
  if (s.includes('shortlist')) return ApplicationStage.SHORTLISTED;
  return ApplicationStage.SCREENING;
};

const DUMMY_PIPELINE_IDS = new Set([
  'meera-iyer',
  'arjun-deshpande',
  'karthik-subramanian',
  'priya-raman',
  'michael-chen',
  'ananya-bose',
  'rahul-menon',
  'sarah-mitchell',
  'elena-petrova',
  'daniel-okafor',
  'jennifer-lopez',
  'cand-1',
  'cand-2',
  'cand-3',
  'cand-4',
  'cand-5',
  'cand-6',
]);

const DUMMY_PIPELINE_NAMES = new Set([
  'meera iyer',
  'arjun deshpande',
  'karthik subramanian',
  'priya raman',
  'michael chen',
  'ananya bose',
  'rahul menon',
  'sarah mitchell',
  'elena petrova',
  'daniel okafor',
  'jennifer lopez',
]);

const isDummyPipelineRecord = (id?: string | null, name?: string | null): boolean => {
  const cid = String(id || '').trim().toLowerCase();
  const cname = String(name || '').trim().toLowerCase();
  return DUMMY_PIPELINE_IDS.has(cid) || DUMMY_PIPELINE_NAMES.has(cname);
};

const mapDbStageToUiStage = (dbStage?: string | null, _score?: number | null): string => {
  const s = String(dbStage || '').toUpperCase().trim();
  if (s.includes('JOIN')) return 'Joined';
  if (s.includes('SELECT') || s.includes('OFFER')) return 'Selected';
  if (s.includes('ROUND_3') || s.includes('ROUND 3')) return 'Round 3';
  if (s.includes('ROUND_2') || s.includes('ROUND 2')) return 'Round 2';
  if (s.includes('ROUND_1') || s.includes('ROUND 1') || s.includes('INTERVIEW') || s === 'SENT_FOR_INTERVIEW' || s.includes('RECRUITER_SCREEN')) return 'Round 1';
  if (s.includes('SHORTLIST') || s.includes('SUBMITTED') || s.includes('CLIENT_REVIEW')) return 'Shortlisted';
  return 'Screened';
};

const ADVANCED_UI_STAGES = new Set([
  'Shortlisted',
  'Submitted',
  'Submitted to Client',
  'Client Review',
  'Round 1',
  'Round 2',
  'Round 3',
  'Selected',
  'Joined',
]);

const ADVANCED_DB_STAGES = new Set([
  'SHORTLISTED',
  'SUBMITTED_TO_CLIENT',
  'CLIENT_REVIEW',
  'INTERVIEW_IN_PROGRESS',
  'ROUND_1',
  'ROUND_2',
  'INTERVIEW_ROUND_1',
  'INTERVIEW_ROUND_2',
  'INTERVIEW_ROUND_3',
  'SELECTED',
  'OFFERED',
  'JOINED',
]);

/**
 * Synchronizes a candidate's submission/decision into Recruiter Pipeline persistence
 * (CandidateApplication + AuditLog PIPELINE_CANDIDATE_STATE) so every submitted candidate
 * immediately appears in the Recruiter Pipeline board.
 */
export async function syncCandidateToPipeline(params: {
  candidateId: string;
  jobId?: string | null;
  decision?: 'SUBMIT' | 'REVIEW' | 'REJECT' | string;
  stage?: string;
  organizationId?: string | null;
  user?: AuthRequest['user'];
  candidateData?: Record<string, any>;
}): Promise<void> {
  const candidateId = String(params.candidateId || '').trim();
  if (!candidateId) return;

  const decisionUpper = String(params.decision || 'SUBMIT').trim().toUpperCase();
  const normalizedDecision =
    decisionUpper === 'ACCEPT' || decisionUpper === 'SUBMIT'
      ? 'SUBMIT'
      : decisionUpper === 'DO NOT SUBMIT' || decisionUpper === 'REJECT'
      ? 'REJECT'
      : 'REVIEW';

  let logicalOrgId = params.organizationId || getCallerOrgId(params.user);
  const rawJobId = String(params.jobId || '').trim();
  let targetJobId = isUuid(rawJobId) ? rawJobId : '';

  if (isUuid(candidateId)) {
    const dbCand = await prisma.candidate
      .findUnique({
        where: { id: candidateId },
        select: { id: true, organizationId: true, job_id: true },
      })
      .catch(() => null);
    if (dbCand?.organizationId) logicalOrgId = dbCand.organizationId;
    if (!targetJobId && dbCand?.job_id && isUuid(dbCand.job_id)) {
      targetJobId = dbCand.job_id;
    }
  }

  // Check existing pipeline state so we preserve advanced stages and dossier metadata
  const existingLogs = await prisma.auditLog
    .findMany({
      where: {
        targetType: 'PIPELINE_CANDIDATE_STATE',
        targetId: candidateId,
      },
      orderBy: { createdAt: 'desc' },
    })
    .catch(() => []);

  const existingForOrg = existingLogs.find((log) => {
    const detailsOrg = (log.details as any)?.logicalOrgId || log.organizationId;
    return isSameLogicalOrg(detailsOrg, logicalOrgId);
  });
  const existingState = (existingForOrg?.details && typeof existingForOrg.details === 'object'
    ? existingForOrg.details
    : {}) as Record<string, any>;

  const wasMovedByAdmin = Boolean(
    existingState.movedByAdmin === true ||
      (existingForOrg?.action === 'PIPELINE_UPDATED' && existingState.movedByAdmin !== false)
  );

  // Never regress an application that already moved past Screened (e.g. Shortlisted / Submitted / Interview / Selected).
  const existingAppStageRecord =
    isUuid(candidateId) && isUuid(targetJobId)
      ? await prisma.candidateApplication
          .findUnique({
            where: { job_id_candidate_id: { job_id: targetJobId, candidate_id: candidateId } },
            select: { currentStage: true, stage: true },
          })
          .catch(() => null)
      : null;
  const existingAppRawStage = String(
    existingAppStageRecord?.currentStage || existingAppStageRecord?.stage || ''
  ).toUpperCase().trim();

  let nextStage = 'Screened';
  if (
    wasMovedByAdmin &&
    ADVANCED_UI_STAGES.has(String(existingState.stage || ''))
  ) {
    nextStage = mapDbStageToUiStage(mapStageToDbStage(String(existingState.stage)));
  } else if (ADVANCED_DB_STAGES.has(existingAppRawStage)) {
    nextStage = mapDbStageToUiStage(existingAppRawStage);
  }

  const dbStage = mapStageToDbStage(nextStage);
  if (isUuid(candidateId) && isUuid(targetJobId)) {
    const keepExistingStage = ADVANCED_DB_STAGES.has(existingAppRawStage);
    await prisma.candidateApplication
      .upsert({
        where: { job_id_candidate_id: { job_id: targetJobId, candidate_id: candidateId } },
        update: {
          ...(!keepExistingStage ? { stage: dbStage } : {}),
          status: normalizedDecision === 'REJECT' ? 'rejected' : 'active',
        },
        create: {
          job_id: targetJobId,
          candidate_id: candidateId,
          currentStage: mapStageToAppStage(nextStage),
          stage: dbStage,
          status: normalizedDecision === 'REJECT' ? 'rejected' : 'active',
        },
      })
      .catch(() => null);
  }

  const extra = params.candidateData || {};
  await upsertScopedJsonState({
    targetType: 'PIPELINE_CANDIDATE_STATE',
    targetId: candidateId,
    action: normalizedDecision === 'SUBMIT' ? 'CANDIDATE_SUBMITTED_TO_PIPELINE' : 'CANDIDATE_PIPELINE_SYNCED',
    user: params.user,
    logicalOrgId,
    payload: {
      ...existingState,
      ...extra,
      candidateId,
      requisitionId: targetJobId || rawJobId || existingState.requisitionId || 'other',
      decision: normalizedDecision,
      stage: nextStage,
      movedByAdmin: wasMovedByAdmin,
      ...(normalizedDecision === 'SUBMIT'
        ? {
            candidateStatus: existingState.candidateStatus || 'Submitted',
            screeningStatus: 'Screened',
          }
        : {}),
    },
  });
}

// ── 1. PIPELINE PERSISTENCE (/api/pipeline/*) ─────────────────────────────────

export const getPipelineCandidatesController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const isSuper = isSuperAdminUser(req.user);
    const callerOrg = getCallerOrgId(req.user);
    const [scope, canViewPii] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
    ]);
    const scopedIds = Array.from(scope.teamUserIds).filter(isUuid);

    const jobWhere: any = { AND: [ACTIVE_RECORD_FILTER] };
    const candWhere: any = { AND: [ACTIVE_RECORD_FILTER] };
    if (!isSuper) {
      jobWhere.organizationId = buildOrgFilter(callerOrg);
      candWhere.organizationId = buildOrgFilter(callerOrg);
      if (!scope.isAdmin) {
        if (scope.isRecruiter) {
          jobWhere.AND.push({
            OR: [
              { created_by: scope.userId },
              { ownerId: scope.userId },
              { recruiters: { some: { userId: scope.userId, isActive: true } } },
            ],
          });
        } else if (scopedIds.length > 0) {
          jobWhere.AND.push({
            OR: [
              { created_by: { in: scopedIds } },
              { ownerId: { in: scopedIds } },
              { recruiters: { some: { userId: { in: scopedIds }, isActive: true } } },
              { user: { role: { in: ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN'] } } },
            ],
          });
        }
        const candScope = buildCandidateScopeWhere(scope);
        if (candScope) candWhere.AND.push(candScope);
      }
    }

    const [jobs, pipelineLogs, interviewLogs, outcomeLogs, submissionDetailLogs] = await Promise.all([
      prisma.job.findMany({
        where: jobWhere,
        orderBy: { created_at: 'desc' },
        select: { id: true, jobCode: true, position: true, client: true, clientId: true, organizationId: true },
      }),
      listScopedJsonStates('PIPELINE_CANDIDATE_STATE', req.user),
      listScopedJsonStates('INTERVIEW_ENTRY', req.user),
      listScopedJsonStates('INTERVIEW_OUTCOME', req.user),
      listScopedJsonStates('CANDIDATE_SUBMISSION_DETAILS', req.user),
    ]);

    const pipelineLogCandIds = new Set<string>();
    for (const log of pipelineLogs) {
      const d = (log.details || {}) as any;
      const rawKey = String(d.candidateId || log.targetId || '').trim();
      const key = rawKey.includes('::') ? rawKey.split('::')[0] : rawKey;
      if (isUuid(key)) pipelineLogCandIds.add(key);
    }
    for (const log of submissionDetailLogs) {
      const d = (log.details || {}) as any;
      const key = String(d.candidateId || '').trim();
      if (isUuid(key)) pipelineLogCandIds.add(key);
    }

    candWhere.AND.push({
      OR: [
        { applications: { some: { AND: [ACTIVE_RECORD_FILTER], status: { not: 'archived_orphan' } } } },
        { evaluations: { some: { decision: { in: ['SUBMIT', 'ACCEPT'] } } } },
        ...(pipelineLogCandIds.size > 0 ? [{ id: { in: Array.from(pipelineLogCandIds) } }] : []),
      ],
    });

    const candidates = await prisma.candidate.findMany({
      where: candWhere,
      take: 2000,
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        job_id: true,
        organizationId: true,
        name: true,
        email: true,
        phone: true,
        location: true,
        total_experience: true,
        current_title: true,
        resume_file_url: true,
        created_by: true,
        created_at: true,
        user: { select: { id: true, name: true, email: true, role: true } },
        skills: { select: { skill: true } },
        applications: {
          where: { AND: [ACTIVE_RECORD_FILTER, { status: { not: 'archived_orphan' } }] },
          orderBy: { updated_at: 'desc' },
          take: 25,
          select: {
            id: true,
            job_id: true,
            currentStage: true,
            stage: true,
            outcome: true,
            status: true,
            match_score: true,
            created_at: true,
            updated_at: true,
            submittedAt: true,
          },
        },
        evaluations: {
          orderBy: { createdAt: 'desc' },
          take: 25,
          select: { jobId: true, atsScore: true, score: true, decision: true },
        },
        hiringActivities: {
          orderBy: { createdAt: 'desc' },
          take: 15,
          select: { id: true, jobId: true, status: true, interviewRound: true, feedback: true, createdAt: true },
        },
      },
    });

    const jobById = new Map(jobs.map((j) => [j.id, j]));
    const pipelineStateByCand = new Map<string, any>();
    const pipelineActionByCand = new Map<string, string>();
    const pipelineLogDateByCand = new Map<string, Date>();
    const pipelineStateByCandJob = new Map<string, any>();
    const pipelineActionByCandJob = new Map<string, string>();
    const pipelineLogDateByCandJob = new Map<string, Date>();

    for (const log of pipelineLogs) {
      const d = (log.details || {}) as any;
      const rawTarget = String(log.targetId || '');
      const candKey = String(d.candidateId || (rawTarget.includes('::') ? rawTarget.split('::')[0] : rawTarget) || '').trim();
      const jobKey = String(d.requisitionId || (rawTarget.includes('::') ? rawTarget.split('::')[1] : '') || '').trim();
      if (candKey && !pipelineStateByCand.has(candKey)) {
        pipelineStateByCand.set(candKey, d);
        pipelineActionByCand.set(candKey, String(log.action || ''));
        pipelineLogDateByCand.set(candKey, log.createdAt);
      }
      if (candKey && jobKey && jobKey !== 'other') {
        const pairKey = `${candKey}::${jobKey}`;
        if (!pipelineStateByCandJob.has(pairKey)) {
          pipelineStateByCandJob.set(pairKey, d);
          pipelineActionByCandJob.set(pairKey, String(log.action || ''));
          pipelineLogDateByCandJob.set(pairKey, log.createdAt);
        }
      }
    }

    const submissionByCand = new Map<string, any>();
    const submissionByCandJob = new Map<string, any>();
    for (const log of submissionDetailLogs) {
      const d = (log.details || {}) as any;
      const key = String(d.candidateId || '').trim();
      const jobKey = String(d.jobId || '').trim();
      if (key && !submissionByCand.has(key)) {
        submissionByCand.set(key, d);
      }
      if (key && jobKey) {
        const pairKey = `${key}::${jobKey}`;
        if (!submissionByCandJob.has(pairKey)) {
          submissionByCandJob.set(pairKey, d);
        }
      }
    }

    const includeEvaluated =
      String(req.query.includeEvaluated || '').toLowerCase().trim() === 'true';
    const perApplication =
      String(req.query.perApplication || '').toLowerCase().trim() === 'true';

    const activeStageSet = new Set([
      'SCREENING',
      'AI_SCREENING',
      'RECRUITER_REVIEW',
      'SHORTLISTED',
      'SUBMITTED_TO_CLIENT',
      'CLIENT_REVIEW',
      'INTERVIEW_IN_PROGRESS',
      'ROUND_1',
      'ROUND_2',
      'RECRUITER_SCREEN',
      'INTERVIEW_ROUND_1',
      'INTERVIEW_ROUND_2',
      'INTERVIEW_ROUND_3',
      'SELECTED',
      'OFFERED',
      'JOINED',
      'ON_HOLD',
    ]);

    const formatCandidateItem = (
      c: (typeof candidates)[number],
      app: (typeof candidates)[number]['applications'][number] | null,
      fallbackJobId?: string
    ) => {
      const legacySaved = pipelineStateByCand.get(c.id);
      const legacySub = submissionByCand.get(c.id) || null;
      const resolvedJobId =
        app?.job_id ||
        fallbackJobId ||
        legacySaved?.requisitionId ||
        legacySub?.jobId ||
        c.job_id ||
        'other';

      const pairKey = resolvedJobId && resolvedJobId !== 'other' ? `${c.id}::${resolvedJobId}` : '';
      const exactSaved = pairKey ? pipelineStateByCandJob.get(pairKey) : undefined;
      const savedState =
        exactSaved ||
        (legacySaved && (!legacySaved.requisitionId || legacySaved.requisitionId === resolvedJobId || legacySaved.requisitionId === 'other')
          ? legacySaved
          : {});
      const savedAction =
        (pairKey ? pipelineActionByCandJob.get(pairKey) : undefined) ||
        (savedState === legacySaved ? pipelineActionByCand.get(c.id) || '' : '');
      const savedDate =
        (pairKey ? pipelineLogDateByCandJob.get(pairKey) : undefined) ||
        (savedState === legacySaved ? pipelineLogDateByCand.get(c.id) : undefined);

      const subDetails =
        (pairKey ? submissionByCandJob.get(pairKey) : undefined) ||
        (legacySub && (!legacySub.jobId || legacySub.jobId === resolvedJobId) ? legacySub : null);

      const matchedEval =
        (c.evaluations || []).find((e) => e.jobId === resolvedJobId) ||
        (!app ? c.evaluations?.[0] || null : null);

      const evalDecision = String(matchedEval?.decision || '').toUpperCase().trim();
      const appStageUpper = String(app?.currentStage || app?.stage || '').toUpperCase().trim();
      const appStatusUpper = String(app?.status || '').toUpperCase().trim();
      const savedDecision = String(savedState?.decision || '').toUpperCase().trim();

      // Never show explicitly rejected applications/candidates on active pipeline columns
      if (
        evalDecision === 'REJECT' ||
        evalDecision === 'DO NOT SUBMIT' ||
        appStageUpper === 'REJECTED' ||
        appStatusUpper === 'REJECTED' ||
        savedDecision === 'REJECT'
      ) {
        return null;
      }

      const isSubmittedOrInPipeline =
        evalDecision === 'SUBMIT' ||
        savedDecision === 'SUBMIT' ||
        Boolean(savedState?.stage) ||
        Boolean(subDetails) ||
        (includeEvaluated && Boolean(app) && Boolean(matchedEval || c.evaluations?.length)) ||
        activeStageSet.has(appStageUpper);

      if (!isSubmittedOrInPipeline) return null;

      const jobRec = jobById.get(resolvedJobId);
      const rawScore = Number(
        matchedEval?.atsScore ?? matchedEval?.score ?? app?.match_score ?? subDetails?.atsScore ?? savedState.score ?? 0
      );
      const score = Number.isFinite(rawScore) ? Math.round(rawScore) : 0;

      const isAdminMoved = Boolean(
        savedState.movedByAdmin === true ||
          (savedAction === 'PIPELINE_UPDATED' && savedState.movedByAdmin !== false)
      );
      const rawSavedStage = isAdminMoved ? String(savedState.stage || '').trim() : '';
      const auditUpdatedMs = savedState.updatedAt
        ? new Date(savedState.updatedAt).getTime()
        : savedDate?.getTime() || 0;
      const appUpdatedMs = app?.updated_at ? new Date(app.updated_at).getTime() : 0;

      let resolvedUiStage = 'Screened';
      if (ADVANCED_DB_STAGES.has(appStageUpper) && (!rawSavedStage || appUpdatedMs >= auditUpdatedMs)) {
        resolvedUiStage = mapDbStageToUiStage(appStageUpper);
      } else if (rawSavedStage) {
        resolvedUiStage =
          rawSavedStage === 'Screening' || rawSavedStage === 'Sourced'
            ? 'Screened'
            : rawSavedStage === 'Round 1 Phase' || rawSavedStage === 'Recruiter Name' || rawSavedStage === 'Recruiter Screen'
              ? 'Round 1'
              : rawSavedStage === 'Round 2 Phase'
                ? 'Round 2'
                : rawSavedStage === 'Round 3 Phase'
                  ? 'Round 3'
                  : rawSavedStage === 'Offered'
                    ? 'Selected'
                    : ADVANCED_UI_STAGES.has(rawSavedStage)
                      ? mapDbStageToUiStage(mapStageToDbStage(rawSavedStage))
                      : rawSavedStage;
      } else if (ADVANCED_DB_STAGES.has(appStageUpper)) {
        resolvedUiStage = mapDbStageToUiStage(appStageUpper);
      } else if (subDetails) {
        resolvedUiStage = 'Shortlisted';
      }

      const decisionRaw = String(
        savedState.decision || matchedEval?.decision || (subDetails ? 'SUBMIT' : '')
      ).toUpperCase().trim();
      const decision =
        decisionRaw === 'SUBMIT' || decisionRaw === 'ACCEPT'
          ? 'SUBMIT'
          : decisionRaw === 'DO NOT SUBMIT' || decisionRaw === 'REJECT'
          ? 'DO NOT SUBMIT'
          : 'REVIEW';

      const jobActivities = (c.hiringActivities || []).filter(
        (a) => !resolvedJobId || resolvedJobId === 'other' || !a.jobId || a.jobId === resolvedJobId
      );

      return {
        ...savedState,
        id: c.id,
        applicationId: app?.id || undefined,
        name: subDetails?.name || c.name || savedState.name || 'Candidate',
        role: isAdminMoved && savedState.role
          ? savedState.role
          : (c.current_title || jobRec?.position || subDetails?.jobTitle || savedState.role || ''),
        score,
        stage: resolvedUiStage,
        requisitionId: resolvedJobId,
        requisitionTitle: (isAdminMoved && savedState.requisitionTitle) || jobRec?.position || subDetails?.jobTitle || savedState.requisitionTitle || '',
        clientName: (isAdminMoved && savedState.clientName) || savedState.clientName || subDetails?.clientName || jobRec?.client || '',
        decision,
        recruiterName: savedState.recruiterName || subDetails?.submittedByName || c.user?.name || c.user?.email || '',
        emailId: canViewPii
          ? savedState.emailId || subDetails?.email || c.email || ''
          : maskEmailAddress(savedState.emailId || subDetails?.email || c.email) || '',
        phoneNumber: canViewPii
          ? savedState.phoneNumber || subDetails?.contactNumber || c.phone || ''
          : maskPhoneNumber(savedState.phoneNumber || subDetails?.contactNumber || c.phone) || '',
        currentLocation: savedState.currentLocation || subDetails?.currentLocation || c.location || '',
        currentDesignation: savedState.currentDesignation || c.current_title || '',
        totalWorkExperience: savedState.totalWorkExperience || subDetails?.experience || c.total_experience || '',
        currentCtc: canViewPii
          ? savedState.currentCtc || subDetails?.currentCtc || ''
          : savedState.currentCtc || subDetails?.currentCtc
          ? 'Restricted (RBAC)'
          : '',
        sensitiveDataMasked: !canViewPii,
        cvLink: savedState.cvLink || c.resume_file_url || '',
        skills: Array.isArray(c.skills) ? c.skills.map((s) => s.skill) : [],
        hiringActivities: jobActivities,
        screenedAt: (
          jobActivities?.[jobActivities.length - 1]?.createdAt ||
          app?.submittedAt ||
          app?.created_at ||
          savedDate ||
          c.created_at
        ).toISOString(),
        createdAt: (app?.created_at || c.created_at).toISOString(),
      };
    };

    const formatted: any[] = [];
    for (const c of candidates) {
      if (isDummyPipelineRecord(c.id, c.name)) continue;

      if (perApplication && Array.isArray(c.applications) && c.applications.length > 0) {
        const seenJobs = new Set<string>();
        for (const app of c.applications) {
          if (!app.job_id || seenJobs.has(app.job_id)) continue;
          seenJobs.add(app.job_id);
          const item = formatCandidateItem(c, app, app.job_id);
          if (item) formatted.push(item);
        }
        continue;
      }

      const legacySaved = pipelineStateByCand.get(c.id);
      const legacySub = submissionByCand.get(c.id) || null;
      const fallbackApp = c.applications?.[0] || null;
      const targetReqId = legacySaved?.requisitionId || legacySub?.jobId || fallbackApp?.job_id || c.job_id || 'other';
      const matchedApp = (c.applications || []).find((a) => a.job_id === targetReqId) || fallbackApp;
      const item = formatCandidateItem(c, matchedApp, targetReqId);
      if (item) formatted.push(item);
    }

    const realCandIdSet = new Set(formatted.map((item) => item.id));
    const filteredInterviews = interviewLogs
      .map((l) => l.details as any)
      .filter((d) => d && !isDummyPipelineRecord(d.candidateId, d.candidateName) && (!d.candidateId || realCandIdSet.has(String(d.candidateId))));
    const filteredOutcomes = outcomeLogs
      .map((l) => l.details as any)
      .filter((d) => d && !isDummyPipelineRecord(d.candidateId, d.candidateName) && (!d.candidateId || realCandIdSet.has(String(d.candidateId))));

    res.status(200).json({
      success: true,
      requisitions: jobs.map((j) => ({ id: j.id, label: j.position, client: j.client })),
      candidates: formatted,
      interviews: filteredInterviews,
      outcomes: filteredOutcomes,
    });
  } catch (err: any) {
    console.error('[Pipeline Get Error]', err);
    res.status(500).json({ error: 'Failed to load pipeline candidates from database' });
  }
};

export const savePipelineStageController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    if (!isAdminUser(req.user)) {
      res.status(403).json({ error: 'Only admins can move candidates across recruitment pipeline stages.' });
      return;
    }

    const {
      candidateId,
      requisitionId,
      previousRequisitionId,
      reassignFromPreviousJob,
      stage,
      dossier,
      interviewInfo,
      notes,
      requisitionTitle,
      role,
      clientName,
    } = req.body || {};
    if (!candidateId) {
      res.status(400).json({ error: 'candidateId is required' });
      return;
    }

    const isSuper = isSuperAdminUser(req.user);
    const callerOrg = getCallerOrgId(req.user);

    // Verify ownership in DB if UUID
    let candOrg = callerOrg;
    if (isUuid(candidateId)) {
      const dbCand = await prisma.candidate.findUnique({
        where: { id: candidateId },
        select: { id: true, organizationId: true, job_id: true },
      });
      if (!dbCand) {
        res.status(404).json({ error: 'Candidate not found' });
        return;
      }
      candOrg = dbCand.organizationId || 'org-tasknera';
      if (!isSuper && !isSameLogicalOrg(candOrg, callerOrg)) {
        res.status(403).json({ error: 'Forbidden: Candidate belongs to another organization' });
        return;
      }
    }

    const targetJobId = isUuid(requisitionId) ? requisitionId : undefined;
    const dbStage = mapStageToDbStage(stage);
    const appStage = mapStageToAppStage(stage);
    const stageTimestamp = new Date();

    if (isUuid(candidateId) && targetJobId) {
      await prisma.candidateApplication
        .upsert({
          where: { job_id_candidate_id: { job_id: targetJobId, candidate_id: candidateId } },
          update: {
            currentStage: appStage,
            stage: dbStage,
            stageEnteredAt: stageTimestamp,
            updated_at: stageTimestamp,
            status: 'active',
            ...(appStage === ApplicationStage.SHORTLISTED ? { shortlistedAt: stageTimestamp } : {}),
            ...(appStage === ApplicationStage.SUBMITTED_TO_CLIENT ? { submittedAt: stageTimestamp } : {}),
            ...(appStage === ApplicationStage.OFFERED ? { offeredAt: stageTimestamp } : {}),
            ...(appStage === ApplicationStage.JOINED ? { joinedAt: stageTimestamp } : {}),
          },
          create: {
            job_id: targetJobId,
            candidate_id: candidateId,
            currentStage: appStage,
            stage: dbStage,
            stageEnteredAt: stageTimestamp,
            status: 'active',
            ...(appStage === ApplicationStage.SHORTLISTED ? { shortlistedAt: stageTimestamp } : {}),
            ...(appStage === ApplicationStage.SUBMITTED_TO_CLIENT ? { submittedAt: stageTimestamp } : {}),
            ...(appStage === ApplicationStage.OFFERED ? { offeredAt: stageTimestamp } : {}),
            ...(appStage === ApplicationStage.JOINED ? { joinedAt: stageTimestamp } : {}),
          },
        })
        .catch(() => null);

      const fkOrgId = (await resolveAuditFkOrgId(candOrg)) || 'org-tasknera';
      const prevJobId = isUuid(previousRequisitionId) ? String(previousRequisitionId).trim() : '';
      if (reassignFromPreviousJob === true && prevJobId && prevJobId !== targetJobId) {
        await prisma.candidateApplication
          .updateMany({
            where: {
              job_id: prevJobId,
              candidate_id: candidateId,
              status: { not: 'archived_orphan' },
            },
            data: {
              status: 'archived_orphan',
              updated_at: stageTimestamp,
            },
          })
          .catch(() => null);

        // If a legacy unscoped PIPELINE_CANDIDATE_STATE still points at the replaced job, point it to the new job
        await prisma.auditLog
          .deleteMany({
            where: {
              targetType: 'PIPELINE_CANDIDATE_STATE',
              targetId: `${String(candidateId)}::${prevJobId}`,
            },
          })
          .catch(() => null);
      }

      await prisma.candidateHiringActivity
        .create({
          data: {
            organizationId: fkOrgId,
            jobId: targetJobId,
            candidateId,
            status: dbStage,
            interviewRound: interviewInfo?.round || null,
            interviewDate: interviewInfo?.startAt ? new Date(interviewInfo.startAt) : null,
            interviewerName: interviewInfo?.interviewer || null,
            feedback: notes || dossier?.recruiterRemarks || null,
            updatedBy: req.user.email || req.user.userId,
            updatedByRole: String(req.user.role || 'RECRUITER'),
          },
        })
        .catch(() => null);
    }

    const stateTargetId = targetJobId ? `${String(candidateId)}::${targetJobId}` : String(candidateId);
    const existingPipelineLogs = await prisma.auditLog
      .findMany({
        where: {
          targetType: 'PIPELINE_CANDIDATE_STATE',
          targetId: { in: Array.from(new Set([stateTargetId, String(candidateId)])) },
        },
        orderBy: { createdAt: 'desc' },
      })
      .catch(() => []);
    const existingPipelineLog =
      existingPipelineLogs.find((l) => {
        const detailsOrg = (l.details as any)?.logicalOrgId || l.organizationId;
        const dReq = String((l.details as any)?.requisitionId || '');
        return isSameLogicalOrg(detailsOrg, candOrg) && (!targetJobId || dReq === targetJobId || l.targetId === stateTargetId);
      }) ||
      existingPipelineLogs.find((l) => {
        const detailsOrg = (l.details as any)?.logicalOrgId || l.organizationId;
        return isSameLogicalOrg(detailsOrg, candOrg);
      });
    const existingPipelineDetails = (existingPipelineLog?.details && typeof existingPipelineLog.details === 'object'
      ? existingPipelineLog.details
      : {}) as Record<string, any>;

    const savedLog = await upsertScopedJsonState({
      targetType: 'PIPELINE_CANDIDATE_STATE',
      targetId: stateTargetId,
      action: 'PIPELINE_UPDATED',
      user: req.user,
      logicalOrgId: candOrg,
      payload: {
        ...(existingPipelineDetails.requisitionId === (targetJobId || requisitionId) ? existingPipelineDetails : {}),
        candidateId: String(candidateId),
        requisitionId: targetJobId || requisitionId || existingPipelineDetails.requisitionId || 'other',
        ...(requisitionTitle ? { requisitionTitle: String(requisitionTitle).trim() } : {}),
        ...(role ? { role: String(role).trim() } : {}),
        ...(clientName ? { clientName: String(clientName).trim() } : {}),
        stage: stage === 'Screening' ? 'Screened' : (stage || 'Screened'),
        movedByAdmin: true,
        ...(dossier && typeof dossier === 'object' ? dossier : {}),
        ...(notes !== undefined ? { notes } : {}),
      },
    });

    if (isUuid(candidateId) && targetJobId) {
      await triggerTaskForStageTransition({
        targetStage: dbStage,
        candidateId,
        jobId: targetJobId,
        organizationId: candOrg,
        actor: {
          userId: req.user.userId,
          email: req.user.email,
          role: req.user.role,
          organizationId: candOrg,
        },
      }).catch(() => null);
    }

    res.status(200).json({ success: true, state: savedLog.details });
  } catch (err: any) {
    console.error('[Pipeline Save Error]', err);
    res.status(500).json({ error: 'Failed to save pipeline update' });
  }
};

// ── 2. INTERVIEWS & FEEDBACK PERSISTENCE (/api/interviews/*) ───────────────────

export const getInterviewsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const isSuper = isSuperAdminUser(req.user);
    const isAdmin = isAdminUser(req.user);
    const callerOrg = getCallerOrgId(req.user);
    const callerUserId = req.user.userId;

    const candWhere: any = {};
    if (!isSuper) {
      candWhere.organizationId = callerOrg;
      if (!isAdmin) candWhere.created_by = callerUserId;
    }

    const [interviewLogs, outcomeLogs, activityLogs, candidates, pipelineLogs] = await Promise.all([
      listScopedJsonStates('INTERVIEW_ENTRY', req.user),
      listScopedJsonStates('INTERVIEW_OUTCOME', req.user),
      listScopedJsonStates('INTERVIEW_ACTIVITY', req.user, { take: 25 }),
      prisma.candidate.findMany({
        where: candWhere,
        take: 500,
        orderBy: { created_at: 'desc' },
        select: {
          id: true,
          name: true,
          current_title: true,
          job_id: true,
          job: { select: { id: true, position: true } },
          applications: { orderBy: { updated_at: 'desc' }, take: 1, select: { job_id: true, stage: true, match_score: true } },
          evaluations: { orderBy: { createdAt: 'desc' }, take: 1, select: { atsScore: true, score: true } },
        },
      }),
      listScopedJsonStates('PIPELINE_CANDIDATE_STATE', req.user),
    ]);

    const pipeMap = new Map<string, any>();
    for (const l of pipelineLogs) {
      const d = (l.details || {}) as any;
      if (d.candidateId && !pipeMap.has(d.candidateId)) pipeMap.set(d.candidateId, d);
    }

    const realCandIds = new Set(
      candidates.filter((c) => !isDummyPipelineRecord(c.id, c.name)).map((c) => c.id)
    );
    const queueCandidates = candidates
      .filter((c) => !isDummyPipelineRecord(c.id, c.name))
      .map((c) => {
        const pipe = pipeMap.get(c.id);
        const app = c.applications?.[0];
        const ev = c.evaluations?.[0];
        const score = Math.round(Number(ev?.atsScore ?? ev?.score ?? app?.match_score ?? 0) || 0);
        const stage = pipe?.stage || mapDbStageToUiStage(app?.stage, score);
        return {
          id: c.id,
          name: c.name || 'Candidate',
          role: c.current_title || c.job?.position || '',
          score,
          stage,
          requisitionId: pipe?.requisitionId || app?.job_id || c.job_id || 'other',
        };
      })
      .filter((q) =>
        ['Shortlisted', 'Round 1', 'Round 2', 'Round 3'].includes(q.stage)
      );

    res.status(200).json({
      success: true,
      interviews: interviewLogs
        .map((l) => l.details as any)
        .filter((d) => d && !isDummyPipelineRecord(d.candidateId, d.candidateName) && (!d.candidateId || realCandIds.has(String(d.candidateId)))),
      outcomes: outcomeLogs
        .map((l) => l.details as any)
        .filter((d) => d && !isDummyPipelineRecord(d.candidateId, d.candidateName) && (!d.candidateId || realCandIds.has(String(d.candidateId)))),
      activity: activityLogs
        .map((l) => l.details as any)
        .filter((d) => d && !isDummyPipelineRecord(d.candidateId, d.candidateName))
        .slice(0, 25),
      queueCandidates,
    });
  } catch (err: any) {
    console.error('[Interviews Get Error]', err);
    res.status(500).json({ error: 'Failed to load interviews' });
  }
};

export const saveInterviewController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const body = req.body || {};
    const callerOrg = getCallerOrgId(req.user);
    const isSuper = isSuperAdminUser(req.user);

    if (isUuid(body.candidateId)) {
      const candCheck = await prisma.candidate.findUnique({
        where: { id: body.candidateId },
        select: { organizationId: true },
      }).catch(() => null);
      if (candCheck && !isSuper && !isSameLogicalOrg(candCheck.organizationId, callerOrg)) {
        res.status(403).json({ error: 'Forbidden: Candidate belongs to another organization.' });
        return;
      }
    }
    if (isUuid(body.requisitionId)) {
      const jobCheck = await prisma.job.findUnique({
        where: { id: body.requisitionId },
        select: { organizationId: true },
      }).catch(() => null);
      if (jobCheck && !isSuper && !isSameLogicalOrg(jobCheck.organizationId, callerOrg)) {
        res.status(403).json({ error: 'Forbidden: Requisition belongs to another organization.' });
        return;
      }
    }

    const interviewId = String(body.id || `interview-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const entry = {
      id: interviewId,
      candidateId: body.candidateId ? String(body.candidateId) : undefined,
      candidateName: body.candidateName ? String(body.candidateName) : undefined,
      requisitionId: body.requisitionId ? String(body.requisitionId) : undefined,
      requisitionTitle: body.requisitionTitle ? String(body.requisitionTitle) : undefined,
      clientName: body.clientName ? String(body.clientName) : undefined,
      round: body.round ? String(body.round) : undefined,
      interviewer: body.interviewer ? String(body.interviewer) : undefined,
      interviewerEmail: body.interviewerEmail ? String(body.interviewerEmail) : undefined,
      startAt: body.startAt || undefined,
      endAt: body.endAt || undefined,
      meetingLink: body.meetingLink ? String(body.meetingLink) : undefined,
      location: body.location ? String(body.location) : undefined,
      notes: body.notes ? String(body.notes) : undefined,
      status: body.status || 'scheduled',
      createdBy: req.user.userId,
    };

    await upsertScopedJsonState({
      targetType: 'INTERVIEW_ENTRY',
      targetId: interviewId,
      action: body.id ? 'INTERVIEW_UPDATED' : 'INTERVIEW_SCHEDULED',
      user: req.user,
      payload: entry,
    });

    if (body.activityTitle) {
      await upsertScopedJsonState({
        targetType: 'INTERVIEW_ACTIVITY',
        targetId: `act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        action: 'INTERVIEW_ACTIVITY_LOG',
        user: req.user,
        payload: {
          id: `activity-${Date.now()}`,
          title: body.activityTitle,
          detail: body.activityDetail || `${entry.candidateName || 'Candidate'} • ${entry.round || 'Round 1 Phase'}`,
          at: new Date().toISOString(),
        },
      });
    }

    if (isUuid(body.candidateId) && isUuid(body.requisitionId)) {
      const fkOrgId = (await resolveAuditFkOrgId(getCallerOrgId(req.user))) || 'org-tasknera';
      await prisma.candidateHiringActivity
        .create({
          data: {
            organizationId: fkOrgId,
            jobId: body.requisitionId,
            candidateId: body.candidateId,
            status: 'INTERVIEW_SCHEDULED',
            interviewRound: entry.round || 'Round 1 Phase',
            interviewDate: entry.startAt ? new Date(entry.startAt) : null,
            interviewerName: entry.interviewer || null,
            feedback: entry.notes || null,
            updatedBy: req.user.email || req.user.userId,
            updatedByRole: String(req.user.role || 'RECRUITER'),
          },
        })
        .catch(() => null);
    }

    res.status(201).json({ success: true, interview: entry });
  } catch (err: any) {
    console.error('[Interviews Save Error]', err);
    res.status(500).json({ error: 'Failed to save interview' });
  }
};

export const updateInterviewStatusController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const interviewId = String(req.params.id || '');
    const logs = await listScopedJsonStates('INTERVIEW_ENTRY', req.user);
    const found = logs.find((l) => l.targetId === interviewId);
    if (!found) {
      res.status(404).json({ error: 'Interview not found' });
      return;
    }

    const updated = {
      ...(found.details as any),
      ...req.body,
      id: interviewId,
    };

    await upsertScopedJsonState({
      targetType: 'INTERVIEW_ENTRY',
      targetId: interviewId,
      action: 'INTERVIEW_STATUS_UPDATED',
      user: req.user,
      payload: updated,
    });

    res.status(200).json({ success: true, interview: updated });
  } catch (err: any) {
    console.error('[Interview Status Update Error]', err);
    res.status(500).json({ error: 'Failed to update interview status' });
  }
};

export const saveInterviewFeedbackController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const body = req.body || {};
    const interviewId = String(req.params.id || body.interviewId || body.id || '').trim();
    const outcomeId = String(
      body.id ||
        (body.candidateId && body.round
          ? `${String(body.candidateId).trim()}-${String(body.round).trim()}`
          : `outcome-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    );

    const logs = await listScopedJsonStates('INTERVIEW_ENTRY', req.user);
    const foundInterview = interviewId ? logs.find((l) => l.targetId === interviewId) : undefined;
    const base = (foundInterview?.details || {}) as any;

    const outcomeEntry = {
      ...body,
      id: outcomeId,
      interviewId,
      candidateId: body.candidateId || base.candidateId || '',
      candidateName: body.candidateName || base.candidateName || 'Candidate',
      role: body.role || base.role || 'Position',
      requisitionId: body.requisitionId || base.requisitionId || 'other',
      round: body.round || base.round || 'Round 1',
      interviewer: body.interviewer || base.interviewer || req.user.name || req.user.email || 'Admin',
      when: body.when || new Date().toISOString(),
    };

    await upsertScopedJsonState({
      targetType: 'INTERVIEW_OUTCOME',
      targetId: outcomeId,
      action: 'INTERVIEW_FEEDBACK_RECORDED',
      user: req.user,
      payload: outcomeEntry,
    });

    if (foundInterview) {
      await upsertScopedJsonState({
        targetType: 'INTERVIEW_ENTRY',
        targetId: interviewId,
        action: 'INTERVIEW_COMPLETED',
        user: req.user,
        payload: { ...base, status: 'completed' },
      });
    }

    if (isUuid(outcomeEntry.candidateId) && isUuid(outcomeEntry.requisitionId)) {
      const fkOrgId = (await resolveAuditFkOrgId(getCallerOrgId(req.user))) || 'org-tasknera';
      const isFailedRound =
        body.outcome === 'No' ||
        body.outcome === 'Fail' ||
        body.finalRecommendation === 'Fail';
      await prisma.candidateHiringActivity
        .create({
          data: {
            organizationId: fkOrgId,
            jobId: outcomeEntry.requisitionId,
            candidateId: outcomeEntry.candidateId,
            status: isFailedRound ? 'REJECTED' : 'INTERVIEW_FEEDBACK',
            interviewRound: outcomeEntry.round,
            interviewerName: base.interviewer || outcomeEntry.interviewer || null,
            feedback: outcomeEntry.failureReason || outcomeEntry.comments || outcomeEntry.finalRecommendation || outcomeEntry.outcome,
            updatedBy: req.user.email || req.user.userId,
            updatedByRole: String(req.user.role || 'RECRUITER'),
          },
        })
        .catch(() => null);
    }

    res.status(201).json({ success: true, outcome: outcomeEntry });
  } catch (err: any) {
    console.error('[Interview Feedback Save Error]', err);
    res.status(500).json({ error: 'Failed to save interview feedback' });
  }
};

// ── 3. REPORTS AGGREGATION (/api/reports/summary) ─────────────────────────────

export const getReportsSummaryController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const isSuper = isSuperAdminUser(req.user);
    const isAdmin = isAdminUser(req.user);
    const callerOrg = getCallerOrgId(req.user);
    const callerUserId = req.user.userId;

    const jobWhere: any = {};
    const candWhere: any = {};
    if (!isSuper) {
      jobWhere.organizationId = buildOrgFilter(callerOrg);
      candWhere.organizationId = buildOrgFilter(callerOrg);
      if (!isAdmin) {
        jobWhere.OR = [
          { created_by: callerUserId },
          { user: { role: { in: ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN'] } } },
        ];
        candWhere.created_by = callerUserId;
      }
    }

    const [jobs, dbCandidates, interviewLogs, outcomeLogs, pipelineLogs] = await Promise.all([
      prisma.job.findMany({
        where: jobWhere,
        orderBy: { created_at: 'desc' },
        select: { id: true, position: true, client: true, status: true },
      }),
      prisma.candidate.findMany({
        where: candWhere,
        take: 500,
        orderBy: { created_at: 'desc' },
        select: {
          id: true,
          name: true,
          job_id: true,
          current_title: true,
          created_at: true,
          user: { select: { name: true, email: true } },
          skills: { select: { skill: true } },
          evaluations: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: {
              atsScore: true,
              score: true,
              decision: true,
              mandatoryFailed: true,
              mandatoryCompliance: true,
              createdAt: true,
              auditData: true,
            },
          },
          applications: {
            orderBy: { updated_at: 'desc' },
            take: 1,
            select: { job_id: true, stage: true, match_score: true },
          },
        },
      }),
      listScopedJsonStates('INTERVIEW_ENTRY', req.user),
      listScopedJsonStates('INTERVIEW_OUTCOME', req.user),
      listScopedJsonStates('PIPELINE_CANDIDATE_STATE', req.user),
    ]);

    const jobMap = new Map(jobs.map((j) => [j.id, j]));
    const pipelineStages: Record<string, string> = {};
    for (const l of pipelineLogs) {
      const d = (l.details || {}) as any;
      if (d.candidateId && d.stage) pipelineStages[d.candidateId] = d.stage;
    }

    const candidates = dbCandidates.map((c) => {
      const ev = c.evaluations?.[0];
      const app = c.applications?.[0];
      const auditData = (ev?.auditData || {}) as any;
      const jobId = app?.job_id || c.job_id || '';
      const jobRec = jobMap.get(jobId);
      const rawScore = ev?.atsScore ?? ev?.score ?? app?.match_score ?? null;
      const score = typeof rawScore === 'number' && Number.isFinite(rawScore) ? Math.round(rawScore) : null;
      const decision = String(ev?.decision || '').toUpperCase();
      const failed = ev?.mandatoryFailed === true || decision === 'DO NOT SUBMIT';

      return {
        id: c.id,
        name: c.name || 'Candidate',
        jobId,
        requisition: jobRec?.position || c.current_title || 'Unassigned requisition',
        score,
        decision,
        mandatoryFailed: failed,
        failedRequirement: failed ? String(ev?.mandatoryCompliance || 'Mandatory requirement') : '',
        recruiter: c.user?.name || c.user?.email || '',
        skills: Array.isArray(c.skills) ? c.skills.map((s) => s.skill) : [],
        stage: pipelineStages[c.id] || mapDbStageToUiStage(app?.stage, score),
        createdAt: (ev?.createdAt || c.created_at || new Date()).toISOString(),
        scoreBreakdown: auditData?.scoreBreakdown || null,
      };
    });

    res.status(200).json({
      success: true,
      candidates,
      requisitions: jobs.map((j) => ({ id: j.id, title: j.position, status: j.status || 'Active' })),
      interviewRecords: [
        ...interviewLogs.map((l) => l.details),
        ...outcomeLogs.map((l) => l.details),
      ],
      pipelineStages,
    });
  } catch (err: any) {
    console.error('[Reports Summary Error]', err);
    res.status(500).json({ error: 'Failed to generate recruitment report from database' });
  }
};

// ── 4. ORGANIZATION SETTINGS & RECRUITER TARGETS (/api/users/settings & targets) ─

export const getOrgSettingsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const callerOrg = getCallerOrgId(req.user);
    const logs = await listScopedJsonStates('ORG_SETTINGS', req.user);
    const matched = logs.find((l) => isSameLogicalOrg(l.targetId, callerOrg));
    res.status(200).json({
      success: true,
      settings: matched ? matched.details : null,
    });
  } catch (err: any) {
    console.error('[Settings Get Error]', err);
    res.status(500).json({ error: 'Failed to load settings' });
  }
};

export const saveOrgSettingsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const callerOrg = getCallerOrgId(req.user);
    const body = req.body || {};
    const sanitizedSettings = {
      ...(body.scoring !== undefined ? { scoring: body.scoring } : {}),
      ...(body.alerts !== undefined ? { alerts: body.alerts } : {}),
    };
    const saved = await upsertScopedJsonState({
      targetType: 'ORG_SETTINGS',
      targetId: callerOrg,
      action: 'ORG_SETTINGS_SAVED',
      user: req.user,
      payload: sanitizedSettings,
    });
    res.status(200).json({ success: true, settings: saved.details });
  } catch (err: any) {
    console.error('[Settings Save Error]', err);
    res.status(500).json({ error: 'Failed to save settings' });
  }
};

export const getRecruiterTargetsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const logs = await listScopedJsonStates('RECRUITER_TARGET', req.user);
    res.status(200).json({
      success: true,
      targets: logs.map((l) => l.details),
    });
  } catch (err: any) {
    console.error('[Targets Get Error]', err);
    res.status(500).json({ error: 'Failed to load targets' });
  }
};

export const saveRecruiterTargetController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!isAdminUser(req.user)) {
      res.status(403).json({ error: 'Only admins can set recruitment targets' });
      return;
    }
    const target = req.body || {};
    if (!target.id) {
      res.status(400).json({ error: 'Target id is required' });
      return;
    }
    const saved = await upsertScopedJsonState({
      targetType: 'RECRUITER_TARGET',
      targetId: String(target.id),
      action: 'RECRUITER_TARGET_SAVED',
      user: req.user,
      payload: target,
    });
    res.status(200).json({ success: true, target: saved.details });
  } catch (err: any) {
    console.error('[Targets Save Error]', err);
    res.status(500).json({ error: 'Failed to save target' });
  }
};
