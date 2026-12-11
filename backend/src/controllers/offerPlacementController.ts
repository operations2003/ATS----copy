import { Response } from 'express';
import { AuthRequest } from '../middleware/authMiddleware';
import prisma from '../config/prisma';
import { buildOrgFilter, isSameOrg, isSuperAdminUser } from '../utils/orgUtils';
import {
  formatOfferPlacementDto,
  listOffersAndPlacementsForCaller,
  upsertOfferAndPlacementForApplication,
} from '../services/offerPlacementService';
import { recordActivityLog } from '../services/activityHistoryService';
import {
  ACTIVE_RECORD_FILTER,
  maskEmailAddress,
  resolveAccessScope,
  sanitizeCandidateForCaller,
  userHasPermission,
} from '../services/rbacService';

export const listOffersController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const result = await listOffersAndPlacementsForCaller(
      {
        userId: req.user.userId,
        role: req.user.role,
        email: req.user.email,
        organizationId: req.user.organizationId,
        team: req.user.team,
        assignedTeams: req.user.assignedTeams,
        managerId: req.user.managerId,
      },
      {
        offerStatus: req.query.offerStatus ? String(req.query.offerStatus) : undefined,
        placementStatus: req.query.placementStatus ? String(req.query.placementStatus) : undefined,
        replacementStatus: req.query.replacementStatus ? String(req.query.replacementStatus) : undefined,
        invoiceStatus: req.query.invoiceStatus ? String(req.query.invoiceStatus) : undefined,
        clientId: req.query.clientId ? String(req.query.clientId) : undefined,
        jobId: req.query.jobId ? String(req.query.jobId) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
      }
    );

    res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    console.error('[List Offers Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to load offers & placements' });
  }
};

export const getOfferLookupsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    const orgWhere = superAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) };
    const [scope, canViewPii] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
    ]);

    const [rawApps, clients] = await Promise.all([
      prisma.candidateApplication
        .findMany({
          where: { ...orgWhere, AND: [ACTIVE_RECORD_FILTER], status: { not: 'archived_orphan' } },
          select: {
            id: true,
            applicationCode: true,
            currentStage: true,
            assignedRecruiterId: true,
            candidate_id: true,
            job_id: true,
            candidate: { select: { id: true, candidateCode: true, name: true, email: true, created_by: true, deletedAt: true } },
            job: {
              select: {
                id: true,
                jobCode: true,
                position: true,
                client: true,
                clientId: true,
                created_by: true,
                ownerId: true,
                deletedAt: true,
                recruiters: { select: { userId: true } },
                clientRecord: { select: { id: true, name: true, replacementPeriodDays: true } },
              },
            },
            offerPlacement: { select: { id: true, offerStatus: true, deletedAt: true } },
          },
          orderBy: { updated_at: 'desc' },
          take: 300,
        })
        .catch(() => []),
      prisma.client
        .findMany({
          where: { ...orgWhere, AND: [ACTIVE_RECORD_FILTER] },
          select: { id: true, clientCode: true, name: true, replacementPeriodDays: true, paymentTerms: true },
          orderBy: { name: 'asc' },
          take: 200,
        })
        .catch(() => []),
    ]);

    const applications = rawApps
      .filter((a: any) => !a.candidate?.deletedAt && !a.job?.deletedAt)
      .filter((a: any) => {
        if (scope.isAdmin) return true;
        const appRec = a.assignedRecruiterId ? String(a.assignedRecruiterId) : '';
        const jobRecs = Array.isArray(a.job?.recruiters) ? a.job.recruiters.map((r: any) => String(r.userId)) : [];
        const jobCreator = a.job?.created_by ? String(a.job.created_by) : '';
        const jobOwner = a.job?.ownerId ? String(a.job.ownerId) : '';
        const candCreator = a.candidate?.created_by ? String(a.candidate.created_by) : '';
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
      .map((a: any) => ({
        ...a,
        candidate: a.candidate
          ? {
              ...a.candidate,
              email: canViewPii ? a.candidate.email : maskEmailAddress(a.candidate.email),
            }
          : a.candidate,
      }));

    res.status(200).json({ success: true, applications, clients });
  } catch (err: any) {
    console.error('[Offer Lookups Error]:', err);
    res.status(500).json({ error: 'Failed to load offer lookups' });
  }
};

