import { Response } from 'express';
import { ApplicationStage } from '@prisma/client';
import { AuthRequest } from '../middleware/authMiddleware';
import prisma from '../config/prisma';
import { buildOrgFilter, isSameOrg, isSuperAdminUser, isUuid, resolveAuditOrgId } from '../utils/orgUtils';
import { normalizeScoreNullable } from '../utils/dbValidation';
import {
  APPLICATION_OUTCOMES,
  APPLICATION_STATUSES,
  deriveAppStatusFromStage,
  deriveApplicationOutcomeFromStage,
  generateNextApplicationCode,
  normalizeToApplicationStage,
  recordAppStageOrMutationEvents,
  resolveAuthorizedApplication,
} from '../services/applicationService';
import { computeRecordDiff, recordActivityLog, recordApplicationEvent } from '../services/activityHistoryService';
import {
  ACTIVE_RECORD_FILTER,
  resolveAccessScope,
  sanitizeCandidateForCaller,
  userHasPermission,
} from '../services/rbacService';
import { evaluateCandidateAgainstRequirements } from '../services/evaluationService';
import { calculateCentralizedATSScore } from '../services/centralizedATSScoringService';
import { saveEvaluationWithVersion, getEvaluationVersionHistory } from '../services/evaluationHistoryService';
import { triggerTaskForStageTransition } from '../services/taskService';
import { upsertOfferAndPlacementForApplication } from '../services/offerPlacementService';

/**
 * GET /api/applications
 * Lists applications scoped to organization with independent filtering by candidate, job, stage, outcome, recruiter, or search.
 */
export const listApplications = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const where: any = { AND: [ACTIVE_RECORD_FILTER] };
    if (!superAdmin) {
      where.organizationId = buildOrgFilter(callerOrg);
    } else if (req.query.organizationId) {
      where.organizationId = buildOrgFilter(String(req.query.organizationId));
    }

    if (req.query.candidateId && isUuid(String(req.query.candidateId))) {
      where.candidate_id = String(req.query.candidateId);
    }
    if (req.query.jobId && isUuid(String(req.query.jobId))) {
      where.job_id = String(req.query.jobId);
    }
    if (req.query.assignedRecruiterId && isUuid(String(req.query.assignedRecruiterId))) {
      where.assignedRecruiterId = String(req.query.assignedRecruiterId);
    }
    if (req.query.stage && String(req.query.stage).toUpperCase() !== 'ALL') {
      where.currentStage = normalizeToApplicationStage(String(req.query.stage));
    }
    if (req.query.outcome && String(req.query.outcome).toUpperCase() !== 'ALL') {
      where.outcome = String(req.query.outcome).toUpperCase().trim();
    }
    if (req.query.status && String(req.query.status).toLowerCase() !== 'all') {
      where.status = String(req.query.status).toLowerCase().trim();
    } else {
      where.status = { not: 'archived_orphan' };
    }
    if (req.query.source && String(req.query.source).toLowerCase() !== 'all') {
      where.source = { contains: String(req.query.source).trim(), mode: 'insensitive' };
    }

    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '100'), 10) || 100, 1), 300);
    const search = String(req.query.search || '').trim().toLowerCase();

    const [scope, canViewPii, rows] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
      prisma.candidateApplication.findMany({
        where,
        orderBy: { updated_at: 'desc' },
        take: limit,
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
              created_by: true,
              deletedAt: true,
            },
          },
          job: {
            select: {
              id: true,
              jobCode: true,
              position: true,
              client: true,
              location: true,
              work_mode: true,
              status: true,
              created_by: true,
              ownerId: true,
              deletedAt: true,
              recruiters: { select: { userId: true } },
            },
          },
          assignedRecruiter: {
            select: { id: true, name: true, email: true, role: true },
          },
        },
      }),
    ]);

    const scopedRows = rows
      .filter((r: any) => !r.candidate?.deletedAt && !r.job?.deletedAt)
      .filter((r: any) => {
        if (scope.isAdmin) return true;
        const appRec = r.assignedRecruiterId ? String(r.assignedRecruiterId) : '';
        const jobRecs = Array.isArray(r.job?.recruiters) ? r.job.recruiters.map((jr: any) => String(jr.userId)) : [];
        const jobCreator = r.job?.created_by ? String(r.job.created_by) : '';
        const jobOwner = r.job?.ownerId ? String(r.job.ownerId) : '';
        const candCreator = r.candidate?.created_by ? String(r.candidate.created_by) : '';
        if (scope.isRecruiter) {
          return (
            appRec === scope.userId ||
            jobRecs.includes(scope.userId) ||
            jobCreator === scope.userId ||
            jobOwner === scope.userId ||
            candCreator === scope.userId
          );
        }
        const hasOwner = Boolean(appRec || jobRecs.length > 0 || jobCreator || jobOwner || candCreator);
        if (!hasOwner) return true;
        return (
          (appRec && scope.teamUserIds.has(appRec)) ||
          jobRecs.some((id: string) => scope.teamUserIds.has(id)) ||
          (jobCreator && scope.teamUserIds.has(jobCreator)) ||
          (jobOwner && scope.teamUserIds.has(jobOwner)) ||
          (candCreator && scope.teamUserIds.has(candCreator))
        );
      })
      .map((r: any) => ({
        ...r,
        candidate: r.candidate ? sanitizeCandidateForCaller(r.candidate, canViewPii) : r.candidate,
      }));

    const filtered = search
      ? scopedRows.filter((r: any) =>
          [
            r.applicationCode,
            r.candidate?.name,
            r.candidate?.candidateCode,
            r.candidate?.email,
            r.job?.position,
            r.job?.jobCode,
            r.job?.client,
            r.assignedRecruiter?.name,
            r.source,
            r.outcome,
          ]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(search))
        )
      : scopedRows;

    res.status(200).json({
      success: true,
      count: filtered.length,
      applications: filtered,
    });
  } catch (err: any) {
    console.error('[List Applications Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to load applications' });
  }
};

