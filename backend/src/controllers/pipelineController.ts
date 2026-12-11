import { Response } from 'express';
import { AuthRequest } from '../middleware/authMiddleware';
import prisma from '../config/prisma';
import { buildOrgFilter, isSameOrg, isSuperAdminUser, isUuid } from '../utils/orgUtils';
import {
  PIPELINE_COLUMNS,
  PipelineError,
  STAGE_LABELS,
  bulkTransitionApplicationStages,
  computeStageTiming,
  mapDbStageToPipelineColumn,
  transitionApplicationStage,
} from '../services/pipelineService';
import { normalizeToApplicationStage, resolveAuthorizedApplication } from '../services/applicationService';
import {
  ACTIVE_RECORD_FILTER,
  maskEmailAddress,
  maskPhoneNumber,
  resolveAccessScope,
  userHasPermission,
} from '../services/rbacService';

/**
 * GET /api/pipeline/applications
 * Returns application-centric pipeline items (NOT deduplicated by candidate) with
 * full filtering, days pending in stage, overdue SLA flags, and independent stage history.
 */
export const getPipelineApplicationsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const where: any = {
      status: { not: 'archived_orphan' },
      AND: [ACTIVE_RECORD_FILTER],
    };

    if (!superAdmin) {
      where.organizationId = buildOrgFilter(callerOrg);
    } else if (req.query.organizationId) {
      where.organizationId = buildOrgFilter(String(req.query.organizationId));
    }

    if (req.query.jobId && isUuid(String(req.query.jobId))) {
      where.job_id = String(req.query.jobId);
    }
    if (req.query.assignedRecruiterId) {
      const recFilter = String(req.query.assignedRecruiterId).trim();
      if (recFilter === 'UNASSIGNED') {
        where.assignedRecruiterId = null;
      } else if (isUuid(recFilter)) {
        where.assignedRecruiterId = recFilter;
      }
    }

    const stageFilter = String(req.query.stage || '').trim();
    if (stageFilter && stageFilter.toUpperCase() !== 'ALL') {
      const matchingCol = PIPELINE_COLUMNS.find(
        (c) => c.id.toUpperCase() === stageFilter.toUpperCase() || c.label.toUpperCase() === stageFilter.toUpperCase()
      );
      if (matchingCol) {
        where.currentStage = { in: matchingCol.dbStages };
      } else {
        where.currentStage = normalizeToApplicationStage(stageFilter);
      }
    }

    const dateFromRaw = req.query.dateFrom ? new Date(String(req.query.dateFrom)) : null;
    const dateToRaw = req.query.dateTo ? new Date(String(req.query.dateTo)) : null;
    if (
      (dateFromRaw && Number.isFinite(dateFromRaw.getTime())) ||
      (dateToRaw && Number.isFinite(dateToRaw.getTime()))
    ) {
      const createdFilter: any = {};
      if (dateFromRaw && Number.isFinite(dateFromRaw.getTime())) {
        createdFilter.gte = dateFromRaw;
      }
      if (dateToRaw && Number.isFinite(dateToRaw.getTime())) {
        const endOfDay = new Date(dateToRaw);
        endOfDay.setHours(23, 59, 59, 999);
        createdFilter.lte = endOfDay;
      }
      where.created_at = createdFilter;
    }

    const clientFilter = String(req.query.client || req.query.clientName || '').trim().toLowerCase();
    const clientIdFilter = req.query.clientId && isUuid(String(req.query.clientId)) ? String(req.query.clientId) : null;
    const search = String(req.query.search || '').trim().toLowerCase();
    const overdueOnly = String(req.query.overdueOnly || '').toLowerCase() === 'true';

    const [scope, canViewPii, [applications, orgUsers, orgJobs]] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
      Promise.all([
        prisma.candidateApplication.findMany({
          where,
          orderBy: [{ updated_at: 'desc' }],
          take: 400,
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
                resume_file_url: true,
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
                clientId: true,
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
            evaluations: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: {
                id: true,
                score: true,
                atsScore: true,
                matchLevel: true,
                decision: true,
                mandatoryFailed: true,
                currentVersion: true,
              },
            },
            events: {
              orderBy: { createdAt: 'desc' },
              take: 15,
              select: {
                id: true,
                eventType: true,
                fromStage: true,
                toStage: true,
                title: true,
                description: true,
                actorId: true,
                actorName: true,
                actorRole: true,
                metadata: true,
                createdAt: true,
              },
            },
          },
        }),
        prisma.user.findMany({
          where: {
            ...(superAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) }),
            isActive: true,
          },
          select: { id: true, name: true, email: true, role: true },
          orderBy: { name: 'asc' },
        }),
        prisma.job.findMany({
          where: {
            ...(superAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) }),
            AND: [ACTIVE_RECORD_FILTER],
          },
          select: { id: true, jobCode: true, position: true, client: true, clientId: true, status: true },
          orderBy: { created_at: 'desc' },
        }),
      ]),
    ]);

    const scopedApps = applications.filter((app) => {
      if (app.candidate?.deletedAt || app.job?.deletedAt) return false;
      if (scope.isAdmin) return true;
      const appRec = app.assignedRecruiterId ? String(app.assignedRecruiterId) : '';
      const jobRecs = Array.isArray(app.job?.recruiters) ? app.job!.recruiters.map((r) => String(r.userId)) : [];
      const jobCreator = app.job?.created_by ? String(app.job.created_by) : '';
      const jobOwner = app.job?.ownerId ? String(app.job.ownerId) : '';
      const candCreator = app.candidate?.created_by ? String(app.candidate.created_by) : '';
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
        jobRecs.some((id) => scope.teamUserIds.has(id)) ||
        (jobCreator && scope.teamUserIds.has(jobCreator)) ||
        (jobOwner && scope.teamUserIds.has(jobOwner)) ||
        (candCreator && scope.teamUserIds.has(candCreator))
      );
    });

    const mapped = scopedApps
      .map((app) => {
        const dbStage = String(app.currentStage || app.stage || 'NEW_CV');
        const normalizedStage = normalizeToApplicationStage(dbStage);
        const columnId = mapDbStageToPipelineColumn(normalizedStage);
        const stageLabel = STAGE_LABELS[normalizedStage] || normalizedStage;
        const timing = computeStageTiming(app.stageEnteredAt || app.updated_at || app.created_at, normalizedStage);
        const latestEval = app.evaluations?.[0] || null;
        const matchScore =
          app.match_score !== null && app.match_score !== undefined
            ? Math.round(app.match_score)
            : latestEval
            ? Math.round(latestEval.atsScore ?? latestEval.score)
            : null;

        return {
          id: app.id,
          applicationCode: app.applicationCode || `APP-${app.id.slice(0, 6).toUpperCase()}`,
          candidateId: app.candidate_id,
          candidateCode: app.candidate?.candidateCode || null,
          candidateName: app.candidate?.name || 'Candidate',
          candidateEmail: canViewPii
            ? app.candidate?.email || ''
            : maskEmailAddress(app.candidate?.email) || '',
          candidatePhone: canViewPii
            ? app.candidate?.phone || ''
            : maskPhoneNumber(app.candidate?.phone) || '',
          sensitiveDataMasked: !canViewPii,
          candidateLocation: app.candidate?.location || '',
          candidateTitle: app.candidate?.current_title || '',
          candidateCompany: app.candidate?.current_company || '',
          candidateExperience: app.candidate?.total_experience || '',
          jobId: app.job_id,
          jobCode: app.job?.jobCode || null,
          jobTitle: app.job?.position || 'Position',
          clientId: app.job?.clientId || null,
          clientName: app.job?.client || 'Client',
          currentStage: normalizedStage,
          stageLabel,
          columnId,
          outcome: app.outcome || 'IN_PROGRESS',
          status: app.status || 'active',
          decision: app.decision || latestEval?.decision || 'REVIEW',
          rejectionReason: app.rejectionReason || null,
          currentRound: app.currentRound || null,
          source: app.source || 'manual_upload',
          matchScore,
          assignedRecruiter: app.assignedRecruiter || null,
          assignedRecruiterId: app.assignedRecruiterId || null,
          stageEnteredAt: timing.stageEnteredAt,
          daysPending: timing.daysPending,
          slaDays: timing.slaDays,
          isOverdue: timing.isOverdue,
          overdueDays: timing.overdueDays,
          submittedAt: app.submittedAt ? app.submittedAt.toISOString() : null,
          shortlistedAt: app.shortlistedAt ? app.shortlistedAt.toISOString() : null,
          offeredAt: app.offeredAt ? app.offeredAt.toISOString() : null,
          joinedAt: app.joinedAt ? app.joinedAt.toISOString() : null,
          closedAt: app.closedAt ? app.closedAt.toISOString() : null,
          createdAt: app.created_at.toISOString(),
          updatedAt: app.updated_at.toISOString(),
          latestEvaluation: latestEval
            ? {
                id: latestEval.id,
                score: Math.round(latestEval.atsScore ?? latestEval.score),
                matchLevel: latestEval.matchLevel,
                decision: latestEval.decision,
                mandatoryFailed: latestEval.mandatoryFailed,
                currentVersion: latestEval.currentVersion || 1,
              }
            : null,
          events: (app.events || []).map((ev) => ({
            id: ev.id,
            eventType: ev.eventType,
            fromStage: ev.fromStage,
            fromLabel: ev.fromStage ? STAGE_LABELS[ev.fromStage] || ev.fromStage : null,
            toStage: ev.toStage,
            toLabel: ev.toStage ? STAGE_LABELS[ev.toStage] || ev.toStage : null,
            title: ev.title,
            description: ev.description,
            actorName: ev.actorName || 'System',
            actorRole: ev.actorRole || null,
            metadata: ev.metadata || null,
            createdAt: ev.createdAt.toISOString(),
          })),
        };
      })
      .filter((item) => {
        if (clientIdFilter && item.clientId !== clientIdFilter) return false;
        if (clientFilter && !item.clientName.toLowerCase().includes(clientFilter)) return false;
        if (overdueOnly && !item.isOverdue) return false;
        if (search) {
          const hay = [
            item.applicationCode,
            item.candidateName,
            item.candidateCode,
            item.candidateEmail,
            item.jobTitle,
            item.jobCode,
            item.clientName,
            item.assignedRecruiter?.name,
            item.assignedRecruiter?.email,
            item.stageLabel,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      });

    const columnCounts: Record<string, number> = {};
    for (const col of PIPELINE_COLUMNS) columnCounts[col.id] = 0;
    let overdueCount = 0;
    for (const item of mapped) {
      columnCounts[item.columnId] = (columnCounts[item.columnId] || 0) + 1;
      if (item.isOverdue) overdueCount += 1;
    }

    const clientsSet = Array.from(
      new Set(orgJobs.map((j) => String(j.client || '').trim()).filter(Boolean))
    ).sort();

    res.status(200).json({
      success: true,
      stages: PIPELINE_COLUMNS,
      applications: mapped,
      summary: {
        total: mapped.length,
        overdueCount,
        columnCounts,
      },
      filterOptions: {
        recruiters: orgUsers,
        jobs: orgJobs,
        clients: clientsSet,
      },
    });
  } catch (err: any) {
    console.error('[Get Pipeline Applications Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to load pipeline applications' });
  }
};

