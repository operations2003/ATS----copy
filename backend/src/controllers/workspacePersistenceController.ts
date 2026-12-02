import { Response } from 'express';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';
import { isUuid, isSameOrg as isSameLogicalOrg, buildOrgFilter, resolveAuditOrgId } from '../utils/orgUtils';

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
}

async function listScopedJsonStates(targetType: string, user?: AuthRequest['user']): Promise<any[]> {
  const isSuper = isSuperAdminUser(user);
  const callerOrg = getCallerOrgId(user);

  const logs = await prisma.auditLog.findMany({
    where: { targetType },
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
  if (s === 'joined') return 'JOINED';
  if (s === 'offered') return 'OFFERED';
  if (s === 'selected') return 'SELECTED';
  if (s.includes('round 2')) return 'INTERVIEW_ROUND_2';
  if (s.includes('round 1') || s.includes('interview')) return 'INTERVIEW_ROUND_1';
  if (s.includes('recruiter')) return 'RECRUITER_SCREEN';
  if (s.includes('shortlist')) return 'SHORTLISTED';
  return 'SCREENING';
};

const mapDbStageToUiStage = (dbStage?: string | null, score?: number | null): string => {
  const s = String(dbStage || '').toUpperCase().trim();
  if (s.includes('JOIN')) return 'Joined';
  if (s.includes('OFFER')) return 'Offered';
  if (s.includes('SELECT')) return 'Selected';
  if (s.includes('ROUND_2') || s.includes('ROUND 2')) return 'Round 2 Phase';
  if (s.includes('ROUND_1') || s.includes('ROUND 1') || s.includes('INTERVIEW') || s === 'SENT_FOR_INTERVIEW') return 'Round 1 Phase';
  if (s.includes('RECRUITER')) return 'Recruiter Name';
  if (s.includes('SHORTLIST') || s === 'SUBMIT') return 'Shortlisted';
  if (typeof score === 'number' && score >= 80 && !s) return 'Shortlisted';
  return 'Screening';
};

const ADVANCED_UI_STAGES = new Set([
  'Recruiter Name',
  'Round 1 Phase',
  'Round 2 Phase',
  'Selected',
  'Offered',
  'Joined',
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

  let nextStage = params.stage || existingState.stage || 'Screening';
  if (normalizedDecision === 'SUBMIT') {
    if (!params.stage && !ADVANCED_UI_STAGES.has(String(existingState.stage || ''))) {
      nextStage = 'Shortlisted';
    } else if (params.stage) {
      nextStage = params.stage;
    }
  } else if (normalizedDecision === 'REVIEW' && !params.stage && !existingState.stage) {
    nextStage = 'Screening';
  }

  const dbStage = mapStageToDbStage(nextStage);
  if (isUuid(candidateId) && isUuid(targetJobId)) {
    await prisma.candidateApplication
      .upsert({
        where: { job_id_candidate_id: { job_id: targetJobId, candidate_id: candidateId } },
        update: {
          stage: dbStage,
          status: normalizedDecision === 'REJECT' ? 'rejected' : 'active',
        },
        create: {
          job_id: targetJobId,
          candidate_id: candidateId,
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
    action: normalizedDecision === 'SUBMIT' ? 'CANDIDATE_SUBMITTED_TO_PIPELINE' : 'PIPELINE_UPDATED',
    user: params.user,
    logicalOrgId,
    payload: {
      ...existingState,
      ...extra,
      candidateId,
      requisitionId: targetJobId || rawJobId || existingState.requisitionId || 'other',
      decision: normalizedDecision,
      stage: nextStage,
      ...(normalizedDecision === 'SUBMIT'
        ? {
            candidateStatus: existingState.candidateStatus || 'Submitted',
            screeningStatus: existingState.screeningStatus || 'Shortlisted',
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

    const [jobs, candidates, pipelineLogs, interviewLogs, outcomeLogs, submissionDetailLogs] = await Promise.all([
      prisma.job.findMany({
        where: jobWhere,
        orderBy: { created_at: 'desc' },
        select: { id: true, position: true, client: true, organizationId: true },
      }),
      prisma.candidate.findMany({
        where: isSuper || isAdmin
          ? candWhere
          : {
              organizationId: buildOrgFilter(callerOrg),
            },
        orderBy: { created_at: 'desc' },
        include: {
          user: { select: { id: true, name: true, email: true, role: true } },
          skills: { select: { skill: true } },
          applications: { orderBy: { updated_at: 'desc' } },
          evaluations: { orderBy: { createdAt: 'desc' } },
          hiringActivities: { orderBy: { createdAt: 'desc' } },
        },
      }),
      listScopedJsonStates('PIPELINE_CANDIDATE_STATE', req.user),
      listScopedJsonStates('INTERVIEW_ENTRY', req.user),
      listScopedJsonStates('INTERVIEW_OUTCOME', req.user),
      listScopedJsonStates('CANDIDATE_SUBMISSION_DETAILS', req.user),
    ]);

    const jobById = new Map(jobs.map((j) => [j.id, j]));
    const pipelineStateByCand = new Map<string, any>();
    for (const log of pipelineLogs) {
      const d = (log.details || {}) as any;
      const key = String(d.candidateId || log.targetId || '');
      if (key && !pipelineStateByCand.has(key)) {
        pipelineStateByCand.set(key, d);
      }
    }

    const submissionByCand = new Map<string, any>();
    for (const log of submissionDetailLogs) {
      const d = (log.details || {}) as any;
      const key = String(d.candidateId || '').trim();
      if (key && !submissionByCand.has(key)) {
        submissionByCand.set(key, d);
      }
    }

    const visibleCandidates =
      isSuper || isAdmin
        ? candidates
        : candidates.filter((c) => {
            if (c.created_by === callerUserId) return true;
            const sub = submissionByCand.get(c.id);
            if (sub?.submittedByUserId === callerUserId) return true;
            if (pipelineStateByCand.has(c.id)) return true;
            return (c.evaluations || []).some((e) => e.decision === 'SUBMIT');
          });

    const formatted: any[] = visibleCandidates.map((c) => {
      const app = c.applications?.[0] || null;
      const latestEval = c.evaluations?.[0] || null;
      const savedState = pipelineStateByCand.get(c.id) || {};
      const subDetails = submissionByCand.get(c.id) || null;
      const resolvedJobId = savedState.requisitionId || subDetails?.jobId || app?.job_id || c.job_id || 'other';
      const jobRec = jobById.get(resolvedJobId);
      const rawScore = Number(
        latestEval?.atsScore ?? latestEval?.score ?? app?.match_score ?? subDetails?.atsScore ?? savedState.score ?? 0
      );
      const score = Number.isFinite(rawScore) ? Math.round(rawScore) : 0;

      const latestAct = c.hiringActivities?.[0] || null;
      const baseStage =
        savedState.stage ||
        (latestAct ? mapDbStageToUiStage(latestAct.status, score) : mapDbStageToUiStage(app?.stage, score));

      const decisionRaw = String(
        savedState.decision || latestEval?.decision || (subDetails ? 'SUBMIT' : '')
      ).toUpperCase();
      const decision =
        decisionRaw === 'SUBMIT' || score >= 80
          ? 'SUBMIT'
          : decisionRaw === 'DO NOT SUBMIT' || score < 60
          ? 'DO NOT SUBMIT'
          : 'REVIEW';

      const uiStage =
        decision === 'SUBMIT' && baseStage === 'Screening' && !savedState.stage
          ? 'Shortlisted'
          : baseStage;

      return {
        ...savedState,
        id: c.id,
        name: subDetails?.name || c.name || savedState.name || 'Candidate',
        role: c.current_title || jobRec?.position || subDetails?.jobTitle || savedState.role || 'Candidate',
        score,
        stage: uiStage,
        requisitionId: resolvedJobId,
        requisitionTitle: jobRec?.position || subDetails?.jobTitle || savedState.requisitionTitle || 'General Requisition',
        clientName: savedState.clientName || subDetails?.clientName || jobRec?.client || '',
        decision,
        recruiterName: savedState.recruiterName || subDetails?.submittedByName || c.user?.name || c.user?.email || 'Recruiter',
        emailId: savedState.emailId || subDetails?.email || c.email || '',
        phoneNumber: savedState.phoneNumber || subDetails?.contactNumber || c.phone || '',
        currentLocation: savedState.currentLocation || subDetails?.currentLocation || c.location || '',
        currentDesignation: savedState.currentDesignation || c.current_title || '',
        totalWorkExperience: savedState.totalWorkExperience || subDetails?.experience || c.total_experience || '',
        currentCtc: savedState.currentCtc || subDetails?.currentCtc || '',
        cvLink: savedState.cvLink || c.resume_file_url || '',
        skills: Array.isArray(c.skills) ? c.skills.map((s) => s.skill) : [],
        hiringActivities: c.hiringActivities || [],
      };
    });

    // Also include candidates from PIPELINE_CANDIDATE_STATE or CANDIDATE_SUBMISSION_DETAILS not backed by Candidate rows
    const formattedIds = new Set(formatted.map((item) => item.id));
    for (const [candId, sub] of submissionByCand.entries()) {
      if (!candId || formattedIds.has(candId)) continue;
      if (!isSuper && !isAdmin && sub.submittedByUserId && sub.submittedByUserId !== callerUserId) continue;
      const savedState = pipelineStateByCand.get(candId) || {};
      const resolvedJobId = savedState.requisitionId || sub.jobId || 'other';
      const jobRec = jobById.get(resolvedJobId);
      const score = typeof sub.atsScore === 'number' ? Math.round(sub.atsScore) : (typeof savedState.score === 'number' ? Math.round(savedState.score) : 0);
      formatted.unshift({
        ...savedState,
        id: candId,
        name: savedState.name || sub.name || 'Candidate',
        role: savedState.role || sub.jobTitle || sub.process || jobRec?.position || 'Candidate',
        score,
        stage: savedState.stage || 'Shortlisted',
        requisitionId: resolvedJobId,
        requisitionTitle: jobRec?.position || savedState.requisitionTitle || sub.jobTitle || 'General Requisition',
        clientName: savedState.clientName || sub.clientName || jobRec?.client || '',
        decision: 'SUBMIT',
        recruiterName: savedState.recruiterName || sub.submittedByName || 'Recruiter',
        emailId: savedState.emailId || sub.email || '',
        phoneNumber: savedState.phoneNumber || sub.contactNumber || '',
        currentLocation: savedState.currentLocation || sub.currentLocation || '',
        totalWorkExperience: savedState.totalWorkExperience || sub.experience || '',
        currentCtc: savedState.currentCtc || sub.currentCtc || '',
        candidateStatus: savedState.candidateStatus || 'Submitted',
        screeningStatus: savedState.screeningStatus || 'Shortlisted',
      });
      formattedIds.add(candId);
    }

    for (const [candId, savedState] of pipelineStateByCand.entries()) {
      if (!candId || formattedIds.has(candId)) continue;
      const resolvedJobId = savedState.requisitionId || 'other';
      const jobRec = jobById.get(resolvedJobId);
      formatted.unshift({
        ...savedState,
        id: candId,
        name: savedState.name || 'Candidate',
        role: savedState.role || jobRec?.position || 'Candidate',
        score: typeof savedState.score === 'number' ? Math.round(savedState.score) : 0,
        stage: savedState.stage || (savedState.decision === 'SUBMIT' ? 'Shortlisted' : 'Screening'),
        requisitionId: resolvedJobId,
        requisitionTitle: jobRec?.position || savedState.requisitionTitle || 'General Requisition',
        clientName: savedState.clientName || jobRec?.client || '',
        decision: savedState.decision || 'REVIEW',
        recruiterName: savedState.recruiterName || 'Recruiter',
      });
      formattedIds.add(candId);
    }

    res.status(200).json({
      success: true,
      requisitions: jobs.map((j) => ({ id: j.id, label: j.position, client: j.client })),
      candidates: formatted,
      interviews: interviewLogs.map((l) => l.details),
      outcomes: outcomeLogs.map((l) => l.details),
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

    const { candidateId, requisitionId, stage, dossier, interviewInfo, notes } = req.body || {};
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

    if (isUuid(candidateId) && targetJobId) {
      await prisma.candidateApplication
        .upsert({
          where: { job_id_candidate_id: { job_id: targetJobId, candidate_id: candidateId } },
          update: { stage: dbStage, status: 'active' },
          create: { job_id: targetJobId, candidate_id: candidateId, stage: dbStage, status: 'active' },
        })
        .catch(() => null);

      const fkOrgId = (await resolveAuditFkOrgId(candOrg)) || 'org-tasknera';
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

    const savedLog = await upsertScopedJsonState({
      targetType: 'PIPELINE_CANDIDATE_STATE',
      targetId: String(candidateId),
      action: 'PIPELINE_UPDATED',
      user: req.user,
      logicalOrgId: candOrg,
      payload: {
        candidateId: String(candidateId),
        requisitionId: targetJobId || requisitionId || 'other',
        stage: stage || 'Screening',
        ...(dossier && typeof dossier === 'object' ? dossier : {}),
        ...(notes !== undefined ? { notes } : {}),
      },
    });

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
      listScopedJsonStates('INTERVIEW_ACTIVITY', req.user),
      prisma.candidate.findMany({
        where: candWhere,
        include: {
          job: { select: { id: true, position: true } },
          applications: { orderBy: { updated_at: 'desc' }, take: 1 },
          evaluations: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      }),
      listScopedJsonStates('PIPELINE_CANDIDATE_STATE', req.user),
    ]);

    const pipeMap = new Map<string, any>();
    for (const l of pipelineLogs) {
      const d = (l.details || {}) as any;
      if (d.candidateId && !pipeMap.has(d.candidateId)) pipeMap.set(d.candidateId, d);
    }

    const queueCandidates = candidates
      .map((c) => {
        const pipe = pipeMap.get(c.id);
        const app = c.applications?.[0];
        const ev = c.evaluations?.[0];
        const score = Math.round(Number(ev?.atsScore ?? ev?.score ?? app?.match_score ?? 0) || 0);
        const stage = pipe?.stage || mapDbStageToUiStage(app?.stage, score);
        return {
          id: c.id,
          name: c.name || 'Candidate',
          role: c.current_title || c.job?.position || 'Position pending',
          score,
          stage,
          requisitionId: pipe?.requisitionId || app?.job_id || c.job_id || 'other',
        };
      })
      .filter((q) =>
        ['Shortlisted', 'Recruiter Name', 'Recruiter Screen', 'Round 1 Phase', 'Round 2 Phase'].includes(q.stage)
      );

    res.status(200).json({
      success: true,
      interviews: interviewLogs.map((l) => l.details),
      outcomes: outcomeLogs.map((l) => l.details),
      activity: activityLogs.slice(0, 25).map((l) => l.details),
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
      const dbStage = mapStageToDbStage(entry.round);
      await prisma.candidateApplication
        .upsert({
          where: { job_id_candidate_id: { job_id: body.requisitionId, candidate_id: body.candidateId } },
          update: { stage: dbStage, status: 'active' },
          create: { job_id: body.requisitionId, candidate_id: body.candidateId, stage: dbStage, status: 'active' },
        })
        .catch(() => null);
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

    const interviewId = String(req.params.id || '');
    const body = req.body || {};
    const outcomeId = String(body.id || `outcome-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);

    const logs = await listScopedJsonStates('INTERVIEW_ENTRY', req.user);
    const foundInterview = logs.find((l) => l.targetId === interviewId);
    const base = (foundInterview?.details || {}) as any;

    const outcomeEntry = {
      ...body,
      id: outcomeId,
      interviewId,
      candidateId: body.candidateId || base.candidateId || '',
      candidateName: body.candidateName || base.candidateName || 'Candidate',
      role: body.role || base.role || 'Position',
      requisitionId: body.requisitionId || base.requisitionId || 'other',
      round: body.round || base.round || 'Round 1 Phase',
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
      await prisma.candidateHiringActivity
        .create({
          data: {
            organizationId: fkOrgId,
            jobId: outcomeEntry.requisitionId,
            candidateId: outcomeEntry.candidateId,
            status: body.outcome === 'No' ? 'REJECTED' : 'INTERVIEW_FEEDBACK',
            interviewRound: outcomeEntry.round,
            interviewerName: base.interviewer || null,
            feedback: outcomeEntry.comments || outcomeEntry.finalRecommendation || outcomeEntry.outcome,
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
        orderBy: { created_at: 'desc' },
        include: {
          user: { select: { name: true, email: true } },
          skills: { select: { skill: true } },
          evaluations: { orderBy: { createdAt: 'desc' }, take: 1 },
          applications: { orderBy: { updated_at: 'desc' }, take: 1 },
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
        raw: c,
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