/**
 * POST /api/applications
 * Creates a new independent application for an existing permanent candidate against a selected job.
 */
export const createApplication = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const body = req.body || {};
    const candidateId = String(body.candidateId || '').trim();
    const jobId = String(body.jobId || '').trim();

    if (!isUuid(candidateId)) {
      res.status(400).json({ error: 'Valid candidateId UUID is required.' });
      return;
    }
    if (!isUuid(jobId)) {
      res.status(400).json({ error: 'Valid jobId UUID is required.' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const [candidate, job, existingApp] = await Promise.all([
      prisma.candidate.findUnique({
        where: { id: candidateId },
        include: { skills: true, experiences: true, education: true },
      }),
      prisma.job.findUnique({
        where: { id: jobId },
        include: { requirements: true },
      }),
      prisma.candidateApplication.findUnique({
        where: { job_id_candidate_id: { job_id: jobId, candidate_id: candidateId } },
      }),
    ]);

    if (!candidate) {
      res.status(404).json({ error: 'Candidate profile not found.' });
      return;
    }
    if (!job) {
      res.status(404).json({ error: 'Selected job requisition not found.' });
      return;
    }

    if (!superAdmin) {
      if (!isSameOrg(candidate.organizationId, callerOrg) || !isSameOrg(job.organizationId, callerOrg)) {
        res.status(403).json({ error: 'Forbidden: Cross-organization application creation blocked.' });
        return;
      }
    }

    if (existingApp) {
      res.status(409).json({
        error: `An application (${existingApp.applicationCode || existingApp.id}) already exists for ${candidate.name || 'this candidate'} on "${job.position}". Each candidate can have one independent application per job.`,
        existingApplicationId: existingApp.id,
        applicationCode: existingApp.applicationCode || null,
      });
      return;
    }

    const orgId = job.organizationId || candidate.organizationId || (await resolveAuditOrgId(prisma, callerOrg)) || callerOrg;
    const applicationCode = await generateNextApplicationCode(orgId);
    const initialStage = normalizeToApplicationStage(body.stage || body.currentStage || 'SCREENING');
    const source = String(body.source || candidate.source || 'manual_assignment').trim() || 'manual_assignment';
    const requestedRecruiterId =
      body.assignedRecruiterId && isUuid(String(body.assignedRecruiterId))
        ? String(body.assignedRecruiterId)
        : isUuid(req.user.userId)
        ? req.user.userId
        : null;
    const outcome = body.outcome
      ? String(body.outcome).toUpperCase().trim()
      : deriveApplicationOutcomeFromStage(initialStage);
    const status = body.status
      ? String(body.status).toLowerCase().trim()
      : deriveAppStatusFromStage(initialStage);

    const now = new Date();
    const initialScore = normalizeScoreNullable(body.matchScore, 'matchScore');

    const createdApp = await prisma.candidateApplication.create({
      data: {
        applicationCode,
        organizationId: orgId,
        job_id: jobId,
        candidate_id: candidateId,
        stage: String(initialStage),
        currentStage: initialStage,
        decision: initialStage === ApplicationStage.SHORTLISTED ? 'SUBMIT' : 'REVIEW',
        outcome,
        status,
        match_score: initialScore,
        assignedRecruiterId: requestedRecruiterId,
        source,
        currentRound: body.currentRound ? String(body.currentRound).trim() : null,
        rejectionReason: body.rejectionReason ? String(body.rejectionReason).trim() : null,
        stageEnteredAt: now,
      },
      include: {
        candidate: { select: { id: true, candidateCode: true, name: true, email: true, phone: true } },
        job: { select: { id: true, jobCode: true, position: true, client: true } },
        assignedRecruiter: { select: { id: true, name: true, email: true } },
      },
    });

    // Record independent application creation timeline & audit history
    await recordAppStageOrMutationEvents({
      organizationId: orgId,
      applicationId: createdApp.id,
      candidateId,
      jobId,
      toStage: initialStage,
      eventType: 'APPLICATION_CREATED',
      title: `Created application ${applicationCode} for ${job.position}`,
      description: body.notes
        ? String(body.notes).trim()
        : `Source: ${source} • Initial Stage: ${initialStage} • Outcome: ${outcome}`,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      metadata: {
        applicationCode,
        source,
        assignedRecruiterId: requestedRecruiterId,
        outcome,
      },
    });

    await triggerTaskForStageTransition({
      targetStage: initialStage,
      applicationId: createdApp.id,
      candidateId,
      jobId,
      organizationId: orgId,
      actor: {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: orgId,
      },
    }).catch(() => null);

    // Optional immediate AI evaluation linkage if requested
    if (body.runEvaluation === true && (candidate.raw_text || candidate.skills?.length)) {
      try {
        const baseReqs = (job.requirements || []).map((r: any) => ({
          id: r.id,
          requirement: r.requirement,
          category: r.category || 'General',
          is_mandatory: Boolean(r.is_mandatory),
          isMandatory: Boolean(r.is_mandatory),
          weight: typeof r.weight === 'number' ? r.weight : r.is_mandatory ? 2 : 1,
          aliases: Array.isArray(r.aliases) ? r.aliases : [],
        }));
        const existingNormSet = new Set(baseReqs.map((r: any) => String(r.requirement || '').toLowerCase().trim()));
        const extraReqs: any[] = [];
        ((job as any).mandatorySkills || []).forEach((sk: string, idx: number) => {
          const clean = String(sk || '').trim();
          if (clean && !existingNormSet.has(clean.toLowerCase())) {
            existingNormSet.add(clean.toLowerCase());
            extraReqs.push({ id: `job-mand-${idx + 1}`, requirement: clean, category: 'Technical Skill', is_mandatory: true, isMandatory: true, weight: 2 });
          }
        });
        ((job as any).preferredSkills || []).forEach((sk: string, idx: number) => {
          const clean = String(sk || '').trim();
          if (clean && !existingNormSet.has(clean.toLowerCase())) {
            existingNormSet.add(clean.toLowerCase());
            extraReqs.push({ id: `job-pref-${idx + 1}`, requirement: clean, category: 'Technical Skill', is_mandatory: false, isMandatory: false, weight: 1 });
          }
        });
        const mappedReqs = [...baseReqs, ...extraReqs];
        const parsedCand = {
          id: candidate.id,
          name: candidate.name || 'Candidate',
          email: candidate.email || '',
          phone: candidate.phone || '',
          location: candidate.location || '',
          currentTitle: candidate.current_title || '',
          currentCompany: candidate.current_company || '',
          totalExperience: candidate.total_experience || '',
          skills: (candidate.skills || []).map((s: any) => s.skill),
          experience: (candidate.experiences || []).map((ex: any) => ({
            company: ex.company,
            title: ex.title,
            duration: ex.duration,
            description: ex.description,
          })),
          education: candidate.education || [],
          summary: candidate.summary || '',
          rawText: candidate.raw_text || '',
        };
        const evalJobObj = {
          id: job.id,
          position: job.position,
          client: job.client,
          jd_text: job.jd_text || undefined,
          normalized_jd: job.normalized_jd,
        };
        const evalRes =
          mappedReqs.length > 0 && candidate.raw_text
            ? await evaluateCandidateAgainstRequirements(parsedCand as any, evalJobObj, mappedReqs)
            : calculateCentralizedATSScore({ candidate: parsedCand as any, job: evalJobObj, requirements: mappedReqs });

        const finalScore = Math.round(Number((evalRes as any).overallScore ?? (evalRes as any).atsScore ?? 0));
        const complianceStr = (evalRes as any).mandatoryCompliance
          ? `${(evalRes as any).mandatoryCompliance.met}/${(evalRes as any).mandatoryCompliance.total}`
          : 'N/A';

        await saveEvaluationWithVersion({
          organizationId: orgId,
          candidateId,
          jobId,
          actorUserId: req.user.userId,
          actorRole: req.user.role,
          actorName: req.user.email,
          score: finalScore,
          atsScore: finalScore,
          matchLevel: (evalRes as any).matchLevel || null,
          mandatoryCompliance: complianceStr,
          mandatoryFailed: Boolean((evalRes as any).mandatoryRequirementFailed),
          aiModel: (evalRes as any).evaluator || null,
          scoringVersion: (evalRes as any).scoringConfigVersion || null,
          isDeterministic: !(evalRes as any).aiAssistanceEnabled,
          triggerType: 'AI_EVALUATION',
          auditData: evalRes as any,
        });
        createdApp.match_score = finalScore;
      } catch (evalErr: any) {
        console.warn('[Create Application AI Evaluation Notice]:', evalErr?.message || evalErr);
      }
    }

    res.status(201).json({
      success: true,
      message: `Created application ${applicationCode}`,
      application: createdApp,
    });
  } catch (err: any) {
    console.error('[Create Application Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to create application' });
  }
};