/**
 * POST / PATCH /api/pipeline/applications/:id/stage
 * Transitions a single application across stages with permission & mandatory reason enforcement.
 */
export const transitionPipelineStageController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const applicationId = String(req.params.id || req.body?.applicationId || '').trim();
    const targetStage = String(req.body?.targetStage || req.body?.stage || req.body?.currentStage || '').trim();

    if (!applicationId || !targetStage) {
      res.status(400).json({ error: 'applicationId and targetStage are required.' });
      return;
    }

    const result = await transitionApplicationStage({
      applicationId,
      targetStage,
      actor: {
        userId: req.user.userId,
        email: req.user.email,
        name: req.user.name,
        role: req.user.role,
        organizationId: req.user.organizationId,
        team: req.user.team,
        assignedTeams: req.user.assignedTeams,
        managerId: req.user.managerId,
      },
      reason: req.body?.reason ?? req.body?.rejectionReason,
      note: req.body?.note,
      assignedRecruiterId: req.body?.assignedRecruiterId,
      currentRound: req.body?.currentRound,
      expectedStage: req.body?.expectedStage ?? req.body?.previousStage,
    });

    res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err: any) {
    if (err instanceof PipelineError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    console.error('[Pipeline Stage Transition Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to transition application stage' });
  }
};

/**
 * POST /api/pipeline/bulk-stage
 * Bulk stage transitions across selected applications with permission & reason validation.
 */
