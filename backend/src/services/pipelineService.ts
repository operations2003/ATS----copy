import { ApplicationStage } from '@prisma/client';
import prisma from '../config/prisma';
import {
  buildOrgFilter,
  isSameOrg,
  isSuperAdminUser,
  isUuid,
} from '../utils/orgUtils';
import {
  APPLICATION_OUTCOMES,
  deriveAppStatusFromStage,
  deriveApplicationOutcomeFromStage,
  normalizeToApplicationStage,
  recordAppStageOrMutationEvents,
} from './applicationService';
import { recordActivityLog } from './activityHistoryService';
import {
  ACTIVE_RECORD_FILTER,
  AccessScopeContext,
  resolveAccessScope,
  resolveCanonicalRoleTier,
  sanitizeCandidateForCaller,
  userHasPermission,
} from './rbacService';
import { triggerTaskForStageTransition } from './taskService';
import { withIdentityLock } from './candidateLifecycleService';

export interface PipelineStageDefinition {
  id: string;
  label: string;
  dbStages: ApplicationStage[];
  defaultDbStage: ApplicationStage;
  slaDays: number | null;
  requiresConfirmation: boolean;
  requiresAdminApproval: boolean;
  requiresReasonOnStages: ApplicationStage[];
}

export const PIPELINE_COLUMNS: PipelineStageDefinition[] = [
  {
    id: 'NEW_CV',
    label: 'New CV',
    dbStages: [ApplicationStage.NEW_CV, ApplicationStage.SOURCED],
    defaultDbStage: ApplicationStage.NEW_CV,
    slaDays: 2,
    requiresConfirmation: false,
    requiresAdminApproval: false,
    requiresReasonOnStages: [],
  },
  {
    id: 'AI_SCREENING',
    label: 'AI Screening',
    dbStages: [ApplicationStage.AI_SCREENING, ApplicationStage.SCREENING],
    defaultDbStage: ApplicationStage.AI_SCREENING,
    slaDays: 2,
    requiresConfirmation: false,
    requiresAdminApproval: false,
    requiresReasonOnStages: [],
  },
  {
    id: 'RECRUITER_REVIEW',
    label: 'Recruiter Review',
    dbStages: [ApplicationStage.RECRUITER_REVIEW],
    defaultDbStage: ApplicationStage.RECRUITER_REVIEW,
    slaDays: 3,
    requiresConfirmation: false,
    requiresAdminApproval: false,
    requiresReasonOnStages: [],
  },
  {
    id: 'SHORTLISTED',
    label: 'Shortlisted',
    dbStages: [ApplicationStage.SHORTLISTED],
    defaultDbStage: ApplicationStage.SHORTLISTED,
    slaDays: 3,
    requiresConfirmation: true,
    requiresAdminApproval: true,
    requiresReasonOnStages: [],
  },
  {
    id: 'SUBMITTED_TO_CLIENT',
    label: 'Submitted to Client',
    dbStages: [ApplicationStage.SUBMITTED_TO_CLIENT],
    defaultDbStage: ApplicationStage.SUBMITTED_TO_CLIENT,
    slaDays: 4,
    requiresConfirmation: true,
    requiresAdminApproval: false,
    requiresReasonOnStages: [],
  },
  {
    id: 'CLIENT_REVIEW',
    label: 'Client Review',
    dbStages: [ApplicationStage.CLIENT_REVIEW],
    defaultDbStage: ApplicationStage.CLIENT_REVIEW,
    slaDays: 5,
    requiresConfirmation: false,
    requiresAdminApproval: false,
    requiresReasonOnStages: [],
  },
  {
    id: 'INTERVIEW_IN_PROGRESS',
    label: 'Interview in Progress',
    dbStages: [
      ApplicationStage.INTERVIEW_IN_PROGRESS,
      ApplicationStage.ROUND_1,
      ApplicationStage.ROUND_2,
      ApplicationStage.ROUND_3,
    ],
    defaultDbStage: ApplicationStage.INTERVIEW_IN_PROGRESS,
    slaDays: 7,
    requiresConfirmation: true,
    requiresAdminApproval: false,
    requiresReasonOnStages: [],
  },
  {
    id: 'SELECTED_REJECTED',
    label: 'Selected / Rejected',
    dbStages: [ApplicationStage.SELECTED, ApplicationStage.REJECTED],
    defaultDbStage: ApplicationStage.SELECTED,
    slaDays: 3,
    requiresConfirmation: true,
    requiresAdminApproval: true,
    requiresReasonOnStages: [ApplicationStage.REJECTED],
  },
  {
    id: 'OFFERED',
    label: 'Offer',
    dbStages: [ApplicationStage.OFFERED],
    defaultDbStage: ApplicationStage.OFFERED,
    slaDays: 5,
    requiresConfirmation: true,
    requiresAdminApproval: true,
    requiresReasonOnStages: [],
  },
  {
    id: 'JOINED',
    label: 'Joined',
    dbStages: [ApplicationStage.JOINED],
    defaultDbStage: ApplicationStage.JOINED,
    slaDays: null,
    requiresConfirmation: true,
    requiresAdminApproval: true,
    requiresReasonOnStages: [],
  },
  {
    id: 'DROPPED_WITHDRAWN_HOLD',
    label: 'Dropped / Withdrawn / On Hold',
    dbStages: [ApplicationStage.DROPPED, ApplicationStage.WITHDRAWN, ApplicationStage.ON_HOLD],
    defaultDbStage: ApplicationStage.ON_HOLD,
    slaDays: 14,
    requiresConfirmation: true,
    requiresAdminApproval: false,
    requiresReasonOnStages: [ApplicationStage.DROPPED, ApplicationStage.WITHDRAWN],
  },
];