/**
 * POST /api/applications/:id/evaluate
 * Runs or re-runs JD-based evaluation against the application's specific job description and creates a new EvaluationVersion.
 */
export const evaluateApplication = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const idOrCode = String(req.params.id || '').trim();
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const { app: baseApp, forbidden } = await resolveAuthorizedApplication(idOrCode, callerOrg, superAdmin);
    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Application belongs to another organization.' });
      return;
    }
    if (!baseApp) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    const fullApp = await prisma.candidateApplication.findUnique({
      where: { id: baseApp.id },
      include: {
        candidate: {
          include: {
            skills: { select: { skill: true } },
            experiences: true,
            education: true,
            certifications: true,
          },
        },
        job: {
          include: { requirements: true },
        },
      },
    });
    if (!fullApp || !fullApp.candidate || !fullApp.job) {
      res.status(404).json({ error: 'Application candidate or job record missing.' });
      return;
    }

    const cand = fullApp.candidate;
    const job = fullApp.job;
    const baseReqs = (job.requirements || []).map((r: any) => ({
      id: r.id,
      requirement: r.requirement,
      category: r.category || 'General',
      is_mandatory: Boolean(r.is_mandatory),
      isMandatory: Boolean(r.is_mandatory),
      weight: typeof r.weight === 'number' ? r.weight : r.is_mandatory ? 2 : 1,
      aliases: Array.isArray(r.aliases) ? r.aliases : [],
    }));
    const seen = new Set(baseReqs.map((r: any) => String(r.requirement || '').toLowerCase().trim()));
    (job.mandatorySkills || []).forEach((sk: string, idx: number) => {
      const clean = String(sk || '').trim();
      if (clean && !seen.has(clean.toLowerCase())) {
        seen.add(clean.toLowerCase());
        baseReqs.push({ id: `job-mand-${idx + 1}`, requirement: clean, category: 'Technical Skill', is_mandatory: true, isMandatory: true, weight: 2, aliases: [] });
      }
    });
    (job.preferredSkills || []).forEach((sk: string, idx: number) => {
      const clean = String(sk || '').trim();
      if (clean && !seen.has(clean.toLowerCase())) {
        seen.add(clean.toLowerCase());
        baseReqs.push({ id: `job-pref-${idx + 1}`, requirement: clean, category: 'Technical Skill', is_mandatory: false, isMandatory: false, weight: 1, aliases: [] });
      }
    });

    const parsedCand = {
      id: cand.id,
      name: cand.name || 'Candidate',
      email: cand.email || '',
      phone: cand.phone || '',
      location: cand.location || '',
      currentTitle: cand.current_title || '',
      currentCompany: cand.current_company || '',
      totalExperience: cand.total_experience || '',
      relevantExperience: cand.relevant_experience || cand.total_experience || '',
      skills: (cand.skills || []).map((s: any) => s.skill),
      experience: (cand.experiences || []).map((ex: any) => ({
        company: ex.company,
        title: ex.title,
        duration: ex.duration,
        description: ex.description,
      })),
      education: cand.education || [],
      certifications: (cand.certifications || []).map((c: any) => c.certification),
      summary: cand.summary || '',
      rawText: cand.raw_text || '',
    };
    const evalJobObj = {
      id: job.id,
      position: job.position,
      client: job.client,
      jd_text: job.jd_text || job.original_jd || undefined,
      normalized_jd: job.normalized_jd,
    };

    const evalRes =
      baseReqs.length > 0 && cand.raw_text && cand.raw_text.trim().length >= 20
        ? await evaluateCandidateAgainstRequirements(parsedCand as any, evalJobObj, baseReqs)
        : calculateCentralizedATSScore({ candidate: parsedCand as any, job: evalJobObj, requirements: baseReqs });

    const finalScore = Math.round(Number((evalRes as any).overallScore ?? (evalRes as any).atsScore ?? 0));
    const complianceStr = (evalRes as any).mandatoryCompliance
      ? `${(evalRes as any).mandatoryCompliance.met}/${(evalRes as any).mandatoryCompliance.total}`
      : 'N/A';

    const existingBefore = await prisma.evaluation.findFirst({
      where: { candidateId: cand.id, jobId: job.id },
      select: { id: true },
    }).catch(() => null);

    const saved = await saveEvaluationWithVersion({
      organizationId: fullApp.organizationId || callerOrg,
      candidateId: cand.id,
      jobId: job.id,
      actorUserId: req.user.userId,
      actorRole: req.user.role,
      actorName: req.user.email,
      score: finalScore,
      atsScore: finalScore,
      matchLevel: (evalRes as any).matchLevel || null,
      mandatoryCompliance: complianceStr,
      mandatoryFailed: Boolean((evalRes as any).mandatoryRequirementFailed),
      aiModel: (evalRes as any).evaluator || null,
      scoringVersion: (evalRes as any).scoringConfigVersion || null,
      isDeterministic: !(evalRes as any).aiAssistanceEnabled,
      triggerType: existingBefore ? 'RE_EVALUATION' : 'AI_EVALUATION',
      auditData: evalRes as any,
    });

    const versions = await getEvaluationVersionHistory(saved.evaluation.id, saved.evaluation);

    res.status(200).json({
      success: true,
      applicationId: saved.applicationId || fullApp.id,
      evaluationId: saved.evaluation.id,
      currentVersion: saved.evaluation.currentVersion || 1,
      versions,
      overallScore: finalScore,
      matchLevel: saved.evaluation.matchLevel,
      decision: saved.evaluation.decision,
      evaluation: {
        ...evalRes,
        evaluationId: saved.evaluation.id,
        applicationId: saved.applicationId || fullApp.id,
        currentVersion: saved.evaluation.currentVersion || 1,
        versions,
      },
    });
  } catch (err: any) {
    console.error('[Evaluate Application Error]:', err);
    res.status(err?.retryable !== undefined ? 502 : 500).json({ error: err?.message || 'Failed to evaluate application' });
  }
};

