import { Response } from 'express';
import { AuthRequest } from '../middleware/authMiddleware';
import prisma from '../config/prisma';
import { buildOrgFilter, isSuperAdminUser, isUuid } from '../utils/orgUtils';
import { isAdminUser } from './clientPortalController';
import { computeRecordDiff, recordActivityLog } from '../services/activityHistoryService';
import { ACTIVE_RECORD_FILTER, userHasPermission } from '../services/rbacService';
import {
  buildClientDetailsPayload,
  createClientSubmissionAndSync,
  generateNextClientCode,
  normalizeClientContacts,
  recordClientFeedbackAndSync,
  resolveAuthorizedClient,
  syncMissingClientsForOrg,
} from '../services/clientManagementService';
import { PipelineError } from '../services/pipelineService';

/**
 * GET /api/clients
 * Lists organization Client profiles enriched with job, submission, selection, join, and pending feedback KPIs.
 */
export const listClientsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    await syncMissingClientsForOrg(callerOrg);

    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || '').trim().toLowerCase();

    const [clients, canViewCommercials] = await Promise.all([
      prisma.client.findMany({
        where: {
          ...(superAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) }),
          ...(statusFilter && statusFilter !== 'all' ? { status: statusFilter } : {}),
          AND: [ACTIVE_RECORD_FILTER],
        },
        include: {
          jobs: {
            where: { AND: [ACTIVE_RECORD_FILTER] },
            select: {
              id: true,
              status: true,
              openingsCount: true,
              applications: {
                where: { AND: [ACTIVE_RECORD_FILTER], status: { not: 'archived_orphan' } },
                select: { id: true, currentStage: true, stage: true, submittedAt: true, match_score: true },
              },
            },
          },
          submissions: {
            select: {
              id: true,
              status: true,
              feedbacks: { select: { id: true } },
            },
          },
          feedbacks: { select: { id: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      userHasPermission(req.user, 'CLIENTS.VIEW_COMMERCIALS'),
    ]);

    const formatted = clients
      .map((c) => {
        const allApps = c.jobs.flatMap((j) => j.applications || []);
        const activeJobs = c.jobs.filter((j) =>
          ['active', 'published'].includes(String(j.status || 'active').toLowerCase())
        ).length;
        const submittedApps = allApps.filter((a) =>
          ['SUBMITTED_TO_CLIENT', 'CLIENT_REVIEW', 'INTERVIEW_IN_PROGRESS', 'ROUND_1', 'ROUND_2', 'ROUND_3', 'SELECTED', 'OFFERED', 'JOINED'].includes(
            String(a.currentStage || a.stage || '').toUpperCase()
          )
        ).length;
        const totalSubmissions = Math.max(c.submissions.length, submittedApps);
        const selectedCount = allApps.filter((a) =>
          ['SELECTED', 'OFFERED', 'JOINED'].includes(String(a.currentStage || a.stage || '').toUpperCase())
        ).length;
        const joinedCount = allApps.filter(
          (a) => String(a.currentStage || a.stage || '').toUpperCase() === 'JOINED'
        ).length;
        const respondedSubCount = c.submissions.filter(
          (s) => (s.feedbacks || []).length > 0 || ['SELECTED', 'REJECTED', 'DECLINED'].includes(String(s.status || '').toUpperCase())
        ).length;
        const pendingFeedback = Math.max(0, c.submissions.length - respondedSubCount);
        const contacts = normalizeClientContacts(c.contacts, {
          contactName: c.contactName,
          designation: c.contactDesignation,
          email: c.email,
          phone: c.phone,
        });

        return {
          id: c.id,
          clientCode: c.clientCode,
          portalId: c.portalId,
          name: c.name,
          industry: c.industry,
          website: c.website,
          location: c.location,
          companySize: c.companySize,
          contactName: c.contactName || contacts[0]?.name || null,
          contactDesignation: c.contactDesignation || contacts[0]?.designation || null,
          email: c.email || contacts[0]?.email || null,
          phone: c.phone || contacts[0]?.phone || null,
          contacts,
          agreementStatus: canViewCommercials ? (c.agreementStatus || 'ACTIVE') : 'Restricted (RBAC)',
          paymentTerms: canViewCommercials ? (c.paymentTerms || 'Net 30') : 'Restricted (RBAC)',
          commercialTerms: canViewCommercials ? c.commercialTerms : (c.commercialTerms ? 'Restricted (RBAC)' : null),
          replacementPeriodDays: c.replacementPeriodDays ?? 90,
          status: c.status,
          stats: {
            activeJobs,
            totalJobs: c.jobs.length,
            totalApplications: allApps.length,
            totalSubmissions,
            selectedCandidates: selectedCount,
            joinedCandidates: joinedCount,
            pendingFeedback,
            feedbackCount: c.feedbacks.length,
          },
          createdAt: c.createdAt.toISOString(),
          updatedAt: c.updatedAt.toISOString(),
        };
      })
      .filter((c) => {
        if (!search) return true;
        return [c.clientCode, c.name, c.industry, c.location, c.contactName, c.email, c.phone]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(search));
      });

    res.status(200).json({
      success: true,
      count: formatted.length,
      clients: formatted,
    });
  } catch (err: any) {
    console.error('[List Clients Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to fetch clients' });
  }
};