export const STAGE_LABELS: Record<string, string> = {
  NEW_CV: 'New CV',
  SOURCED: 'New CV',
  AI_SCREENING: 'AI Screening',
  SCREENING: 'AI Screening',
  RECRUITER_REVIEW: 'Recruiter Review',
  SHORTLISTED: 'Shortlisted',
  SUBMITTED_TO_CLIENT: 'Submitted to Client',
  CLIENT_REVIEW: 'Client Review',
  INTERVIEW_IN_PROGRESS: 'Interview in Progress',
  ROUND_1: 'Interview in Progress',
  ROUND_2: 'Interview in Progress',
  ROUND_3: 'Interview in Progress',
  SELECTED: 'Selected',
  REJECTED: 'Rejected',
  OFFERED: 'Offer',
  JOINED: 'Joined',
  DROPPED: 'Dropped',
  WITHDRAWN: 'Withdrawn',
  ON_HOLD: 'On Hold',
};

const TERMINAL_STAGES = new Set<string>([
  ApplicationStage.REJECTED,
  ApplicationStage.JOINED,
  ApplicationStage.DROPPED,
  ApplicationStage.WITHDRAWN,
]);

const REASON_REQUIRED_STAGES = new Set<string>([
  ApplicationStage.REJECTED,
  ApplicationStage.DROPPED,
  ApplicationStage.WITHDRAWN,
]);

const PROTECTED_APPROVAL_STAGES = new Set<string>([
  ApplicationStage.SHORTLISTED,
  ApplicationStage.SELECTED,
  ApplicationStage.OFFERED,
  ApplicationStage.JOINED,
]);

export class PipelineError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, message: string, code = 'PIPELINE_ERROR') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function mapDbStageToPipelineColumn(dbStage?: string | null): string {
  const normalized = normalizeToApplicationStage(dbStage);
  for (const col of PIPELINE_COLUMNS) {
    if (col.dbStages.includes(normalized)) {
      return col.id;
    }
  }
  return 'NEW_CV';
}

export function resolveStageSlaDays(dbStage?: string | null): number | null {
  const normalized = normalizeToApplicationStage(dbStage);
  if (TERMINAL_STAGES.has(normalized)) return null;
  const col = PIPELINE_COLUMNS.find((c) => c.dbStages.includes(normalized));
  return col?.slaDays ?? 3;
}

export function computeStageTiming(stageEnteredAt?: Date | string | null, dbStage?: string | null) {
  const entered = stageEnteredAt ? new Date(stageEnteredAt) : new Date();
  const validEntered = Number.isFinite(entered.getTime()) ? entered : new Date();
  const diffMs = Math.max(0, Date.now() - validEntered.getTime());
  const daysPending = Math.floor(diffMs / 86_400_000);
  const slaDays = resolveStageSlaDays(dbStage);
  const isOverdue = Boolean(slaDays !== null && daysPending > slaDays);
  const overdueDays = isOverdue && slaDays !== null ? daysPending - slaDays : 0;

  return {
    stageEnteredAt: validEntered.toISOString(),
    daysPending,
    slaDays,
    isOverdue,
    overdueDays,
  };
}