/**
 * GET /api/applications/:id
 * Returns full independent Application details alongside complete permanent Candidate profile & other applications.
 */
export const getApplicationById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const idOrCode = String(req.params.id || '').trim();
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const { app: baseApp, forbidden } = await resolveAuthorizedApplication(idOrCode, callerOrg, superAdmin);
    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Application belongs to another organization.' });
      return;
    }
    if (!baseApp || baseApp.deletedAt) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    const [scope, canViewPii] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
    ]);

    const [application, siblingApplications, orgUsers] = await Promise.all([
      prisma.candidateApplication.findUnique({
        where: { id: baseApp.id },
        include: {
          candidate: {
            include: {
              skills: { select: { id: true, skill: true } },
              experiences: true,
              education: true,
              certifications: true,
              documents: {
                orderBy: { createdAt: 'desc' },
                select: { id: true, title: true, documentType: true, fileName: true, createdAt: true },
              },
            },
          },
          job: {
            include: {
              clientRecord: { select: { id: true, name: true, portalId: true } },
              owner: { select: { id: true, name: true, email: true } },
              recruiters: { select: { userId: true } },
            },
          },
          assignedRecruiter: {
            select: { id: true, name: true, email: true, role: true, customRole: true },
          },
          evaluations: {
            include: {
              versions: {
                orderBy: { versionNumber: 'desc' },
              },
            },
            orderBy: { createdAt: 'desc' },
          },
          submissions: {
            orderBy: { submittedAt: 'desc' },
          },
          clientFeedbacks: {
            orderBy: { createdAt: 'desc' },
          },
          offerPlacement: true,
          events: {
            orderBy: { createdAt: 'desc' },
          },
          tasks: {
            where: { AND: [ACTIVE_RECORD_FILTER] },
            orderBy: { createdAt: 'desc' },
          },
        },
      }),
      prisma.candidateApplication.findMany({
        where: {
          candidate_id: baseApp.candidate_id,
          id: { not: baseApp.id },
          AND: [ACTIVE_RECORD_FILTER],
          status: { not: 'archived_orphan' },
        },
        include: {
          job: { select: { id: true, jobCode: true, position: true, client: true, status: true } },
          assignedRecruiter: { select: { id: true, name: true, email: true } },
        },
        orderBy: { updated_at: 'desc' },
      }),
      prisma.user.findMany({
        where: {
          ...(superAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) }),
          isActive: true,
        },
        select: { id: true, name: true, email: true, role: true, customRole: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    if (!application || application.deletedAt) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    if (!scope.isAdmin) {
      const appRec = application.assignedRecruiterId ? String(application.assignedRecruiterId) : '';
      const jobRecs = Array.isArray((application.job as any)?.recruiters)
        ? (application.job as any).recruiters.map((r: any) => String(r.userId))
        : [];
      const jobCreator = application.job?.created_by ? String(application.job.created_by) : '';
      const jobOwner = application.job?.ownerId ? String(application.job.ownerId) : '';
      const candCreator = application.candidate?.created_by ? String(application.candidate.created_by) : '';
      const allowed = scope.isRecruiter
        ? appRec === scope.userId ||
          jobRecs.includes(scope.userId) ||
          jobCreator === scope.userId ||
          jobOwner === scope.userId ||
          candCreator === scope.userId
        : !Boolean(appRec || jobRecs.length > 0 || jobCreator || jobOwner || candCreator) ||
          (appRec && scope.teamUserIds.has(appRec)) ||
          jobRecs.some((id: string) => scope.teamUserIds.has(id)) ||
          (jobCreator && scope.teamUserIds.has(jobCreator)) ||
          (jobOwner && scope.teamUserIds.has(jobOwner)) ||
          (candCreator && scope.teamUserIds.has(candCreator));
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden: This application is outside your assigned records or team scope.' });
        return;
      }
    }

    const sanitizedCandidate = application.candidate
      ? sanitizeCandidateForCaller(application.candidate as any, canViewPii)
      : application.candidate;

    res.status(200).json({
      success: true,
      application: { ...application, candidate: sanitizedCandidate },
      candidate: sanitizedCandidate,
      job: application.job,
      siblingApplications,
      recruiters: orgUsers,
    });
  } catch (err: any) {
    console.error('[Get Application By ID Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to load application details' });
  }
};