/**
 * POST /api/clients
 * Creates a full Client profile with company details, contact persons, agreements, payment & replacement terms.
 */
export const createClientController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const body = req.body || {};
    const name = String(body.name || body.clientName || '').trim();
    if (!name || name.length < 2) {
      res.status(400).json({ error: 'Client company name (at least 2 characters) is required.' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const targetOrg =
      isSuperAdminUser(req.user) && body.organizationId ? String(body.organizationId).trim() : callerOrg;
    const normName = name.toLowerCase().replace(/\s+/g, ' ').trim();

    const dup = await prisma.client
      .findFirst({
        where: { organizationId: buildOrgFilter(targetOrg), normalizedName: normName },
      })
      .catch(() => null);
    if (dup) {
      res.status(409).json({ error: `A client named "${dup.name}" already exists (${dup.clientCode || dup.id}).`, client: dup });
      return;
    }

    const contacts = normalizeClientContacts(body.contacts, {
      contactName: body.contactName,
      designation: body.contactDesignation,
      email: body.email,
      phone: body.phone,
    });
    const primaryContact = contacts.find((c) => c.isPrimary) || contacts[0];
    const clientCode = await generateNextClientCode(targetOrg);
    const replacementPeriodDays =
      body.replacementPeriodDays !== undefined && Number.isFinite(Number(body.replacementPeriodDays))
        ? Math.max(0, Math.min(365, Math.round(Number(body.replacementPeriodDays))))
        : 90;

    const parseDateOpt = (v: unknown) => {
      if (!v) return null;
      const d = new Date(String(v));
      return Number.isFinite(d.getTime()) ? d : null;
    };

    const created = await prisma.client.create({
      data: {
        organizationId: targetOrg,
        clientCode,
        name,
        normalizedName: normName,
        industry: body.industry ? String(body.industry).trim() : null,
        website: body.website ? String(body.website).trim() : null,
        location: body.location ? String(body.location).trim() : null,
        address: body.address ? String(body.address).trim() : null,
        companySize: body.companySize ? String(body.companySize).trim() : null,
        gstNumber: body.gstNumber ? String(body.gstNumber).trim() : null,
        contactName: primaryContact?.name || (body.contactName ? String(body.contactName).trim() : null),
        contactDesignation:
          primaryContact?.designation || (body.contactDesignation ? String(body.contactDesignation).trim() : null),
        email: primaryContact?.email || (body.email ? String(body.email).trim() : null),
        phone: primaryContact?.phone || (body.phone ? String(body.phone).trim() : null),
        contacts: contacts as any,
        agreementStatus: body.agreementStatus ? String(body.agreementStatus).toUpperCase().trim() : 'ACTIVE',
        agreementStartDate: parseDateOpt(body.agreementStartDate),
        agreementEndDate: parseDateOpt(body.agreementEndDate),
        paymentTerms: body.paymentTerms ? String(body.paymentTerms).trim() : 'Net 30',
        commercialTerms: body.commercialTerms ? String(body.commercialTerms).trim() : null,
        replacementPeriodDays,
        replacementTerms: body.replacementTerms ? String(body.replacementTerms).trim() : null,
        notes: body.notes ? String(body.notes).trim() : null,
        status: body.status ? String(body.status).toLowerCase().trim() : 'active',
        portalId: body.portalId ? String(body.portalId).trim() : null,
      },
    });

    await recordActivityLog({
      organizationId: targetOrg,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'CREATE_CLIENT',
      entityType: 'Client',
      entityId: created.id,
      summary: `Created client ${clientCode} - ${created.name}`,
      previousValue: null,
      newValue: {
        clientCode,
        name: created.name,
        paymentTerms: created.paymentTerms,
        replacementPeriodDays,
        status: created.status,
      },
      changes: { clientCode, name: created.name, paymentTerms: created.paymentTerms, replacementPeriodDays },
    }).catch(() => null);

    res.status(201).json({
      success: true,
      client: created,
    });
  } catch (err: any) {
    console.error('[Create Client Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to create client' });
  }
};