export function isPipelineApprovalAuthorized(role?: string | null): boolean {
  const tier = resolveCanonicalRoleTier(role);
  return tier === 'ADMIN' || tier === 'MANAGER' || tier === 'TEAM_LEAD';
}

export function canPerformBulkPipelineActions(role?: string | null): boolean {
  const tier = resolveCanonicalRoleTier(role);
  return tier === 'ADMIN' || tier === 'MANAGER' || tier === 'TEAM_LEAD';
}

const FINAL_APPROVAL_STAGES = new Set<string>([
  ApplicationStage.SELECTED,
  ApplicationStage.OFFERED,
  ApplicationStage.JOINED,
]);

function canScopeAccessApplication(
  scope: AccessScopeContext,
  existing: {
    assignedRecruiterId?: string | null;
    candidate?: { created_by?: string | null } | null;
    job?: {
      created_by?: string | null;
      ownerId?: string | null;
      recruiters?: Array<{ userId: string }>;
    } | null;
  }
): boolean {
  if (scope.isAdmin) return true;
  const allowedIds = scope.teamUserIds;
  const appRecruiter = existing.assignedRecruiterId ? String(existing.assignedRecruiterId) : '';
  const jobRecruiters = Array.isArray(existing.job?.recruiters)
    ? existing.job!.recruiters.map((r) => String(r.userId))
    : [];
  const jobCreator = existing.job?.created_by ? String(existing.job.created_by) : '';
  const jobOwner = existing.job?.ownerId ? String(existing.job.ownerId) : '';
  const candCreator = existing.candidate?.created_by ? String(existing.candidate.created_by) : '';

  if (scope.isRecruiter) {
    return (
      appRecruiter === scope.userId ||
      jobRecruiters.includes(scope.userId) ||
      jobCreator === scope.userId ||
      jobOwner === scope.userId ||
      candCreator === scope.userId
    );
  }

  // Manager / Team Lead: allow records owned/assigned within their team or unassigned legacy org records
  const hasExplicitOwner = Boolean(
    appRecruiter || jobRecruiters.length > 0 || jobCreator || jobOwner || candCreator
  );
  if (!hasExplicitOwner) return true;

  return Boolean(
    (appRecruiter && allowedIds.has(appRecruiter)) ||
    jobRecruiters.some((id) => allowedIds.has(id)) ||
    (jobCreator && allowedIds.has(jobCreator)) ||
    (jobOwner && allowedIds.has(jobOwner)) ||
    (candCreator && allowedIds.has(candCreator))
  );
}

export interface TransitionStageParams {
  applicationId: string;
  targetStage: string;
  actor: {
    userId: string;
    email?: string | null;
    name?: string | null;
    role?: string | null;
    organizationId?: string | null;
    team?: string | null;
    assignedTeams?: string[] | null;
    managerId?: string | null;
  };
  reason?: string | null;
  note?: string | null;
  assignedRecruiterId?: string | null;
  currentRound?: string | null;
  expectedStage?: string | null;
  isBulkAction?: boolean;
}

/**
 * Transitions a single CandidateApplication cleanly across the 11-stage workflow,
 * validating org access, workflow approvals, mandatory rejection/dropout reasons,
 * enforcing optimistic concurrency when expectedStage is supplied, and recording history.
 */
export async function transitionApplicationStage(params: TransitionStageParams) {
  const { applicationId, targetStage, actor, reason, note, assignedRecruiterId, currentRound, expectedStage, isBulkAction } = params;

  if (!isUuid(applicationId)) {
    throw new PipelineError(400, 'Invalid application ID format.', 'INVALID_APPLICATION_ID');
  }

  return withIdentityLock([`pipe_app:${applicationId}`], async () => {
    return executeLockedApplicationStageTransition({
      applicationId,
      targetStage,
      actor,
      reason,
      note,
      assignedRecruiterId,
      currentRound,
      expectedStage,
      isBulkAction,
    });
  });
}

