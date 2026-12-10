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
import { recordApplicationEvent } from '../services/activityHistoryService';
import { evaluateCandidateAgainstRequirements } from '../services/evaluationService';
import { calculateCentralizedATSScore } from '../services/centralizedATSScoringService';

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

    const where: any = {};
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

    const rows = await prisma.candidateApplication.findMany({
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
          },
        },
        assignedRecruiter: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
    });

    const filtered = search
      ? rows.filter((r: any) =>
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
      : rows;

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

    // Optional immediate AI evaluation linkage if requested
    if (body.runEvaluation === true && (candidate.raw_text || candidate.skills?.length)) {
      try {
        const mappedReqs = (job.requirements || []).map((r: any) => ({
          id: r.id,
          requirement: r.requirement,
          category: r.category || 'General',
          is_mandatory: Boolean(r.is_mandatory),
          isMandatory: Boolean(r.is_mandatory),
          weight: typeof r.weight === 'number' ? r.weight : r.is_mandatory ? 2 : 1,
          aliases: Array.isArray(r.aliases) ? r.aliases : [],
        }));
        const parsedCand = {
          name: candidate.name || 'Candidate',
          email: candidate.email || '',
          phone: candidate.phone || '',
          location: candidate.location || '',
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
        await prisma.evaluation.upsert({
          where: { candidateId_jobId: { candidateId, jobId } },
          update: {
            applicationId: createdApp.id,
            score: finalScore,
            atsScore: finalScore,
            matchLevel: (evalRes as any).matchLevel || null,
            mandatoryFailed: Boolean((evalRes as any).mandatoryRequirementFailed),
            evaluatedBy: req.user.userId,
            auditData: evalRes as any,
          },
          create: {
            organizationId: orgId,
            applicationId: createdApp.id,
            candidateId,
            jobId,
            createdByUserId: req.user.userId,
            evaluatedBy: req.user.userId,
            score: finalScore,
            atsScore: finalScore,
            matchLevel: (evalRes as any).matchLevel || null,
            mandatoryFailed: Boolean((evalRes as any).mandatoryRequirementFailed),
            decision: 'REVIEW',
            status: 'COMPLETED',
            auditData: evalRes as any,
          },
        });
        await prisma.candidateApplication.update({
          where: { id: createdApp.id },
          data: { match_score: finalScore },
        });
        createdApp.match_score = finalScore;
        await recordApplicationEvent({
          organizationId: orgId,
          applicationId: createdApp.id,
          candidateId,
          jobId,
          eventType: 'EVALUATION_COMPLETED',
          toStage: createdApp.currentStage,
          title: `AI evaluation completed (${finalScore}%)`,
          actorId: req.user.userId,
          actorName: req.user.email,
          actorRole: req.user.role,
        });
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
    if (!baseApp) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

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
            },
          },
          assignedRecruiter: {
            select: { id: true, name: true, email: true, role: true, customRole: true },
          },
          evaluations: {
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
            orderBy: { createdAt: 'desc' },
          },
        },
      }),
      prisma.candidateApplication.findMany({
        where: {
          candidate_id: baseApp.candidate_id,
          id: { not: baseApp.id },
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

    if (!application) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }

    res.status(200).json({
      success: true,
      application,
      candidate: application.candidate,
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
    if (!existing) {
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