export const createOrUpdateOfferController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const appId = String(req.params.applicationId || req.body?.applicationId || '').trim();
    if (!appId) {
      res.status(400).json({ error: 'applicationId is required to save offer & placement details.' });
      return;
    }

    const offer = await upsertOfferAndPlacementForApplication({
      applicationId: appId,
      body: req.body || {},
      caller: {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: req.user.organizationId,
      },
    });

    res.status(200).json({ success: true, offer });
  } catch (err: any) {
    const status = err?.statusCode || (/Forbidden/i.test(String(err?.message)) ? 403 : 400);
    res.status(status).json({ error: err?.message || 'Failed to save offer & placement' });
  }
};

export const updateOfferByIdController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const offerId = String(req.params.id || '').trim();
    const existing = await prisma.offerPlacement
      .findUnique({ where: { id: offerId }, select: { id: true, applicationId: true, organizationId: true } })
      .catch(() => null);

    if (!existing) {
      res.status(404).json({ error: 'Offer / Placement record not found.' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    if (!isSuperAdminUser(req.user) && !isSameOrg(existing.organizationId, callerOrg)) {
      res.status(403).json({ error: 'Forbidden: Offer belongs to another organization.' });
      return;
    }

    const offer = await upsertOfferAndPlacementForApplication({
      applicationId: existing.applicationId,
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
    res.status(status).json({ error: err?.message || 'Failed to update offer & placement' });
  }
};

export const getOfferByIdController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const offerId = String(req.params.id || '').trim();
    const existing = await prisma.offerPlacement
      .findFirst({
        where: { OR: [{ id: offerId }, { applicationId: offerId }] },
        include: {
          candidate: { select: { id: true, candidateCode: true, name: true, email: true, phone: true } },
          job: {
            select: {
              id: true,
              jobCode: true,
              position: true,
              client: true,
              clientId: true,
              clientRecord: { select: { id: true, name: true, replacementPeriodDays: true, paymentTerms: true } },
            },
          },
          client: { select: { id: true, clientCode: true, name: true, replacementPeriodDays: true, paymentTerms: true } },
          application: { select: { id: true, applicationCode: true, currentStage: true, stage: true, outcome: true, status: true } },
        },
      })
      .catch(() => null);

    if (!existing || existing.deletedAt) {
      res.status(404).json({ error: 'Offer / Placement record not found.' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    if (!isSuperAdminUser(req.user) && !isSameOrg(existing.organizationId, callerOrg)) {
      res.status(403).json({ error: 'Forbidden: Offer belongs to another organization.' });
      return;
    }

    const canViewPii = await userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII');
    const dto = formatOfferPlacementDto(existing);
    if (dto.candidate) {
      dto.candidate = sanitizeCandidateForCaller(dto.candidate, canViewPii);
    }

    res.status(200).json({ success: true, offer: dto });
  } catch (err: any) {
    console.error('[Get Offer Error]:', err);
    res.status(500).json({ error: 'Failed to load offer & placement record' });
  }
};

export const deleteOfferController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const offerId = String(req.params.id || '').trim();
    const existing = await prisma.offerPlacement.findUnique({ where: { id: offerId } }).catch(() => null);
    if (!existing || existing.deletedAt) {
      res.status(404).json({ error: 'Offer / Placement record not found.' });
      return;
    }
    const callerOrg = req.user.organizationId || 'org-tasknera';
    if (!isSuperAdminUser(req.user) && !isSameOrg(existing.organizationId, callerOrg)) {
      res.status(403).json({ error: 'Forbidden: Offer belongs to another organization.' });
      return;
    }

    const now = new Date();
    const deleteReason = String(req.body?.reason || req.query?.reason || 'Soft deleted by admin').trim() || null;
    await prisma.offerPlacement.update({
      where: { id: existing.id },
      data: {
        deletedAt: now,
        deletedById: req.user.userId,
        deleteReason,
      },
    });

    await recordActivityLog({
      organizationId: existing.organizationId || callerOrg,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'OFFER_SOFT_DELETED',
      entityType: 'OfferPlacement',
      entityId: existing.id,
      summary: `Soft-deleted offer/placement ${existing.placementCode || existing.id}`,
      previousValue: { deletedAt: null, offerStatus: existing.offerStatus, placementStatus: existing.placementStatus },
      newValue: { deletedAt: now.toISOString(), deletedById: req.user.userId, deleteReason },
    }).catch(() => null);

    res.status(200).json({ success: true, softDeleted: true, message: 'Offer / placement record moved to archive/recovery bin.' });
  } catch (err: any) {
    console.error('[Delete Offer Error]:', err);
    res.status(500).json({ error: 'Failed to soft delete offer record' });
  }
};