async function executeLockedApplicationStageTransition(params: TransitionStageParams) {
  const { applicationId, targetStage, actor, reason, note, assignedRecruiterId, currentRound, expectedStage, isBulkAction } = params;

  const existing = await prisma.candidateApplication.findUnique({
    where: { id: applicationId },
    include: {
      candidate: { select: { id: true, candidateCode: true, name: true, email: true, created_by: true, deletedAt: true } },
      job: {
        select: {
          id: true,
          jobCode: true,
          position: true,
          client: true,
          created_by: true,
          ownerId: true,
          deletedAt: true,
          recruiters: { select: { userId: true } },
        },
      },
      assignedRecruiter: { select: { id: true, name: true, email: true, role: true } },
    },
  });

  if (!existing || existing.deletedAt) {
    throw new PipelineError(404, 'Application not found.', 'APPLICATION_NOT_FOUND');
  }

  const superAdmin = isSuperAdminUser({ role: actor.role || 'MEMBER' });
  const callerOrg = actor.organizationId || 'org-tasknera';
  const appOrg = existing.organizationId || 'org-tasknera';

  if (!superAdmin && !isSameOrg(appOrg, callerOrg)) {
    throw new PipelineError(403, 'Forbidden: Application belongs to another organization.', 'ORG_FORBIDDEN');
  }

  const scope = await resolveAccessScope(actor as any);
  if (!canScopeAccessApplication(scope, existing)) {
    throw new PipelineError(
      403,
      'Forbidden: This application is outside your assigned records or team scope.',
      'APPLICATION_SCOPE_FORBIDDEN'
    );
  }

  const nextStage = normalizeToApplicationStage(targetStage);
  const prevStage = normalizeToApplicationStage(existing.currentStage || existing.stage);
  if (expectedStage && String(expectedStage).trim()) {
    const expectedNorm = normalizeToApplicationStage(expectedStage);
    if (expectedNorm !== prevStage) {
      throw new PipelineError(
        409,
        `Stage conflict: Another user already moved this application from ${STAGE_LABELS[expectedNorm] || expectedNorm} to ${STAGE_LABELS[prevStage] || prevStage}. Refresh and retry.`,
        'STAGE_CONFLICT'
      );
    }
  }
  const cleanReason = String(reason || '').trim();
  const cleanNote = String(note || '').trim();

  if (nextStage === ApplicationStage.SHORTLISTED) {
    const canShortlist = await userHasPermission(actor as any, 'PIPELINE.APPROVE_SHORTLIST');
    if (!canShortlist) {
      throw new PipelineError(
        403,
        'Workflow approval required: Your role lacks PIPELINE.APPROVE_SHORTLIST permission to move applications into Shortlisted.',
        'STAGE_APPROVAL_REQUIRED'
      );
    }
  } else if (FINAL_APPROVAL_STAGES.has(nextStage)) {
    const canFinal = await userHasPermission(actor as any, 'PIPELINE.APPROVE_FINAL_STAGE');
    if (!canFinal) {
      throw new PipelineError(
        403,
        `Workflow approval required: Only authorized Admins or Managers (PIPELINE.APPROVE_FINAL_STAGE) can move applications into ${STAGE_LABELS[nextStage] || nextStage}.`,
        'STAGE_APPROVAL_REQUIRED'
      );
    }
  } else {
    const canMoveEarly = await userHasPermission(actor as any, 'PIPELINE.MOVE_EARLY_STAGE');
    if (!canMoveEarly) {
      throw new PipelineError(
        403,
        `Forbidden: Your role lacks PIPELINE.MOVE_EARLY_STAGE permission.`,
        'STAGE_PERMISSION_DENIED'
      );
    }
  }

  if (REASON_REQUIRED_STAGES.has(nextStage) && cleanReason.length < 3) {
    throw new PipelineError(
      400,
      `A mandatory reason (at least 3 characters) is required when moving an application to ${STAGE_LABELS[nextStage] || nextStage}.`,
      'MANDATORY_REASON_REQUIRED'
    );
  }

  const now = new Date();
  const prevTiming = computeStageTiming(existing.stageEnteredAt || existing.updated_at || existing.created_at, prevStage);
  const stageChanged = nextStage !== prevStage;
  const nextOutcome = deriveApplicationOutcomeFromStage(nextStage);
  const nextStatus = deriveAppStatusFromStage(nextStage);

  const updateData: any = {
    currentStage: nextStage,
    stage: String(nextStage),
    outcome: (APPLICATION_OUTCOMES as readonly string[]).includes(nextOutcome) ? nextOutcome : 'IN_PROGRESS',
    status: nextStatus,
    updated_at: now,
  };

  if (stageChanged) {
    updateData.stageEnteredAt = now;
  }

  if (REASON_REQUIRED_STAGES.has(nextStage) || cleanReason) {
    updateData.rejectionReason = cleanReason || existing.rejectionReason || null;
  } else if (!TERMINAL_STAGES.has(nextStage) && nextStage !== ApplicationStage.ON_HOLD) {
    updateData.rejectionReason = null;
  }

  if (currentRound !== undefined) {
    updateData.currentRound = currentRound ? String(currentRound).trim() : null;
  }

  if (assignedRecruiterId !== undefined) {
    updateData.assignedRecruiterId =
      assignedRecruiterId && isUuid(assignedRecruiterId) ? assignedRecruiterId : null;
  }

  if (nextStage === ApplicationStage.SHORTLISTED) {
    updateData.decision = 'SUBMIT';
    if (!existing.shortlistedAt) updateData.shortlistedAt = now;
  }
  if (nextStage === ApplicationStage.SUBMITTED_TO_CLIENT && !existing.submittedAt) {
    updateData.submittedAt = now;
  }
  if (nextStage === ApplicationStage.OFFERED && !existing.offeredAt) {
    updateData.offeredAt = now;
  }
  if (nextStage === ApplicationStage.JOINED && !existing.joinedAt) {
    updateData.joinedAt = now;
  }
  if (nextStage === ApplicationStage.REJECTED) {
    updateData.decision = 'REJECT';
  }
  if (TERMINAL_STAGES.has(nextStage)) {
    updateData.closedAt = now;
  } else {
    updateData.closedAt = null;
  }

  const updated = await prisma.candidateApplication.update({
    where: { id: existing.id },
    data: updateData,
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
        },
      },
      assignedRecruiter: { select: { id: true, name: true, email: true, role: true } },
    },
  });

  const fromLabel = STAGE_LABELS[prevStage] || prevStage;
  const toLabel = STAGE_LABELS[nextStage] || nextStage;
  const actorDisplay = actor.name || actor.email || actor.userId;

  await recordAppStageOrMutationEvents({
    organizationId: appOrg,
    applicationId: updated.id,
    candidateId: updated.candidate_id,
    jobId: updated.job_id,
    fromStage: prevStage,
    toStage: nextStage,
    eventType: isBulkAction ? 'BULK_STAGE_CHANGE' : 'STAGE_CHANGE',
    title: stageChanged
      ? `Stage changed: ${fromLabel} → ${toLabel}`
      : `Stage updated in ${toLabel}`,
    description: cleanReason || cleanNote || `Changed by ${actorDisplay}`,
    actorId: actor.userId,
    actorEmail: actor.email || null,
    actorName: actorDisplay,
    actorRole: actor.role || null,
    metadata: {
      fromStage: prevStage,
      toStage: nextStage,
      fromLabel,
      toLabel,
      reason: cleanReason || null,
      note: cleanNote || null,
      daysInPreviousStage: prevTiming.daysPending,
      changedBy: actorDisplay,
      changedAt: now.toISOString(),
      isBulkAction: Boolean(isBulkAction),
    },
  });

  await recordActivityLog({
    organizationId: appOrg,
    actorId: actor.userId,
    actorEmail: actor.email || null,
    actorRole: actor.role || null,
    action: isBulkAction ? 'PIPELINE_BULK_STAGE_CHANGE' : 'PIPELINE_STAGE_CHANGE',
    entityType: 'CandidateApplication',
    entityId: updated.id,
    summary: stageChanged ? `Stage changed: ${fromLabel} -> ${toLabel}` : `Stage updated in ${toLabel}`,
    previousValue: {
      currentStage: prevStage,
      status: existing.status,
      outcome: existing.outcome,
      currentRound: existing.currentRound || null,
      assignedRecruiterId: existing.assignedRecruiterId || null,
      rejectionReason: existing.rejectionReason || null,
    },
    newValue: {
      currentStage: nextStage,
      status: updated.status,
      outcome: updated.outcome,
      currentRound: updated.currentRound || null,
      assignedRecruiterId: updated.assignedRecruiterId || null,
      rejectionReason: updated.rejectionReason || null,
    },
  });

  const canViewPii = await userHasPermission(actor as any, 'CANDIDATES.VIEW_SENSITIVE_PII');
  const sanitizedUpdated = updated.candidate
    ? { ...updated, candidate: sanitizeCandidateForCaller(updated.candidate as any, canViewPii) }
    : updated;

  const nextTiming = computeStageTiming(updated.stageEnteredAt || now, updated.currentStage);

  if (stageChanged) {
    await triggerTaskForStageTransition({
      targetStage: nextStage,
      applicationId: updated.id,
      candidateId: updated.candidate_id,
      jobId: updated.job_id,
      organizationId: appOrg,
      actor: {
        userId: actor.userId,
        email: actor.email || null,
        role: actor.role || null,
        organizationId: appOrg,
      },
    }).catch((err) => console.warn('[Pipeline Task Trigger] Non-fatal error:', err));
  }

  return {
    application: sanitizedUpdated,
    previousStage: prevStage,
    newStage: nextStage,
    previousStageLabel: fromLabel,
    newStageLabel: toLabel,
    changedBy: actorDisplay,
    changedAt: now.toISOString(),
    reason: cleanReason || null,
    timing: nextTiming,
  };
}