/**
 * PATCH /api/applications/:id
 * Mutates ONLY the specified application row independently without affecting any sibling application for the candidate.
 */
export const updateApplication = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const idOrCode = String(req.params.id || '').trim();
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const { app: existing, forbidden } = await resolveAuthorizedApplication(idOrCode, callerOrg, superAdmin);
    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Application belongs to another organization.' });
      return;
    }
    if (!existing || existing.deletedAt) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    const body = req.body || {};
    const orgId = existing.organizationId || callerOrg;
    const updateData: any = {};
    const now = new Date();

    const prevStage = existing.currentStage || existing.stage;
    let nextStage: ApplicationStage | null = null;
    if (body.currentStage !== undefined || body.stage !== undefined) {
      nextStage = normalizeToApplicationStage(String(body.currentStage ?? body.stage));
      if (String(nextStage) !== String(prevStage)) {
        if (nextStage === ApplicationStage.SHORTLISTED) {
          if (!(await userHasPermission(req.user, 'PIPELINE.APPROVE_SHORTLIST'))) {
            res.status(403).json({
              error: 'Workflow approval required: Your role lacks PIPELINE.APPROVE_SHORTLIST permission.',
              code: 'STAGE_APPROVAL_REQUIRED',
            });
            return;
          }
        } else if (
          nextStage === ApplicationStage.SELECTED ||
          nextStage === ApplicationStage.OFFERED ||
          nextStage === ApplicationStage.JOINED
        ) {
          if (!(await userHasPermission(req.user, 'PIPELINE.APPROVE_FINAL_STAGE'))) {
            res.status(403).json({
              error: `Workflow approval required: Only Admins or Managers can move applications into ${nextStage}.`,
              code: 'STAGE_APPROVAL_REQUIRED',
            });
            return;
          }
        }
      }
      updateData.currentStage = nextStage;
      updateData.stage = String(nextStage);
      if (String(nextStage) !== String(prevStage)) {
        updateData.stageEnteredAt = now;
      }
    }

    if (body.outcome !== undefined) {
      const cleanOutcome = String(body.outcome || '').toUpperCase().trim();
      if (cleanOutcome && !(APPLICATION_OUTCOMES as readonly string[]).includes(cleanOutcome)) {
        res.status(400).json({ error: `Invalid outcome. Allowed: ${APPLICATION_OUTCOMES.join(', ')}` });
        return;
      }
      updateData.outcome = cleanOutcome || null;
    } else if (nextStage && String(nextStage) !== String(prevStage)) {
      updateData.outcome = deriveApplicationOutcomeFromStage(nextStage);
    }

    if (body.status !== undefined) {
      const cleanStatus = String(body.status || '').toLowerCase().trim();
      if (cleanStatus && !(APPLICATION_STATUSES as readonly string[]).includes(cleanStatus)) {
        res.status(400).json({ error: `Invalid status. Allowed: ${APPLICATION_STATUSES.join(', ')}` });
        return;
      }
      updateData.status = cleanStatus;
    } else if (nextStage && String(nextStage) !== String(prevStage)) {
      updateData.status = deriveAppStatusFromStage(nextStage);
    }

    if (body.decision !== undefined) {
      updateData.decision = String(body.decision || 'REVIEW').toUpperCase().trim();
    } else if (nextStage === ApplicationStage.SHORTLISTED) {
      updateData.decision = 'SUBMIT';
    } else if (nextStage === ApplicationStage.REJECTED) {
      updateData.decision = 'REJECT';
    }

    if (body.source !== undefined) {
      updateData.source = String(body.source || '').trim() || existing.source;
    }

    if (body.assignedRecruiterId !== undefined) {
      if (!body.assignedRecruiterId) {
        updateData.assignedRecruiterId = null;
      } else if (isUuid(String(body.assignedRecruiterId))) {
        updateData.assignedRecruiterId = String(body.assignedRecruiterId);
      } else {
        res.status(400).json({ error: 'assignedRecruiterId must be a valid user UUID or null.' });
        return;
      }
    }

    if (body.currentRound !== undefined) {
      updateData.currentRound = body.currentRound ? String(body.currentRound).trim() : null;
    }
    if (body.rejectionReason !== undefined) {
      updateData.rejectionReason = body.rejectionReason ? String(body.rejectionReason).trim() : null;
    }
    if (body.matchScore !== undefined) {
      updateData.match_score = normalizeScoreNullable(body.matchScore, 'matchScore');
    }

    if (nextStage === ApplicationStage.SHORTLISTED && !existing.shortlistedAt) updateData.shortlistedAt = now;
    if (nextStage === ApplicationStage.OFFERED && !existing.offeredAt) updateData.offeredAt = now;
    if (nextStage === ApplicationStage.JOINED && !existing.joinedAt) updateData.joinedAt = now;
    if (
      nextStage &&
      (nextStage === ApplicationStage.REJECTED ||
        nextStage === ApplicationStage.WITHDRAWN ||
        nextStage === ApplicationStage.JOINED)
    ) {
      updateData.closedAt = now;
    }

    const updated = await prisma.candidateApplication.update({
      where: { id: existing.id },
      data: updateData,
      include: {
        candidate: { select: { id: true, candidateCode: true, name: true, email: true } },
        job: { select: { id: true, jobCode: true, position: true, client: true } },
        assignedRecruiter: { select: { id: true, name: true, email: true } },
      },
    });

    if (nextStage && String(nextStage) !== String(prevStage)) {
      await recordAppStageOrMutationEvents({
        organizationId: orgId,
        applicationId: updated.id,
        candidateId: updated.candidate_id,
        jobId: updated.job_id,
        fromStage: String(prevStage),
        toStage: nextStage,
        eventType: 'STAGE_UPDATED',
        title: `Moved ${updated.applicationCode || 'application'} from ${prevStage} to ${nextStage}`,
        description: body.note || updateData.rejectionReason || null,
        actorId: req.user.userId,
        actorEmail: req.user.email,
        actorRole: req.user.role,
        metadata: {
          outcome: updated.outcome,
          status: updated.status,
          rejectionReason: updated.rejectionReason,
        },
      });

      await triggerTaskForStageTransition({
        targetStage: nextStage,
        applicationId: updated.id,
        candidateId: updated.candidate_id,
        jobId: updated.job_id,
        organizationId: orgId,
        actor: {
          userId: req.user.userId,
          email: req.user.email,
          role: req.user.role,
          organizationId: orgId,
        },
      }).catch(() => null);
    } else if (
      body.outcome !== undefined ||
      body.assignedRecruiterId !== undefined ||
      body.source !== undefined ||
      body.rejectionReason !== undefined ||
      body.status !== undefined
    ) {
      await recordAppStageOrMutationEvents({
        organizationId: orgId,
        applicationId: updated.id,
        candidateId: updated.candidate_id,
        jobId: updated.job_id,
        fromStage: String(prevStage),
        toStage: updated.currentStage,
        eventType: 'APPLICATION_UPDATED',
        title: `Updated ${updated.applicationCode || 'application'} details`,
        description: body.note ? String(body.note).trim() : `Outcome: ${updated.outcome} • Status: ${updated.status}`,
        actorId: req.user.userId,
        actorEmail: req.user.email,
        actorRole: req.user.role,
        metadata: updateData,
      });
    }

    const appDiff = computeRecordDiff(
      {
        currentStage: existing.currentStage,
        status: existing.status,
        outcome: existing.outcome,
        assignedRecruiterId: existing.assignedRecruiterId,
        currentRound: existing.currentRound,
        rejectionReason: existing.rejectionReason,
        match_score: existing.match_score,
      },
      {
        currentStage: updated.currentStage,
        status: updated.status,
        outcome: updated.outcome,
        assignedRecruiterId: updated.assignedRecruiterId,
        currentRound: updated.currentRound,
        rejectionReason: updated.rejectionReason,
        match_score: updated.match_score,
      }
    );

    await recordActivityLog({
      organizationId: orgId,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'APPLICATION_UPDATED',
      entityType: 'CandidateApplication',
      entityId: updated.id,
      summary: `Updated application ${updated.applicationCode || updated.id}`,
      previousValue: appDiff.previousValue,
      newValue: appDiff.newValue,
      changes: updateData,
    }).catch(() => null);

    res.status(200).json({
      success: true,
      message: 'Application updated independently',
      application: updated,
    });
  } catch (err: any) {
    console.error('[Update Application Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to update application' });
  }
};