export const bulkPipelineStageController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const applicationIds = Array.isArray(req.body?.applicationIds) ? req.body.applicationIds : [];
    const targetStage = String(req.body?.targetStage || req.body?.stage || '').trim();

    if (!targetStage) {
      res.status(400).json({ error: 'targetStage is required for bulk pipeline update.' });
      return;
    }

    const results = await bulkTransitionApplicationStages({
      applicationIds,
      targetStage,
      actor: {
        userId: req.user.userId,
        email: req.user.email,
        name: req.user.name,
        role: req.user.role,
        organizationId: req.user.organizationId,
        team: req.user.team,
        assignedTeams: req.user.assignedTeams,
        managerId: req.user.managerId,
      },
      reason: req.body?.reason ?? req.body?.rejectionReason,
      note: req.body?.note,
    });

    res.status(200).json({
      success: true,
      updatedCount: results.length,
      results,
    });
  } catch (err: any) {
    if (err instanceof PipelineError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    console.error('[Bulk Pipeline Stage Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to run bulk pipeline stage update' });
  }
};

/**
 * GET /api/pipeline/applications/:id/timeline
 * Returns independent stage history & timeline events for a single application.
 */
export const getApplicationTimelineController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const idOrCode = String(req.params.id || '').trim();
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const { app, forbidden } = await resolveAuthorizedApplication(idOrCode, callerOrg, superAdmin);
    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Application belongs to another organization.' });
      return;
    }
    if (!app || app.deletedAt) {
      res.status(404).json({ error: 'Application not found.' });
      return;
    }
    const scope = await resolveAccessScope(req.user);
    if (!scope.isAdmin) {
      const appRec = app.assignedRecruiterId ? String(app.assignedRecruiterId) : '';
      const candRec = await prisma.candidate.findUnique({ where: { id: app.candidate_id }, select: { created_by: true } });
      const jobRec = await prisma.job.findUnique({
        where: { id: app.job_id },
        select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } },
      });
      const jobRecs = Array.isArray(jobRec?.recruiters) ? jobRec!.recruiters.map((r) => String(r.userId)) : [];
      const jobCreator = jobRec?.created_by ? String(jobRec.created_by) : '';
      const jobOwner = jobRec?.ownerId ? String(jobRec.ownerId) : '';
      const candCreator = candRec?.created_by ? String(candRec.created_by) : '';
      const allowed = scope.isRecruiter
        ? appRec === scope.userId ||
          jobRecs.includes(scope.userId) ||
          jobCreator === scope.userId ||
          jobOwner === scope.userId ||
          candCreator === scope.userId
        : !Boolean(appRec || jobRecs.length > 0 || jobCreator || jobOwner || candCreator) ||
          (appRec && scope.teamUserIds.has(appRec)) ||
          jobRecs.some((id) => scope.teamUserIds.has(id)) ||
          (jobCreator && scope.teamUserIds.has(jobCreator)) ||
          (jobOwner && scope.teamUserIds.has(jobOwner)) ||
          (candCreator && scope.teamUserIds.has(candCreator));
      if (!allowed) {
        res.status(403).json({ error: 'Forbidden: Application is outside your assigned records or team scope.' });
        return;
      }
    }

    const events = await prisma.applicationEvent.findMany({
      where: { applicationId: app.id },
      orderBy: { createdAt: 'desc' },
    });

    const timing = computeStageTiming(app.stageEnteredAt || app.updated_at || app.created_at, app.currentStage || app.stage);

    res.status(200).json({
      success: true,
      applicationId: app.id,
      applicationCode: app.applicationCode,
      currentStage: normalizeToApplicationStage(app.currentStage || app.stage),
      timing,
      events: events.map((ev) => ({
        id: ev.id,
        eventType: ev.eventType,
        fromStage: ev.fromStage,
        fromLabel: ev.fromStage ? STAGE_LABELS[ev.fromStage] || ev.fromStage : null,
        toStage: ev.toStage,
        toLabel: ev.toStage ? STAGE_LABELS[ev.toStage] || ev.toStage : null,
        title: ev.title,
        description: ev.description,
        actorName: ev.actorName || 'System',
        actorRole: ev.actorRole || null,
        metadata: ev.metadata || null,
        createdAt: ev.createdAt.toISOString(),
      })),
    });
  } catch (err: any) {
    console.error('[Application Timeline Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to fetch application timeline' });
  }
};