/**
 * Performs validated bulk stage transitions across multiple independent applications.
 */
export async function bulkTransitionApplicationStages(params: {
  applicationIds: string[];
  targetStage: string;
  actor: TransitionStageParams['actor'];
  reason?: string | null;
  note?: string | null;
}) {
  const canBulk = await userHasPermission(params.actor as any, 'PIPELINE.BULK_ACTION');
  if (!canBulk) {
    throw new PipelineError(
      403,
      'Your role lacks PIPELINE.BULK_ACTION permission to perform bulk pipeline actions.',
      'BULK_FORBIDDEN'
    );
  }

  const uniqueIds = Array.from(new Set((params.applicationIds || []).map((id) => String(id).trim()).filter(isUuid)));
  if (uniqueIds.length === 0) {
    throw new PipelineError(400, 'Select at least one valid application for bulk action.', 'EMPTY_SELECTION');
  }
  if (uniqueIds.length > 50) {
    throw new PipelineError(400, 'Bulk stage action is capped at 50 applications per request.', 'BULK_LIMIT_EXCEEDED');
  }

  const nextStage = normalizeToApplicationStage(params.targetStage);
  if (nextStage === ApplicationStage.SHORTLISTED) {
    const canShortlist = await userHasPermission(params.actor as any, 'PIPELINE.APPROVE_SHORTLIST');
    if (!canShortlist) {
      throw new PipelineError(
        403,
        'Bulk approval denied: Your role lacks PIPELINE.APPROVE_SHORTLIST permission.',
        'BULK_STAGE_APPROVAL_REQUIRED'
      );
    }
  } else if (FINAL_APPROVAL_STAGES.has(nextStage)) {
    const canFinal = await userHasPermission(params.actor as any, 'PIPELINE.APPROVE_FINAL_STAGE');
    if (!canFinal) {
      throw new PipelineError(
        403,
        `Bulk approval denied: Only Admins or Managers can move applications to ${STAGE_LABELS[nextStage] || nextStage}.`,
        'BULK_STAGE_APPROVAL_REQUIRED'
      );
    }
  }
  const cleanReason = String(params.reason || '').trim();
  if (REASON_REQUIRED_STAGES.has(nextStage) && cleanReason.length < 3) {
    throw new PipelineError(
      400,
      `A mandatory reason (at least 3 characters) is required for bulk ${STAGE_LABELS[nextStage] || nextStage}.`,
      'MANDATORY_REASON_REQUIRED'
    );
  }

  const superAdmin = isSuperAdminUser({ role: params.actor.role || 'MEMBER' });
  const callerOrg = params.actor.organizationId || 'org-tasknera';

  // Pre-verify organization isolation for ALL selected applications before applying mutations
  const apps = await prisma.candidateApplication.findMany({
    where: { id: { in: uniqueIds }, AND: [ACTIVE_RECORD_FILTER] },
    select: { id: true, organizationId: true, deletedAt: true },
  });
  const foundMap = new Map(apps.map((a) => [a.id, a]));
  for (const appId of uniqueIds) {
    const rec = foundMap.get(appId);
    if (!rec || rec.deletedAt) {
      throw new PipelineError(404, `Application ${appId} not found.`, 'APPLICATION_NOT_FOUND');
    }
    if (!superAdmin && !isSameOrg(rec.organizationId || 'org-tasknera', callerOrg)) {
      throw new PipelineError(
        403,
        'Forbidden: Selection contains an application from another organization.',
        'ORG_FORBIDDEN'
      );
    }
  }

  const results = [];
  for (const appId of uniqueIds) {
    const res = await transitionApplicationStage({
      applicationId: appId,
      targetStage: nextStage,
      actor: params.actor,
      reason: cleanReason,
      note: params.note,
      isBulkAction: true,
    });
    results.push(res);
  }

  return results;
}