/**
 * GET /api/clients/:id
 * Returns full Client Details dashboard payload: overview, active jobs, submissions, feedback history & performance.
 */
export const getClientDetailsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    await syncMissingClientsForOrg(callerOrg);

    const idOrCode = decodeURIComponent(String(req.params.id || '').trim());
    const { client, forbidden } = await resolveAuthorizedClient(idOrCode, callerOrg, superAdmin);

    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Client belongs to another organization.' });
      return;
    }
    if (!client) {
      res.status(404).json({ error: 'Client not found.' });
      return;
    }

    const [canViewPii, canViewCommercials] = await Promise.all([
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
      userHasPermission(req.user, 'CLIENTS.VIEW_COMMERCIALS'),
    ]);
    const details = await buildClientDetailsPayload(client, callerOrg, superAdmin, {
      canViewSensitivePii: canViewPii,
      canViewCommercials,
    });
    if (!canViewCommercials && details?.overview) {
      details.overview = {
        ...details.overview,
        gstNumber: details.overview.gstNumber ? 'Restricted (RBAC)' : null,
        paymentTerms: 'Restricted (RBAC)',
        commercialTerms: details.overview.commercialTerms ? 'Restricted (RBAC)' : null,
      };
    }
    res.status(200).json({
      success: true,
      ...details,
    });
  } catch (err: any) {
    console.error('[Get Client Details Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to load client details' });
  }
};

/**
 * PUT / PATCH /api/clients/:id
 * Updates client company info, contacts, agreements, payment terms, replacement period & status.
 */
