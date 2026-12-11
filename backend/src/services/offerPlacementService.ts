import { ApplicationStage, OfferStatus } from '@prisma/client';
import prisma from '../config/prisma';
import { buildOrgFilter, isSameOrg, isSuperAdminUser, isUuid } from '../utils/orgUtils';
import { validateOfferStatus } from '../utils/dbValidation';
import { deriveAppStatusFromStage, deriveApplicationOutcomeFromStage, recordAppStageOrMutationEvents } from './applicationService';
import { computeRecordDiff, recordActivityLog } from './activityHistoryService';
import { ACTIVE_RECORD_FILTER, resolveAccessScope, sanitizeCandidateForCaller, userHasPermission } from './rbacService';
import { triggerTaskForOfferPlacement } from './taskService';

export const ALLOWED_REPLACEMENT_STATUSES = [
  'NOT_APPLICABLE',
  'ACTIVE',
  'COMPLETED',
  'REPLACEMENT_REQUESTED',
  'REPLACED',
  'WAIVED',
] as const;

export const ALLOWED_INVOICE_STATUSES = [
  'NOT_APPLICABLE',
  'PENDING',
  'RAISED',
  'PAID',
  'OVERDUE',
  'CANCELLED',
] as const;

export const ALLOWED_PLACEMENT_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'ACTIVE',
  'JOINED',
  'COMPLETED',
  'NO_SHOW',
  'DROPPED',
  'CANCELLED',
  'REPLACED',
] as const;

function parseOptionalDate(val: unknown): Date | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function generateNextPlacementCode(organizationId: string): Promise<string> {
  const count = await prisma.offerPlacement
    .count({
      where: {
        organizationId,
        placementCode: { not: null },
      },
    })
    .catch(() => 0);
  return `PLC-${1001 + count}`;
}

const OFFER_INCLUDE = {
  candidate: {
    select: { id: true, candidateCode: true, name: true, email: true, phone: true, current_title: true, location: true },
  },
  job: {
    select: {
      id: true,
      jobCode: true,
      position: true,
      client: true,
      clientId: true,
      status: true,
      clientRecord: { select: { id: true, clientCode: true, name: true, replacementPeriodDays: true, paymentTerms: true } },
    },
  },
  client: {
    select: { id: true, clientCode: true, name: true, replacementPeriodDays: true, paymentTerms: true },
  },
  application: {
    select: {
      id: true,
      applicationCode: true,
      currentStage: true,
      stage: true,
      outcome: true,
      status: true,
      assignedRecruiter: { select: { id: true, name: true, email: true } },
    },
  },
  createdBy: {
    select: { id: true, name: true, email: true },
  },
};