/**
 * DELETE /api/applications/:id
 * Soft-deletes an application while retaining history and audit trail for Admin recovery.
 */
export const deleteApplicationController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const idOrCode = String(req.params.id || '').trim();
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    const { app: existing, forbidden } = await resolveAuthorizedApplication(idOrCode, callerOrg, superAdmin);

    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Application belongs to another organization.' });
      return;
    }
    if (!existing || existing.deletedAt) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    const now = new Date();
    const deleteReason = String(req.body?.reason || req.query?.reason || 'Soft deleted by admin').trim() || null;

    await Promise.all([
      prisma.candidateApplication.update({
        where: { id: existing.id },
        data: {
          deletedAt: now,
          deletedById: req.user.userId,
          deleteReason,
        },
      }),
      prisma.task
        .updateMany({
          where: { applicationId: existing.id, AND: [ACTIVE_RECORD_FILTER] },
          data: { deletedAt: now, deletedById: req.user.userId, deleteReason: 'Parent application soft-deleted' },
        })
        .catch(() => null),
    ]);

    await recordActivityLog({
      organizationId: existing.organizationId || callerOrg,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'APPLICATION_SOFT_DELETED',
      entityType: 'CandidateApplication',
      entityId: existing.id,
      summary: `Soft-deleted application ${existing.applicationCode || existing.id}`,
      previousValue: { deletedAt: null, currentStage: existing.currentStage, status: existing.status },
      newValue: { deletedAt: now.toISOString(), deletedById: req.user.userId, deleteReason },
    }).catch(() => null);

    res.status(200).json({
      success: true,
      softDeleted: true,
      message: 'Application moved to archive/recovery bin.',
    });
  } catch (err: any) {
    console.error('[Delete Application Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to delete application' });
  }
};

/**
 * PUT / POST / PATCH /api/applications/:id/offer
 * Records or updates Offer & Placement details (including ACCEPTED offer and expectedJoiningDate)
 * and triggers automated Offer Accepted / Joining Approaching follow-up tasks.
 */
export const upsertApplicationOfferController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const idOrCode = String(req.params.id || '').trim();
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const { app: existing, forbidden } = await resolveAuthorizedApplication(idOrCode, callerOrg, superAdmin);
    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Application belongs to another organization.' });
      return;
    }
    if (!existing) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    const offer = await upsertOfferAndPlacementForApplication({
      applicationId: existing.id,
      body: req.body || {},
      caller: {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: callerOrg,
      },
    });

    res.status(200).json({ success: true, offer });
  } catch (err: any) {
    const status = err?.statusCode || (/Forbidden/i.test(String(err?.message)) ? 403 : 400);
    console.error('[Upsert Application Offer Error]:', err);
    res.status(status).json({ error: err?.message || 'Failed to update offer details' });
  }
};