export const updateClientController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    const idOrCode = decodeURIComponent(String(req.params.id || '').trim());
    const { client: existing, forbidden } = await resolveAuthorizedClient(idOrCode, callerOrg, superAdmin);

    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Client belongs to another organization.' });
      return;
    }
    if (!existing) {
      res.status(404).json({ error: 'Client not found.' });
      return;
    }

    const body = req.body || {};
    const updateData: any = {};

    const nextName = body.name || body.clientName ? String(body.name || body.clientName).trim() : existing.name;
    if (nextName !== existing.name) {
      updateData.name = nextName;
      updateData.normalizedName = nextName.toLowerCase().replace(/\s+/g, ' ').trim();
    }

    const copyStringField = (key: string, bodyKey?: string) => {
      const val = body[bodyKey || key];
      if (val !== undefined) {
        updateData[key] = val ? String(val).trim() : null;
      }
    };

    copyStringField('industry');
    copyStringField('website');
    copyStringField('location');
    copyStringField('address');
    copyStringField('companySize');
    copyStringField('gstNumber');
    copyStringField('contactName');
    copyStringField('contactDesignation');
    copyStringField('email');
    copyStringField('phone');
    copyStringField('paymentTerms');
    copyStringField('commercialTerms');
    copyStringField('replacementTerms');
    copyStringField('notes');

    if (body.contacts !== undefined) {
      const normalized = normalizeClientContacts(body.contacts);
      updateData.contacts = normalized;
      const primary = normalized.find((c) => c.isPrimary) || normalized[0];
      if (primary) {
        updateData.contactName = primary.name;
        updateData.contactDesignation = primary.designation || updateData.contactDesignation || existing.contactDesignation;
        updateData.email = primary.email || updateData.email || existing.email;
        updateData.phone = primary.phone || updateData.phone || existing.phone;
      }
    }

    if (body.agreementStatus !== undefined) {
      updateData.agreementStatus = String(body.agreementStatus || 'ACTIVE').toUpperCase().trim();
    }
    if (body.agreementStartDate !== undefined) {
      const d = body.agreementStartDate ? new Date(String(body.agreementStartDate)) : null;
      updateData.agreementStartDate = d && Number.isFinite(d.getTime()) ? d : null;
    }
    if (body.agreementEndDate !== undefined) {
      const d = body.agreementEndDate ? new Date(String(body.agreementEndDate)) : null;
      updateData.agreementEndDate = d && Number.isFinite(d.getTime()) ? d : null;
    }
    if (body.replacementPeriodDays !== undefined && Number.isFinite(Number(body.replacementPeriodDays))) {
      updateData.replacementPeriodDays = Math.max(0, Math.min(365, Math.round(Number(body.replacementPeriodDays))));
    }
    if (body.status !== undefined) {
      updateData.status = String(body.status || 'active').toLowerCase().trim();
    }

    const updated = await prisma.client.update({
      where: { id: existing.id },
      data: updateData,
    });

    // Propagate client rename cleanly to linked Jobs
    if (updateData.name && updateData.name !== existing.name) {
      await prisma.job
        .updateMany({
          where: { clientId: existing.id },
          data: { client: updateData.name },
        })
        .catch(() => null);
    }

    const diff = computeRecordDiff(
      {
        name: existing.name,
        industry: existing.industry,
        location: existing.location,
        contactName: existing.contactName,
        email: existing.email,
        phone: existing.phone,
        agreementStatus: existing.agreementStatus,
        paymentTerms: existing.paymentTerms,
        replacementPeriodDays: existing.replacementPeriodDays,
        status: existing.status,
      },
      {
        name: updated.name,
        industry: updated.industry,
        location: updated.location,
        contactName: updated.contactName,
        email: updated.email,
        phone: updated.phone,
        agreementStatus: updated.agreementStatus,
        paymentTerms: updated.paymentTerms,
        replacementPeriodDays: updated.replacementPeriodDays,
        status: updated.status,
      }
    );

    await recordActivityLog({
      organizationId: existing.organizationId,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'UPDATE_CLIENT',
      entityType: 'Client',
      entityId: updated.id,
      summary: `Updated client profile ${updated.clientCode || ''} - ${updated.name}`,
      previousValue: diff.previousValue,
      newValue: diff.newValue,
      changes: updateData,
    }).catch(() => null);

    res.status(200).json({
      success: true,
      client: updated,
    });
  } catch (err: any) {
    console.error('[Update Client Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to update client' });
  }
};

/**
 * DELETE /api/clients/:id
 * Soft-deletes a client profile while retaining jobs, feedback, and audit history for recovery.
 */