export function formatOfferPlacementDto(row: any, now = new Date()) {
  const expectedJoiningDate = row.expectedJoiningDate ? new Date(row.expectedJoiningDate) : null;
  const actualJoiningDate = row.actualJoiningDate ? new Date(row.actualJoiningDate) : null;
  const replacementStartDate = row.replacementStartDate ? new Date(row.replacementStartDate) : null;
  const replacementEndDate = row.replacementEndDate ? new Date(row.replacementEndDate) : null;

  let effectiveReplacementStatus = String(row.replacementStatus || 'NOT_APPLICABLE').toUpperCase();
  if (
    effectiveReplacementStatus === 'ACTIVE' &&
    replacementEndDate &&
    replacementEndDate.getTime() < now.getTime()
  ) {
    effectiveReplacementStatus = 'COMPLETED';
  }

  const isReplacementActive =
    effectiveReplacementStatus === 'ACTIVE' &&
    Boolean(replacementEndDate && replacementEndDate.getTime() >= now.getTime());
  const replacementRemainingDays =
    isReplacementActive && replacementEndDate
      ? Math.max(0, Math.ceil((replacementEndDate.getTime() - now.getTime()) / 86_400_000))
      : 0;

  const isJoiningOverdue = Boolean(
    row.offerStatus === OfferStatus.ACCEPTED &&
      expectedJoiningDate &&
      expectedJoiningDate.getTime() < now.getTime() &&
      !actualJoiningDate
  );

  const resolvedClient = row.client || row.job?.clientRecord || null;

  return {
    id: row.id,
    placementCode: row.placementCode || null,
    organizationId: row.organizationId,
    applicationId: row.applicationId,
    candidateId: row.candidateId,
    jobId: row.jobId,
    clientId: row.clientId || resolvedClient?.id || null,
    offerStatus: row.offerStatus,
    placementStatus: row.placementStatus || 'PENDING',
    offeredCtc: row.offeredCtc || null,
    billRate: row.billRate || null,
    payRate: row.payRate || null,
    currency: row.currency || 'INR',
    offerDate: row.offerDate ? new Date(row.offerDate).toISOString() : null,
    acceptedAt: row.acceptedAt ? new Date(row.acceptedAt).toISOString() : null,
    rejectedAt: row.rejectedAt ? new Date(row.rejectedAt).toISOString() : null,
    expectedJoiningDate: expectedJoiningDate ? expectedJoiningDate.toISOString() : null,
    actualJoiningDate: actualJoiningDate ? actualJoiningDate.toISOString() : null,
    noShowAt: row.noShowAt ? new Date(row.noShowAt).toISOString() : null,
    droppedAt: row.droppedAt ? new Date(row.droppedAt).toISOString() : null,
    bgvStatus: row.bgvStatus || 'NOT_STARTED',
    declineReason: row.declineReason || null,
    noShowReason: row.noShowReason || null,
    dropoutReason: row.dropoutReason || null,
    replacementPeriodDays: row.replacementPeriodDays ?? resolvedClient?.replacementPeriodDays ?? null,
    replacementStartDate: replacementStartDate ? replacementStartDate.toISOString() : null,
    replacementEndDate: replacementEndDate ? replacementEndDate.toISOString() : null,
    replacementStatus: effectiveReplacementStatus,
    replacementNotes: row.replacementNotes || null,
    isReplacementActive,
    replacementRemainingDays,
    invoiceStatus: row.invoiceStatus || 'NOT_APPLICABLE',
    invoiceNumber: row.invoiceNumber || null,
    invoiceAmount: row.invoiceAmount || null,
    invoiceDate: row.invoiceDate ? new Date(row.invoiceDate).toISOString() : null,
    invoicePaidDate: row.invoicePaidDate ? new Date(row.invoicePaidDate).toISOString() : null,
    notes: row.notes || null,
    isJoiningOverdue,
    candidate: row.candidate || null,
    job: row.job || null,
    client: resolvedClient
      ? {
          id: resolvedClient.id,
          clientCode: resolvedClient.clientCode || null,
          name: resolvedClient.name,
          replacementPeriodDays: resolvedClient.replacementPeriodDays ?? 90,
          paymentTerms: resolvedClient.paymentTerms || 'Net 30',
        }
      : row.job?.client
      ? { id: null, clientCode: null, name: row.job.client, replacementPeriodDays: 90, paymentTerms: 'Net 30' }
      : null,
    application: row.application || null,
    createdBy: row.createdBy || null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export interface UpsertOfferPlacementInput {
  applicationId: string;
  body: Record<string, any>;
  caller: {
    userId: string;
    email?: string | null;
    role?: string | null;
    organizationId?: string | null;
  };
}

/**
 * Creates or updates an Offer & Placement record strictly linked to a CandidateApplication,
 * enforcing lifecycle transitions (Offer Accepted -> Joining Confirmation Task; Candidate Joined ->
 * Placement record + Application JOINED sync + Replacement Period tracking; No-Show / Dropout handling).
 */
export async function upsertOfferAndPlacementForApplication(params: UpsertOfferPlacementInput) {
  const { applicationId, body, caller } = params;
  const callerOrg = caller.organizationId || 'org-tasknera';
  const superAdmin = isSuperAdminUser(caller);

  const existingApp = await prisma.candidateApplication.findUnique({
    where: { id: applicationId },
    include: {
      candidate: { select: { id: true, name: true } },
      job: {
        select: {
          id: true,
          position: true,
          client: true,
          clientId: true,
          clientRecord: { select: { id: true, name: true, replacementPeriodDays: true } },
        },
      },
      offerPlacement: true,
    },
  });

  if (!existingApp) {
    const err: any = new Error('Application not found.');
    err.statusCode = 404;
    throw err;
  }

  const appOrg = existingApp.organizationId || callerOrg;
  if (!superAdmin && !isSameOrg(appOrg, callerOrg)) {
    const err: any = new Error('Forbidden: Application belongs to another organization.');
    err.statusCode = 403;
    throw err;
  }

  const existingOffer = existingApp.offerPlacement || null;
  const offerStatus = validateOfferStatus(body.offerStatus || existingOffer?.offerStatus || 'DRAFT');
  const now = new Date();

  const offerDate =
    body.offerDate !== undefined ? parseOptionalDate(body.offerDate) : existingOffer?.offerDate ?? now;
  const expectedJoiningDate =
    body.expectedJoiningDate !== undefined
      ? parseOptionalDate(body.expectedJoiningDate)
      : existingOffer?.expectedJoiningDate ?? null;

  let actualJoiningDate =
    body.actualJoiningDate !== undefined
      ? parseOptionalDate(body.actualJoiningDate)
      : existingOffer?.actualJoiningDate ?? null;
  if (offerStatus === OfferStatus.JOINED && !actualJoiningDate) {
    actualJoiningDate = expectedJoiningDate && expectedJoiningDate <= now ? expectedJoiningDate : now;
  }

  // Timestamps & reasons for Accept / Reject / No-Show / Dropout
  let acceptedAt =
    body.acceptedAt !== undefined ? parseOptionalDate(body.acceptedAt) : existingOffer?.acceptedAt ?? null;
  if ((offerStatus === OfferStatus.ACCEPTED || offerStatus === OfferStatus.JOINED) && !acceptedAt) {
    acceptedAt = now;
  }

  let rejectedAt =
    body.rejectedAt !== undefined ? parseOptionalDate(body.rejectedAt) : existingOffer?.rejectedAt ?? null;
  if ((offerStatus === OfferStatus.DECLINED || offerStatus === OfferStatus.WITHDRAWN) && !rejectedAt) {
    rejectedAt = now;
  }

  let noShowAt =
    body.noShowAt !== undefined ? parseOptionalDate(body.noShowAt) : existingOffer?.noShowAt ?? null;
  if (offerStatus === OfferStatus.NO_SHOW && !noShowAt) {
    noShowAt = now;
  }

  let droppedAt =
    body.droppedAt !== undefined ? parseOptionalDate(body.droppedAt) : existingOffer?.droppedAt ?? null;
  if (offerStatus === OfferStatus.DROPPED && !droppedAt) {
    droppedAt = now;
  }

  const declineReason =
    body.declineReason !== undefined
      ? body.declineReason
        ? String(body.declineReason).trim()
        : null
      : existingOffer?.declineReason ?? null;
  const noShowReason =
    body.noShowReason !== undefined
      ? body.noShowReason
        ? String(body.noShowReason).trim()
        : null
      : existingOffer?.noShowReason ?? null;
  const dropoutReason =
    body.dropoutReason !== undefined
      ? body.dropoutReason
        ? String(body.dropoutReason).trim()
        : null
      : existingOffer?.dropoutReason ?? null;

  // Placement Code & Placement Status
  let placementCode = existingOffer?.placementCode || null;
  if (offerStatus === OfferStatus.JOINED && !placementCode) {
    placementCode = await generateNextPlacementCode(appOrg);
  }

  let placementStatus = existingOffer?.placementStatus || 'PENDING';
  if (body.placementStatus && (ALLOWED_PLACEMENT_STATUSES as readonly string[]).includes(String(body.placementStatus).toUpperCase().trim())) {
    placementStatus = String(body.placementStatus).toUpperCase().trim();
  } else {
    if (offerStatus === OfferStatus.JOINED) placementStatus = 'ACTIVE';
    else if (offerStatus === OfferStatus.ACCEPTED) placementStatus = 'CONFIRMED';
    else if (offerStatus === OfferStatus.NO_SHOW) placementStatus = 'NO_SHOW';
    else if (offerStatus === OfferStatus.DROPPED) placementStatus = 'DROPPED';
    else if (offerStatus === OfferStatus.DECLINED || offerStatus === OfferStatus.WITHDRAWN) placementStatus = 'CANCELLED';
    else placementStatus = 'PENDING';
  }

  // Client & Replacement Period Tracking
  const resolvedClientId =
    body.clientId && isUuid(String(body.clientId))
      ? String(body.clientId)
      : existingOffer?.clientId || existingApp.job?.clientId || existingApp.job?.clientRecord?.id || null;

  const clientDefaultReplacementDays =
    existingApp.job?.clientRecord?.replacementPeriodDays !== undefined && existingApp.job?.clientRecord?.replacementPeriodDays !== null
      ? Number(existingApp.job.clientRecord.replacementPeriodDays)
      : 90;

  let replacementPeriodDays =
    body.replacementPeriodDays !== undefined && body.replacementPeriodDays !== null && body.replacementPeriodDays !== ''
      ? Math.max(0, Math.min(730, Math.round(Number(body.replacementPeriodDays))))
      : existingOffer?.replacementPeriodDays ?? clientDefaultReplacementDays;

  if (!Number.isFinite(replacementPeriodDays)) {
    replacementPeriodDays = clientDefaultReplacementDays;
  }

  let replacementStartDate =
    body.replacementStartDate !== undefined
      ? parseOptionalDate(body.replacementStartDate)
      : existingOffer?.replacementStartDate ?? null;
  let replacementEndDate =
    body.replacementEndDate !== undefined
      ? parseOptionalDate(body.replacementEndDate)
      : existingOffer?.replacementEndDate ?? null;
  let replacementStatus = existingOffer?.replacementStatus || 'NOT_APPLICABLE';

  if (body.replacementStatus && (ALLOWED_REPLACEMENT_STATUSES as readonly string[]).includes(String(body.replacementStatus).toUpperCase().trim())) {
    replacementStatus = String(body.replacementStatus).toUpperCase().trim();
  } else if (offerStatus === OfferStatus.JOINED) {
    const startBase = replacementStartDate || actualJoiningDate || now;
    replacementStartDate = startBase;
    if (replacementPeriodDays > 0) {
      replacementEndDate = replacementEndDate || new Date(startBase.getTime() + replacementPeriodDays * 86_400_000);
      replacementStatus = replacementEndDate.getTime() < now.getTime() ? 'COMPLETED' : 'ACTIVE';
    } else {
      replacementStatus = 'NOT_APPLICABLE';
    }
  } else if ((offerStatus === OfferStatus.DROPPED || offerStatus === OfferStatus.NO_SHOW) && existingOffer?.replacementStatus === 'ACTIVE') {
    replacementStatus = 'REPLACEMENT_REQUESTED';
  }

  const replacementNotes =
    body.replacementNotes !== undefined
      ? body.replacementNotes
        ? String(body.replacementNotes).trim()
        : null
      : existingOffer?.replacementNotes ?? null;

  // Invoice tracking
  let invoiceStatus = existingOffer?.invoiceStatus || 'NOT_APPLICABLE';
  if (body.invoiceStatus && (ALLOWED_INVOICE_STATUSES as readonly string[]).includes(String(body.invoiceStatus).toUpperCase().trim())) {
    invoiceStatus = String(body.invoiceStatus).toUpperCase().trim();
  } else if (offerStatus === OfferStatus.JOINED && invoiceStatus === 'NOT_APPLICABLE') {
    invoiceStatus = 'PENDING';
  }

  const invoiceNumber =
    body.invoiceNumber !== undefined
      ? body.invoiceNumber
        ? String(body.invoiceNumber).trim()
        : null
      : existingOffer?.invoiceNumber ?? null;
  const invoiceAmount =
    body.invoiceAmount !== undefined
      ? body.invoiceAmount
        ? String(body.invoiceAmount).trim()
        : null
      : existingOffer?.invoiceAmount ?? null;
  let invoiceDate =
    body.invoiceDate !== undefined ? parseOptionalDate(body.invoiceDate) : existingOffer?.invoiceDate ?? null;
  if ((invoiceStatus === 'RAISED' || invoiceStatus === 'PAID') && !invoiceDate) {
    invoiceDate = now;
  }
  let invoicePaidDate =
    body.invoicePaidDate !== undefined ? parseOptionalDate(body.invoicePaidDate) : existingOffer?.invoicePaidDate ?? null;
  if (invoiceStatus === 'PAID' && !invoicePaidDate) {
    invoicePaidDate = now;
  }

  const offer = await prisma.offerPlacement.upsert({
    where: { applicationId: existingApp.id },
    update: {
      placementCode,
      clientId: resolvedClientId,
      offerStatus,
      placementStatus,
      ...(body.offeredCtc !== undefined ? { offeredCtc: body.offeredCtc ? String(body.offeredCtc).trim() : null } : {}),
      ...(body.billRate !== undefined ? { billRate: body.billRate ? String(body.billRate).trim() : null } : {}),
      ...(body.payRate !== undefined ? { payRate: body.payRate ? String(body.payRate).trim() : null } : {}),
      ...(body.currency !== undefined ? { currency: String(body.currency || 'INR').trim() } : {}),
      offerDate,
      acceptedAt,
      rejectedAt,
      expectedJoiningDate,
      actualJoiningDate,
      noShowAt,
      droppedAt,
      ...(body.bgvStatus !== undefined ? { bgvStatus: String(body.bgvStatus || 'NOT_STARTED').trim() } : {}),
      declineReason,
      noShowReason,
      dropoutReason,
      replacementPeriodDays,
      replacementStartDate,
      replacementEndDate,
      replacementStatus,
      replacementNotes,
      invoiceStatus,
      invoiceNumber,
      invoiceAmount,
      invoiceDate,
      invoicePaidDate,
      ...(body.notes !== undefined ? { notes: body.notes ? String(body.notes).trim() : null } : {}),
    },
    create: {
      organizationId: appOrg,
      placementCode,
      applicationId: existingApp.id,
      candidateId: existingApp.candidate_id,
      jobId: existingApp.job_id,
      clientId: resolvedClientId,
      createdById: isUuid(caller.userId) ? caller.userId : null,
      offerStatus,
      placementStatus,
      offeredCtc: body.offeredCtc ? String(body.offeredCtc).trim() : null,
      billRate: body.billRate ? String(body.billRate).trim() : null,
      payRate: body.payRate ? String(body.payRate).trim() : null,
      currency: body.currency ? String(body.currency).trim() : 'INR',
      offerDate,
      acceptedAt,
      rejectedAt,
      expectedJoiningDate,
      actualJoiningDate,
      noShowAt,
      droppedAt,
      bgvStatus: body.bgvStatus ? String(body.bgvStatus).trim() : 'NOT_STARTED',
      declineReason,
      noShowReason,
      dropoutReason,
      replacementPeriodDays,
      replacementStartDate,
      replacementEndDate,
      replacementStatus,
      replacementNotes,
      invoiceStatus,
      invoiceNumber,
      invoiceAmount,
      invoiceDate,
      invoicePaidDate,
      notes: body.notes ? String(body.notes).trim() : null,
    },
    include: OFFER_INCLUDE,
  });

  // Synchronize Application stage & outcome strictly on this application
  let targetStage: ApplicationStage | null = null;
  if (offerStatus === OfferStatus.EXTENDED || offerStatus === OfferStatus.ACCEPTED) {
    targetStage = ApplicationStage.OFFERED;
  } else if (offerStatus === OfferStatus.JOINED) {
    targetStage = ApplicationStage.JOINED;
  } else if (offerStatus === OfferStatus.DECLINED) {
    targetStage = ApplicationStage.REJECTED;
  } else if (offerStatus === OfferStatus.WITHDRAWN) {
    targetStage = ApplicationStage.WITHDRAWN;
  } else if (offerStatus === OfferStatus.NO_SHOW || offerStatus === OfferStatus.DROPPED) {
    targetStage = ApplicationStage.DROPPED;
  }

  const appUpdateData: Record<string, any> = {};
  if (targetStage) {
    appUpdateData.currentStage = targetStage;
    appUpdateData.stage = String(targetStage);
    appUpdateData.outcome = deriveApplicationOutcomeFromStage(targetStage);
    appUpdateData.status = deriveAppStatusFromStage(targetStage);
    if (existingApp.currentStage !== targetStage) {
      appUpdateData.stageEnteredAt = now;
    }
    if (targetStage === ApplicationStage.OFFERED && !existingApp.offeredAt) {
      appUpdateData.offeredAt = now;
    }
    if (targetStage === ApplicationStage.JOINED) {
      appUpdateData.joinedAt = actualJoiningDate || now;
      appUpdateData.closedAt = now;
    }
    if (
      targetStage === ApplicationStage.REJECTED ||
      targetStage === ApplicationStage.WITHDRAWN ||
      targetStage === ApplicationStage.DROPPED
    ) {
      appUpdateData.closedAt = now;
      const reasonText = declineReason || noShowReason || dropoutReason;
      if (reasonText) appUpdateData.rejectionReason = reasonText;
    }
  }

  if (Object.keys(appUpdateData).length > 0) {
    await prisma.candidateApplication.update({
      where: { id: existingApp.id },
      data: appUpdateData,
    });
  }

  const eventTitle =
    offerStatus === OfferStatus.JOINED
      ? `Candidate Joined — Placement ${placementCode || 'Created'} (Replacement: ${replacementPeriodDays}d)`
      : offerStatus === OfferStatus.NO_SHOW
      ? `Candidate No-Show Recorded${noShowReason ? `: ${noShowReason}` : ''}`
      : offerStatus === OfferStatus.DROPPED
      ? `Candidate Dropout Recorded${dropoutReason ? `: ${dropoutReason}` : ''}`
      : offerStatus === OfferStatus.ACCEPTED
      ? `Offer Accepted${expectedJoiningDate ? ` (Expected Joining: ${expectedJoiningDate.toISOString().slice(0, 10)})` : ''}`
      : offerStatus === OfferStatus.DECLINED
      ? `Offer Rejected${declineReason ? `: ${declineReason}` : ''}`
      : `Offer ${offerStatus}`;

  await recordAppStageOrMutationEvents({
    organizationId: appOrg,
    applicationId: existingApp.id,
    candidateId: existingApp.candidate_id,
    jobId: existingApp.job_id,
    fromStage: String(existingApp.currentStage || existingApp.stage),
    toStage: targetStage || existingApp.currentStage,
    eventType: offerStatus === OfferStatus.JOINED ? 'CANDIDATE_JOINED' : existingOffer ? 'OFFER_UPDATED' : 'OFFER_CREATED',
    title: eventTitle,
    description: offer.notes || (offer.offeredCtc ? `Offered CTC: ${offer.offeredCtc}` : null),
    actorId: caller.userId,
    actorEmail: caller.email,
    actorRole: caller.role,
    metadata: {
      offerId: offer.id,
      placementCode,
      offerStatus: offer.offerStatus,
      placementStatus: offer.placementStatus,
      replacementStatus: offer.replacementStatus,
      replacementPeriodDays: offer.replacementPeriodDays,
      invoiceStatus: offer.invoiceStatus,
      expectedJoiningDate: offer.expectedJoiningDate ? offer.expectedJoiningDate.toISOString() : null,
      actualJoiningDate: offer.actualJoiningDate ? offer.actualJoiningDate.toISOString() : null,
    },
  }).catch(() => null);

  const offerDiff = computeRecordDiff(
    existingOffer
      ? {
          offerStatus: existingOffer.offerStatus,
          placementStatus: existingOffer.placementStatus,
          offeredCtc: existingOffer.offeredCtc,
          replacementStatus: existingOffer.replacementStatus,
          invoiceStatus: existingOffer.invoiceStatus,
          expectedJoiningDate: existingOffer.expectedJoiningDate,
          actualJoiningDate: existingOffer.actualJoiningDate,
        }
      : null,
    {
      offerStatus: offer.offerStatus,
      placementStatus: offer.placementStatus,
      offeredCtc: offer.offeredCtc,
      replacementStatus: offer.replacementStatus,
      invoiceStatus: offer.invoiceStatus,
      expectedJoiningDate: offer.expectedJoiningDate,
      actualJoiningDate: offer.actualJoiningDate,
    }
  );

  await recordActivityLog({
    organizationId: appOrg,
    actorId: caller.userId,
    actorEmail: caller.email,
    actorRole: caller.role,
    action: offerStatus === OfferStatus.JOINED ? 'PLACEMENT_JOINED' : existingOffer ? 'OFFER_PLACEMENT_UPDATED' : 'OFFER_CREATED',
    entityType: 'OfferPlacement',
    entityId: offer.id,
    summary: `${existingApp.candidate?.name || 'Candidate'} (${existingApp.job?.position || 'Role'}): ${eventTitle}`,
    previousValue: offerDiff.previousValue,
    newValue: offerDiff.newValue,
    changes: {
      applicationId: existingApp.id,
      placementCode,
      offerStatus,
      placementStatus,
      replacementStatus,
      invoiceStatus,
    },
  }).catch(() => null);

  // Trigger automated tasks (Joining Confirmation on ACCEPTED + Joining Approaching check)
  await triggerTaskForOfferPlacement({
    offerId: offer.id,
    offerStatus: offer.offerStatus,
    applicationId: existingApp.id,
    candidateId: existingApp.candidate_id,
    jobId: existingApp.job_id,
    organizationId: appOrg,
    expectedJoiningDate: offer.expectedJoiningDate,
    actor: {
      userId: caller.userId,
      email: caller.email,
      role: caller.role,
      organizationId: appOrg,
    },
  }).catch((err) => console.warn('[OfferPlacement Task Trigger] Non-fatal:', err));

  return formatOfferPlacementDto(offer, now);
}

export async function listOffersAndPlacementsForCaller(
  caller: {
    userId: string;
    role?: string | null;
    email?: string | null;
    organizationId?: string | null;
    team?: string | null;
    assignedTeams?: string[] | null;
    managerId?: string | null;
  },
  query: {
    offerStatus?: string;
    placementStatus?: string;
    replacementStatus?: string;
    invoiceStatus?: string;
    clientId?: string;
    jobId?: string;
    search?: string;
  }
) {
  const callerOrg = caller.organizationId || 'org-tasknera';
  const superAdmin = isSuperAdminUser(caller);
  const [scope, canViewPii] = await Promise.all([
    resolveAccessScope(caller as any),
    userHasPermission(caller as any, 'CANDIDATES.VIEW_SENSITIVE_PII'),
  ]);

  const where: any = { AND: [ACTIVE_RECORD_FILTER] };
  if (!superAdmin) {
    where.organizationId = buildOrgFilter(callerOrg);
  }
  if (query.clientId && isUuid(query.clientId)) where.clientId = query.clientId;
  if (query.jobId && isUuid(query.jobId)) where.jobId = query.jobId;

  const rows = await prisma.offerPlacement.findMany({
    where,
    include: OFFER_INCLUDE,
    orderBy: [{ updatedAt: 'desc' }],
    take: 500,
  });

  const scopedRows = rows.filter((r: any) => {
    if (scope.isAdmin) return true;
    const ownerIds = [
      r.createdById,
      r.application?.assignedRecruiterId,
      r.job?.created_by,
      r.job?.ownerId,
      r.candidate?.created_by,
    ]
      .filter(Boolean)
      .map(String);
    if (scope.isRecruiter) {
      return ownerIds.includes(scope.userId);
    }
    if (ownerIds.length === 0) return true;
    return ownerIds.some((id) => scope.teamUserIds.has(id));
  });

  const now = new Date();
  const formatted = scopedRows.map((r: any) => {
    const dto = formatOfferPlacementDto(r, now);
    return dto.candidate
      ? { ...dto, candidate: sanitizeCandidateForCaller(dto.candidate, canViewPii) }
      : dto;
  });

  const kpis = {
    total: formatted.length,
    extended: formatted.filter((o) => o.offerStatus === 'EXTENDED').length,
    accepted: formatted.filter((o) => o.offerStatus === 'ACCEPTED').length,
    declined: formatted.filter((o) => o.offerStatus === 'DECLINED' || o.offerStatus === 'WITHDRAWN').length,
    joined: formatted.filter((o) => o.offerStatus === 'JOINED').length,
    noShow: formatted.filter((o) => o.offerStatus === 'NO_SHOW').length,
    dropped: formatted.filter((o) => o.offerStatus === 'DROPPED').length,
    activeReplacements: formatted.filter((o) => o.isReplacementActive).length,
    replacementRequested: formatted.filter((o) => o.replacementStatus === 'REPLACEMENT_REQUESTED').length,
    invoicesRaised: formatted.filter((o) => o.invoiceStatus === 'RAISED').length,
    invoicesPaid: formatted.filter((o) => o.invoiceStatus === 'PAID').length,
    invoicesPending: formatted.filter((o) => o.offerStatus === 'JOINED' && o.invoiceStatus === 'PENDING').length,
  };

  let filtered = formatted;
  if (query.offerStatus && query.offerStatus !== 'ALL') {
    const st = String(query.offerStatus).toUpperCase().trim();
    filtered = filtered.filter((o) => o.offerStatus === st);
  }
  if (query.placementStatus && query.placementStatus !== 'ALL') {
    const ps = String(query.placementStatus).toUpperCase().trim();
    filtered = filtered.filter((o) => o.placementStatus === ps);
  }
  if (query.replacementStatus && query.replacementStatus !== 'ALL') {
    const rs = String(query.replacementStatus).toUpperCase().trim();
    filtered = filtered.filter((o) => o.replacementStatus === rs);
  }
  if (query.invoiceStatus && query.invoiceStatus !== 'ALL') {
    const is = String(query.invoiceStatus).toUpperCase().trim();
    filtered = filtered.filter((o) => o.invoiceStatus === is);
  }

  const q = String(query.search || '').trim().toLowerCase();
  if (q) {
    filtered = filtered.filter((o) =>
      [
        o.placementCode,
        o.offeredCtc,
        o.invoiceNumber,
        o.candidate?.name,
        o.candidate?.candidateCode,
        o.job?.position,
        o.job?.jobCode,
        o.client?.name,
        o.application?.applicationCode,
      ]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q))
    );
  }

  return { offers: filtered, kpis };
}