export const deleteClientController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    const idOrCode = decodeURIComponent(String(req.params.id || '').trim());
    const { client: existing, forbidden } = await resolveAuthorizedClient(idOrCode, callerOrg, superAdmin);

    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Client belongs to another organization.' });
      return;
    }
    if (!existing || existing.deletedAt) {
      res.status(404).json({ error: 'Client not found.' });
      return;
    }

    const now = new Date();
    const deleteReason = String(req.body?.reason || req.query?.reason || 'Soft deleted by admin').trim() || null;
    await prisma.client.update({
      where: { id: existing.id },
      data: {
        deletedAt: now,
        deletedById: req.user.userId,
        deleteReason,
        status: 'deleted',
      },
    });

    await recordActivityLog({
      organizationId: existing.organizationId || callerOrg,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'CLIENT_SOFT_DELETED',
      entityType: 'Client',
      entityId: existing.id,
      summary: `Soft-deleted client ${existing.clientCode || ''} - ${existing.name}`,
      previousValue: { deletedAt: null, status: existing.status, name: existing.name },
      newValue: { deletedAt: now.toISOString(), deletedById: req.user.userId, deleteReason, status: 'deleted' },
    }).catch(() => null);

    res.status(200).json({
      success: true,
      softDeleted: true,
      message: `Client ${existing.name} moved to archive/recovery bin.`,
    });
  } catch (err: any) {
    console.error('[Delete Client Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to soft delete client' });
  }
};

/**
 * POST /api/clients/:id/submissions
 * Submits a candidate to the client for a linked job and updates application state.
 */
export const submitCandidateToClientController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    const idOrCode = decodeURIComponent(String(req.params.id || '').trim());
    const { client, forbidden } = await resolveAuthorizedClient(idOrCode, callerOrg, superAdmin);

    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Client belongs to another organization.' });
      return;
    }
    if (!client) {
      res.status(404).json({ error: 'Client not found.' });
      return;
    }

    const candidateId = String(req.body?.candidateId || '').trim();
    const jobId = String(req.body?.jobId || '').trim();
    if (!isUuid(candidateId) || !isUuid(jobId)) {
      res.status(400).json({ error: 'Valid candidateId and jobId UUIDs are required.' });
      return;
    }

    const submission = await createClientSubmissionAndSync({
      client,
      organizationId: client.organizationId || callerOrg,
      candidateId,
      jobId,
      actor: {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
      },
      recruiterNotes: req.body?.recruiterNotes || req.body?.notes || null,
    });

    res.status(201).json({
      success: true,
      submission,
    });
  } catch (err: any) {
    if (err?.statusCode === 409) {
      res.status(409).json({ error: err.message, code: err.code || 'DUPLICATE_SUBMISSION' });
      return;
    }
    console.error('[Create Client Submission Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to record client submission' });
  }
};

/**
 * POST /api/clients/:id/feedback
 * Records client feedback / response on a submitted candidate and tracks response history.
 */
export const recordClientFeedbackController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    const idOrCode = decodeURIComponent(String(req.params.id || '').trim());
    const { client, forbidden } = await resolveAuthorizedClient(idOrCode, callerOrg, superAdmin);

    if (forbidden) {
      res.status(403).json({ error: 'Forbidden: Client belongs to another organization.' });
      return;
    }
    if (!client) {
      res.status(404).json({ error: 'Client not found.' });
      return;
    }

    const body = req.body || {};
    const candidateId = String(body.candidateId || '').trim();
    const jobId = String(body.jobId || '').trim();
    const decision = String(body.decision || '').trim();

    if (!isUuid(candidateId) || !isUuid(jobId) || !decision) {
      res.status(400).json({ error: 'Valid candidateId, jobId, and decision are required.' });
      return;
    }

    const feedback = await recordClientFeedbackAndSync({
      client,
      organizationId: client.organizationId || callerOrg,
      actor: {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
      },
      applicationId: body.applicationId || null,
      submissionId: body.submissionId || null,
      candidateId,
      jobId,
      decision,
      feedbackType: body.feedbackType || 'CLIENT_RESPONSE',
      roundName: body.roundName || null,
      rating: body.rating !== undefined && body.rating !== '' ? Number(body.rating) : null,
      comments: body.comments || null,
      rejectionReason: body.rejectionReason || null,
      reviewerName: body.reviewerName || null,
      reviewerEmail: body.reviewerEmail || null,
      nextApplicationStage: body.nextApplicationStage || null,
    });

    res.status(201).json({
      success: true,
      feedback,
    });
  } catch (err: any) {
    if (err instanceof PipelineError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    console.error('[Record Client Feedback Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to record client feedback' });
  }
};
