import { ApplicationStage, OfferStatus, TaskPriority, TaskStatus } from '@prisma/client';
import prisma from '../config/prisma';
import { buildOrgFilter, isSameOrg, isSuperAdminUser, isUuid, resolveAuditOrgId } from '../utils/orgUtils';
import { validateTaskPayload } from '../utils/dbValidation';
import { withIdentityLock } from './candidateLifecycleService';
import { computeRecordDiff, recordActivityLog } from './activityHistoryService';
import { ACTIVE_RECORD_FILTER, resolveAccessScope, resolveCanonicalRoleTier } from './rbacService';

export const TASK_TYPES = [
  'FOLLOW_UP',
  'CLIENT_FOLLOW_UP',
  'FEEDBACK_CHECK',
  'INTERVIEW_PREP',
  'OFFER_FOLLOW_UP',
  'JOINING_CHECK_IN',
  'CANDIDATE_CALL',
  'SCREENING_REVIEW',
  'ONBOARDING',
  'CUSTOM',
] as const;

export type TaskTriggerType =
  | 'MANUAL'
  | 'CANDIDATE_SHORTLISTED'
  | 'CANDIDATE_SUBMITTED'
  | 'CLIENT_FEEDBACK_PENDING'
  | 'CANDIDATE_SELECTED'
  | 'OFFER_ACCEPTED'
  | 'JOINING_APPROACHING';

export interface TaskReminderSettings {
  enableAutoTriggers: boolean;
  defaultReminderOffsetHours: number;
  defaultReminderChannel: 'IN_APP' | 'EMAIL' | 'BOTH';
  shortlistedDueHours: number;
  submittedDueHours: number;
  clientFeedbackPendingHours: number;
  selectedDueHours: number;
  offerAcceptedDueHours: number;
  joiningApproachingDays: number;
  autoShortlisted: boolean;
  autoSubmitted: boolean;
  autoFeedbackPending: boolean;
  autoSelected: boolean;
  autoOfferAccepted: boolean;
  autoJoiningApproaching: boolean;
}

export const DEFAULT_TASK_REMINDER_SETTINGS: TaskReminderSettings = {
  enableAutoTriggers: true,
  defaultReminderOffsetHours: 24,
  defaultReminderChannel: 'IN_APP',
  shortlistedDueHours: 24,
  submittedDueHours: 48,
  clientFeedbackPendingHours: 48,
  selectedDueHours: 24,
  offerAcceptedDueHours: 24,
  joiningApproachingDays: 3,
  autoShortlisted: true,
  autoSubmitted: true,
  autoFeedbackPending: true,
  autoSelected: true,
  autoOfferAccepted: true,
  autoJoiningApproaching: true,
};

export interface TaskCallerContext {
  userId: string;
  email?: string | null;
  name?: string | null;
  role?: string | null;
  organizationId?: string | null;
  team?: string | null;
  assignedTeams?: string[] | null;
  managerId?: string | null;
}

export const isTaskManagerRole = (user?: Pick<TaskCallerContext, 'role' | 'email'> | null): boolean => {
  if (!user) return false;
  const tier = resolveCanonicalRoleTier(user.role, user.email);
  return tier === 'ADMIN' || tier === 'MANAGER' || tier === 'TEAM_LEAD';
};

const ACTIVE_TASK_STATUSES = new Set<TaskStatus>([
  TaskStatus.OPEN,
  TaskStatus.IN_PROGRESS,
  TaskStatus.BLOCKED,
]);

const SWEEP_THROTTLE_MS = 30_000;
const LAST_ORG_SWEEP_AT = new Map<string, number>();

function parseValidDate(val: unknown): Date | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function computeReminderAt(params: {
  dueAt: Date | null;
  reminderEnabled: boolean;
  reminderOffsetHours: number;
  explicitReminderAt?: Date | null;
}): Date | null {
  if (!params.reminderEnabled) return null;
  if (params.explicitReminderAt) return params.explicitReminderAt;
  if (!params.dueAt) return null;
  const offsetHours = Math.max(0, Number(params.reminderOffsetHours || 0));
  return new Date(params.dueAt.getTime() - offsetHours * 3_600_000);
}

export async function generateNextTaskCode(organizationId: string): Promise<string> {
  const count = await prisma.task.count({ where: { organizationId } }).catch(() => 0);
  return `TSK-${1001 + count}`;
}

export async function resolveValidCreatorUserId(
  organizationId: string,
  preferredIds: Array<string | null | undefined>
): Promise<string | null> {
  for (const cand of preferredIds) {
    if (cand && isUuid(cand)) {
      const exists = await prisma.user.findUnique({ where: { id: cand }, select: { id: true } }).catch(() => null);
      if (exists?.id) return exists.id;
    }
  }
  const orgAdmin = await prisma.user
    .findFirst({
      where: {
        organizationId: buildOrgFilter(organizationId),
        isActive: true,
      },
      orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
      select: { id: true },
    })
    .catch(() => null);
  if (orgAdmin?.id) return orgAdmin.id;

  const anyUser = await prisma.user.findFirst({ select: { id: true }, orderBy: { createdAt: 'asc' } }).catch(() => null);
  return anyUser?.id || null;
}

export async function getTaskReminderSettings(organizationId: string): Promise<TaskReminderSettings> {
  const cleanOrg = String(organizationId || 'org-tasknera').trim() || 'org-tasknera';
  const logs = await prisma.auditLog
    .findMany({
      where: { targetType: 'TASK_REMINDER_SETTINGS', targetId: cleanOrg },
      orderBy: { createdAt: 'desc' },
      take: 1,
    })
    .catch(() => []);
  const saved = (logs[0]?.details || {}) as Partial<TaskReminderSettings>;
  return {
    ...DEFAULT_TASK_REMINDER_SETTINGS,
    ...saved,
  };
}

export async function saveTaskReminderSettings(
  organizationId: string,
  actor: TaskCallerContext,
  patch: Partial<TaskReminderSettings>
): Promise<TaskReminderSettings> {
  const cleanOrg = String(organizationId || 'org-tasknera').trim() || 'org-tasknera';
  const current = await getTaskReminderSettings(cleanOrg);
  const clamp = (val: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const next: TaskReminderSettings = {
    enableAutoTriggers: patch.enableAutoTriggers !== undefined ? Boolean(patch.enableAutoTriggers) : current.enableAutoTriggers,
    defaultReminderOffsetHours: clamp(patch.defaultReminderOffsetHours, current.defaultReminderOffsetHours, 0, 168),
    defaultReminderChannel:
      patch.defaultReminderChannel && ['IN_APP', 'EMAIL', 'BOTH'].includes(String(patch.defaultReminderChannel).toUpperCase())
        ? (String(patch.defaultReminderChannel).toUpperCase() as 'IN_APP' | 'EMAIL' | 'BOTH')
        : current.defaultReminderChannel,
    shortlistedDueHours: clamp(patch.shortlistedDueHours, current.shortlistedDueHours, 1, 336),
    submittedDueHours: clamp(patch.submittedDueHours, current.submittedDueHours, 1, 336),
    clientFeedbackPendingHours: clamp(patch.clientFeedbackPendingHours, current.clientFeedbackPendingHours, 1, 336),
    selectedDueHours: clamp(patch.selectedDueHours, current.selectedDueHours, 1, 336),
    offerAcceptedDueHours: clamp(patch.offerAcceptedDueHours, current.offerAcceptedDueHours, 1, 336),
    joiningApproachingDays: clamp(patch.joiningApproachingDays, current.joiningApproachingDays, 1, 30),
    autoShortlisted: patch.autoShortlisted !== undefined ? Boolean(patch.autoShortlisted) : current.autoShortlisted,
    autoSubmitted: patch.autoSubmitted !== undefined ? Boolean(patch.autoSubmitted) : current.autoSubmitted,
    autoFeedbackPending: patch.autoFeedbackPending !== undefined ? Boolean(patch.autoFeedbackPending) : current.autoFeedbackPending,
    autoSelected: patch.autoSelected !== undefined ? Boolean(patch.autoSelected) : current.autoSelected,
    autoOfferAccepted: patch.autoOfferAccepted !== undefined ? Boolean(patch.autoOfferAccepted) : current.autoOfferAccepted,
    autoJoiningApproaching: patch.autoJoiningApproaching !== undefined ? Boolean(patch.autoJoiningApproaching) : current.autoJoiningApproaching,
  };

  const fkOrgId = await resolveAuditOrgId(prisma, cleanOrg);
  await prisma.auditLog.create({
    data: {
      organizationId: fkOrgId,
      userId: isUuid(actor.userId) ? actor.userId : null,
      action: 'UPDATE_TASK_REMINDER_SETTINGS',
      targetType: 'TASK_REMINDER_SETTINGS',
      targetId: cleanOrg,
      details: next as any,
    },
  });

  return next;
}

export function formatTaskDto(task: any, now = new Date()) {
  const dueAt = task.dueAt ? new Date(task.dueAt) : null;
  const reminderAt = task.reminderAt ? new Date(task.reminderAt) : null;
  const isActive = ACTIVE_TASK_STATUSES.has(task.status);
  const isOverdue = Boolean(isActive && dueAt && dueAt.getTime() < now.getTime());
  const overdueHours = isOverdue && dueAt ? Math.max(1, Math.round((now.getTime() - dueAt.getTime()) / 3_600_000)) : 0;
  const isReminderDue = Boolean(
    isActive &&
      task.reminderEnabled &&
      ((reminderAt && reminderAt.getTime() <= now.getTime()) || isOverdue)
  );
  const isDueToday = Boolean(
    isActive &&
      dueAt &&
      !isOverdue &&
      dueAt.toDateString() === now.toDateString()
  );

  return {
    id: task.id,
    taskCode: task.taskCode || null,
    organizationId: task.organizationId,
    title: task.title,
    description: task.description || null,
    taskType: task.taskType || 'FOLLOW_UP',
    priority: task.priority,
    status: task.status,
    dueAt: dueAt ? dueAt.toISOString() : null,
    completedAt: task.completedAt ? new Date(task.completedAt).toISOString() : null,
    completionNotes: task.completionNotes || null,
    triggerType: task.triggerType || 'MANUAL',
    triggerKey: task.triggerKey || null,
    isAutoTriggered: Boolean(task.triggerType && task.triggerType !== 'MANUAL'),
    reminderEnabled: Boolean(task.reminderEnabled),
    reminderAt: reminderAt ? reminderAt.toISOString() : null,
    reminderOffsetHours: task.reminderOffsetHours ?? 24,
    reminderChannel: task.reminderChannel || 'IN_APP',
    reminderSentAt: task.reminderSentAt ? new Date(task.reminderSentAt).toISOString() : null,
    isOverdue,
    overdueHours,
    daysOverdue: isOverdue ? Math.max(1, Math.ceil(overdueHours / 24)) : 0,
    isDueToday,
    isReminderDue,
    jobId: task.jobId || null,
    candidateId: task.candidateId || null,
    applicationId: task.applicationId || null,
    clientId: task.clientId || null,
    assignedToId: task.assignedToId || null,
    createdById: task.createdById,
    candidate: task.candidate || null,
    job: task.job || null,
    application: task.application || null,
    client: task.client || null,
    assignedTo: task.assignedTo || null,
    createdBy: task.createdBy || null,
    createdAt: new Date(task.createdAt).toISOString(),
    updatedAt: new Date(task.updatedAt).toISOString(),
  };
}

const TASK_INCLUDE = {
  candidate: {
    select: {
      id: true,
      candidateCode: true,
      name: true,
      email: true,
      phone: true,
      current_title: true,
      user: { select: { id: true, name: true, email: true, role: true } },
    },
  },
  job: {
    select: { id: true, jobCode: true, position: true, client: true, clientId: true, status: true },
  },
  application: {
    select: {
      id: true,
      applicationCode: true,
      currentStage: true,
      stage: true,
      status: true,
      assignedRecruiterId: true,
      assignedRecruiter: { select: { id: true, name: true, email: true, role: true } },
    },
  },
  client: {
    select: { id: true, clientCode: true, name: true },
  },
  assignedTo: {
    select: { id: true, name: true, email: true, role: true, customRole: true },
  },
  createdBy: {
    select: { id: true, name: true, email: true, role: true, customRole: true },
  },
};

/**
 * Creates a task idempotently for an automatic ATS trigger.
 * Prevents duplicate tasks by locking and checking `(organizationId, triggerKey)` across all records.
 */
export async function triggerAutomatedTask(params: {
  organizationId: string;
  triggerType: Exclude<TaskTriggerType, 'MANUAL'>;
  triggerKey: string;
  title: string;
  description: string;
  taskType: string;
  priority: TaskPriority;
  dueInHours: number;
  explicitDueAt?: Date | null;
  candidateId?: string | null;
  jobId?: string | null;
  applicationId?: string | null;
  clientId?: string | null;
  preferredAssigneeId?: string | null;
  actor?: Partial<TaskCallerContext> | null;
}): Promise<{ created: boolean; task: any | null }> {
  const orgId = String(params.organizationId || 'org-tasknera').trim() || 'org-tasknera';
  const cleanKey = String(params.triggerKey || '').trim();
  if (!cleanKey) return { created: false, task: null };

  const settings = await getTaskReminderSettings(orgId);
  if (!settings.enableAutoTriggers) return { created: false, task: null };

  const toggleMap: Record<Exclude<TaskTriggerType, 'MANUAL'>, boolean> = {
    CANDIDATE_SHORTLISTED: settings.autoShortlisted,
    CANDIDATE_SUBMITTED: settings.autoSubmitted,
    CLIENT_FEEDBACK_PENDING: settings.autoFeedbackPending,
    CANDIDATE_SELECTED: settings.autoSelected,
    OFFER_ACCEPTED: settings.autoOfferAccepted,
    JOINING_APPROACHING: settings.autoJoiningApproaching,
  };
  if (toggleMap[params.triggerType] === false) {
    return { created: false, task: null };
  }

  return withIdentityLock([`task-trigger:${orgId}:${cleanKey}`], async () => {
    const existing = await prisma.task
      .findFirst({
        where: {
          organizationId: orgId,
          triggerKey: cleanKey,
        },
        include: TASK_INCLUDE,
      })
      .catch(() => null);

    if (existing) {
      return { created: false, task: existing };
    }

    let resolvedJobOwnerId: string | null = null;
    let resolvedClientId = params.clientId && isUuid(params.clientId) ? params.clientId : null;
    if (params.jobId && isUuid(params.jobId)) {
      const job = await prisma.job
        .findUnique({ where: { id: params.jobId }, select: { ownerId: true, created_by: true, clientId: true } })
        .catch(() => null);
      resolvedJobOwnerId = job?.ownerId || job?.created_by || null;
      if (!resolvedClientId && job?.clientId) resolvedClientId = job.clientId;
    }

    const creatorId = await resolveValidCreatorUserId(orgId, [
      params.actor?.userId,
      params.preferredAssigneeId,
      resolvedJobOwnerId,
    ]);
    if (!creatorId) {
      return { created: false, task: null };
    }

    const assigneeId = await resolveValidCreatorUserId(orgId, [
      params.preferredAssigneeId,
      resolvedJobOwnerId,
      params.actor?.userId,
      creatorId,
    ]);

    const dueAt =
      params.explicitDueAt ||
      new Date(Date.now() + Math.max(1, params.dueInHours) * 3_600_000);
    const reminderAt = computeReminderAt({
      dueAt,
      reminderEnabled: true,
      reminderOffsetHours: settings.defaultReminderOffsetHours,
    });
    const taskCode = await generateNextTaskCode(orgId);

    const created = await prisma.task.create({
      data: {
        taskCode,
        organizationId: orgId,
        jobId: params.jobId && isUuid(params.jobId) ? params.jobId : null,
        candidateId: params.candidateId && isUuid(params.candidateId) ? params.candidateId : null,
        applicationId: params.applicationId && isUuid(params.applicationId) ? params.applicationId : null,
        clientId: resolvedClientId,
        assignedToId: assigneeId || creatorId,
        createdById: creatorId,
        title: params.title.slice(0, 220),
        description: params.description,
        taskType: params.taskType,
        priority: params.priority,
        status: TaskStatus.OPEN,
        dueAt,
        triggerType: params.triggerType,
        triggerKey: cleanKey,
        reminderEnabled: true,
        reminderAt,
        reminderOffsetHours: settings.defaultReminderOffsetHours,
        reminderChannel: settings.defaultReminderChannel,
      },
      include: TASK_INCLUDE,
    });

    await recordActivityLog({
      organizationId: orgId,
      actorId: params.actor?.userId || creatorId,
      actorEmail: params.actor?.email || 'system@hireiq',
      actorRole: params.actor?.role || 'SYSTEM',
      action: 'TASK_AUTO_CREATED',
      entityType: 'Task',
      entityId: created.id,
      summary: `Auto-created task ${taskCode} (${params.triggerType}): ${created.title}`,
      changes: {
        taskCode,
        triggerType: params.triggerType,
        triggerKey: cleanKey,
        candidateId: created.candidateId,
        jobId: created.jobId,
        applicationId: created.applicationId,
        assignedToId: created.assignedToId,
      },
    }).catch(() => null);

    return { created: true, task: created };
  });
}

async function resolveEntitySummary(params: {
  applicationId?: string | null;
  candidateId?: string | null;
  jobId?: string | null;
}) {
  let app: any = null;
  if (params.applicationId && isUuid(params.applicationId)) {
    app = await prisma.candidateApplication
      .findUnique({
        where: { id: params.applicationId },
        select: {
          id: true,
          organizationId: true,
          candidate_id: true,
          job_id: true,
          assignedRecruiterId: true,
          candidate: { select: { id: true, name: true, email: true } },
          job: { select: { id: true, position: true, client: true, clientId: true, ownerId: true, created_by: true } },
        },
      })
      .catch(() => null);
  }
  const cand =
    app?.candidate ||
    (params.candidateId && isUuid(params.candidateId)
      ? await prisma.candidate.findUnique({ where: { id: params.candidateId }, select: { id: true, name: true, email: true } }).catch(() => null)
      : null);
  const job =
    app?.job ||
    (params.jobId && isUuid(params.jobId)
      ? await prisma.job
          .findUnique({ where: { id: params.jobId }, select: { id: true, position: true, client: true, clientId: true, ownerId: true, created_by: true } })
          .catch(() => null)
      : null);

  return {
    applicationId: app?.id || params.applicationId || null,
    candidateId: cand?.id || app?.candidate_id || params.candidateId || null,
    jobId: job?.id || app?.job_id || params.jobId || null,
    clientId: job?.clientId || null,
    candidateName: cand?.name || 'Candidate',
    jobTitle: job?.position || 'Open Position',
    clientName: job?.client || 'Client',
    preferredAssigneeId: app?.assignedRecruiterId || job?.ownerId || job?.created_by || null,
    organizationId: app?.organizationId || null,
  };
}

export async function triggerTaskForStageTransition(params: {
  targetStage: ApplicationStage | string;
  applicationId?: string | null;
  candidateId?: string | null;
  jobId?: string | null;
  organizationId: string;
  actor?: Partial<TaskCallerContext> | null;
  submissionId?: string | null;
  expectedJoiningDate?: Date | null;
}): Promise<void> {
  const stageUpper = String(params.targetStage || '').toUpperCase().trim();
  const info = await resolveEntitySummary({
    applicationId: params.applicationId,
    candidateId: params.candidateId,
    jobId: params.jobId,
  });
  const orgId = info.organizationId || params.organizationId || 'org-tasknera';
  const settings = await getTaskReminderSettings(orgId);
  const keyScope = info.applicationId || `${info.jobId || 'job'}:${info.candidateId || 'cand'}`;

  if (stageUpper === 'SHORTLISTED') {
    await triggerAutomatedTask({
      organizationId: orgId,
      triggerType: 'CANDIDATE_SHORTLISTED',
      triggerKey: `CANDIDATE_SHORTLISTED:${keyScope}`,
      title: `Prepare & submit shortlisted candidate ${info.candidateName} (${info.jobTitle})`,
      description: `${info.candidateName} was shortlisted for ${info.jobTitle} (${info.clientName}). Finalize dossier details and submit to client.`,
      taskType: 'FOLLOW_UP',
      priority: TaskPriority.HIGH,
      dueInHours: settings.shortlistedDueHours,
      candidateId: info.candidateId,
      jobId: info.jobId,
      applicationId: info.applicationId,
      clientId: info.clientId,
      preferredAssigneeId: info.preferredAssigneeId,
      actor: params.actor,
    });
  }

  if (stageUpper === 'SUBMITTED_TO_CLIENT' || stageUpper === 'SENT_FOR_INTERVIEW') {
    await triggerAutomatedTask({
      organizationId: orgId,
      triggerType: 'CANDIDATE_SUBMITTED',
      triggerKey: `CANDIDATE_SUBMITTED:${keyScope}`,
      title: `Follow up with ${info.clientName} on ${info.candidateName} submission`,
      description: `Candidate ${info.candidateName} has been submitted to ${info.clientName} for ${info.jobTitle}. Check client acknowledgement and schedule next steps.`,
      taskType: 'CLIENT_FOLLOW_UP',
      priority: TaskPriority.HIGH,
      dueInHours: settings.submittedDueHours,
      candidateId: info.candidateId,
      jobId: info.jobId,
      applicationId: info.applicationId,
      clientId: info.clientId,
      preferredAssigneeId: info.preferredAssigneeId,
      actor: params.actor,
    });
  }

  if (stageUpper === 'SELECTED') {
    await triggerAutomatedTask({
      organizationId: orgId,
      triggerType: 'CANDIDATE_SELECTED',
      triggerKey: `CANDIDATE_SELECTED:${keyScope}`,
      title: `Initiate offer & compensation discussion for ${info.candidateName}`,
      description: `${info.candidateName} was selected for ${info.jobTitle} (${info.clientName}). Confirm offer terms, expected CTC, notice period buyout, and joining timeline.`,
      taskType: 'OFFER_FOLLOW_UP',
      priority: TaskPriority.URGENT,
      dueInHours: settings.selectedDueHours,
      candidateId: info.candidateId,
      jobId: info.jobId,
      applicationId: info.applicationId,
      clientId: info.clientId,
      preferredAssigneeId: info.preferredAssigneeId,
      actor: params.actor,
    });
  }
}

export async function triggerTaskForOfferPlacement(params: {
  offerId: string;
  offerStatus: OfferStatus | string;
  applicationId: string;
  candidateId: string;
  jobId: string;
  organizationId: string;
  expectedJoiningDate?: Date | null;
  actor?: Partial<TaskCallerContext> | null;
}): Promise<void> {
  const info = await resolveEntitySummary({
    applicationId: params.applicationId,
    candidateId: params.candidateId,
    jobId: params.jobId,
  });
  const orgId = info.organizationId || params.organizationId || 'org-tasknera';
  const settings = await getTaskReminderSettings(orgId);
  const statusUpper = String(params.offerStatus || '').toUpperCase().trim();

  if (statusUpper === 'ACCEPTED') {
    await triggerAutomatedTask({
      organizationId: orgId,
      triggerType: 'OFFER_ACCEPTED',
      triggerKey: `OFFER_ACCEPTED:${params.applicationId || params.offerId}`,
      title: `Joining confirmation: confirm Day-1 & onboarding for ${info.candidateName} (${info.jobTitle})`,
      description: `${info.candidateName} accepted the offer for ${info.jobTitle} at ${info.clientName}. Confirm expected joining date, resignation submission, BGV, and onboarding readiness.`,
      taskType: 'JOINING_CHECK_IN',
      priority: TaskPriority.URGENT,
      dueInHours: settings.offerAcceptedDueHours,
      candidateId: info.candidateId,
      jobId: info.jobId,
      applicationId: params.applicationId,
      clientId: info.clientId,
      preferredAssigneeId: info.preferredAssigneeId,
      actor: params.actor,
    });
  }

  if (params.expectedJoiningDate && !['DECLINED', 'WITHDRAWN', 'NO_SHOW', 'JOINED'].includes(statusUpper)) {
    const windowMs = settings.joiningApproachingDays * 86_400_000;
    const msUntilJoin = params.expectedJoiningDate.getTime() - Date.now();
    if (msUntilJoin <= windowMs && msUntilJoin >= -2 * 86_400_000) {
      await triggerAutomatedTask({
        organizationId: orgId,
        triggerType: 'JOINING_APPROACHING',
        triggerKey: `JOINING_APPROACHING:${params.applicationId || params.offerId}`,
        title: `Joining check-in: ${info.candidateName} starting ${params.expectedJoiningDate.toISOString().slice(0, 10)}`,
        description: `Joining date is approaching for ${info.candidateName} (${info.jobTitle} at ${info.clientName}). Confirm candidate readiness and Day-1 reporting details.`,
        taskType: 'JOINING_CHECK_IN',
        priority: TaskPriority.URGENT,
        dueInHours: 12,
        explicitDueAt: new Date(Math.min(params.expectedJoiningDate.getTime(), Date.now() + 24 * 3_600_000)),
        candidateId: info.candidateId,
        jobId: info.jobId,
        applicationId: params.applicationId,
        clientId: info.clientId,
        preferredAssigneeId: info.preferredAssigneeId,
        actor: params.actor,
      });
    }
  }
}

/**
 * Sweeps time-based automatic task triggers:
 * 1) Client feedback pending beyond threshold hours
 * 2) Expected joining date approaching within threshold days
 * Safe and idempotent: throttled and strictly deduplicated by `(organizationId, triggerKey)`.
 */
export async function sweepTimeBasedTaskTriggers(
  organizationId: string,
  actor?: Partial<TaskCallerContext> | null,
  force = false
): Promise<{ feedbackTasksCreated: number; joiningTasksCreated: number }> {
  const orgId = String(organizationId || 'org-tasknera').trim() || 'org-tasknera';
  const lastRun = LAST_ORG_SWEEP_AT.get(orgId) || 0;
  if (!force && Date.now() - lastRun < SWEEP_THROTTLE_MS) {
    return { feedbackTasksCreated: 0, joiningTasksCreated: 0 };
  }
  LAST_ORG_SWEEP_AT.set(orgId, Date.now());

  const settings = await getTaskReminderSettings(orgId);
  if (!settings.enableAutoTriggers) {
    return { feedbackTasksCreated: 0, joiningTasksCreated: 0 };
  }

  let feedbackTasksCreated = 0;
  let joiningTasksCreated = 0;

  try {
    if (settings.autoFeedbackPending) {
      const pendingCutoff = new Date(Date.now() - settings.clientFeedbackPendingHours * 3_600_000);
      const pendingSubmissions = await prisma.submission
        .findMany({
          where: {
            organizationId: buildOrgFilter(orgId),
            status: { in: ['SUBMITTED', 'CLIENT_REVIEW'] },
            submittedAt: { lte: pendingCutoff },
          },
          include: {
            feedbacks: { select: { id: true }, take: 1 },
            job: { select: { id: true, position: true, ownerId: true, created_by: true, clientId: true } },
            candidate: { select: { id: true, name: true } },
          },
          take: 50,
          orderBy: { submittedAt: 'asc' },
        })
        .catch(() => []);

      for (const sub of pendingSubmissions) {
        if ((sub.feedbacks || []).length > 0) continue;
        const scopeId = sub.applicationId || sub.id;
        const res = await triggerAutomatedTask({
          organizationId: orgId,
          triggerType: 'CLIENT_FEEDBACK_PENDING',
          triggerKey: `CLIENT_FEEDBACK_PENDING:${scopeId}`,
          title: `Client feedback overdue: follow up with ${sub.clientName} for ${sub.candidateName}`,
          description: `Submission for ${sub.candidateName} (${sub.jobTitle}) has been awaiting client feedback since ${sub.submittedAt.toISOString().slice(0, 10)}.`,
          taskType: 'FEEDBACK_CHECK',
          priority: TaskPriority.HIGH,
          dueInHours: 12,
          candidateId: sub.candidateId,
          jobId: sub.jobId,
          applicationId: sub.applicationId,
          clientId: sub.clientId || sub.job?.clientId || null,
          preferredAssigneeId: sub.submittedById || sub.job?.ownerId || sub.job?.created_by || null,
          actor,
        });
        if (res.created) feedbackTasksCreated += 1;
      }

      // Also catch applications moved directly to SUBMITTED_TO_CLIENT / CLIENT_REVIEW without Submission rows
      const pendingApps = await prisma.candidateApplication
        .findMany({
          where: {
            organizationId: buildOrgFilter(orgId),
            currentStage: { in: [ApplicationStage.SUBMITTED_TO_CLIENT, ApplicationStage.CLIENT_REVIEW] },
            stageEnteredAt: { lte: pendingCutoff },
            status: { not: 'archived_orphan' },
          },
          include: {
            clientFeedbacks: { select: { id: true }, take: 1 },
            candidate: { select: { id: true, name: true } },
            job: { select: { id: true, position: true, client: true, clientId: true, ownerId: true, created_by: true } },
          },
          take: 50,
          orderBy: { stageEnteredAt: 'asc' },
        })
        .catch(() => []);

      for (const app of pendingApps) {
        if ((app.clientFeedbacks || []).length > 0) continue;
        const res = await triggerAutomatedTask({
          organizationId: orgId,
          triggerType: 'CLIENT_FEEDBACK_PENDING',
          triggerKey: `CLIENT_FEEDBACK_PENDING:${app.id}`,
          title: `Client feedback pending: follow up with ${app.job?.client || 'Client'} for ${app.candidate?.name || 'Candidate'}`,
          description: `${app.candidate?.name || 'Candidate'} has been in client review for ${app.job?.position || 'role'} with no feedback recorded after ${settings.clientFeedbackPendingHours}h.`,
          taskType: 'FEEDBACK_CHECK',
          priority: TaskPriority.HIGH,
          dueInHours: 12,
          candidateId: app.candidate_id,
          jobId: app.job_id,
          applicationId: app.id,
          clientId: app.job?.clientId || null,
          preferredAssigneeId: app.assignedRecruiterId || app.job?.ownerId || app.job?.created_by || null,
          actor,
        });
        if (res.created) feedbackTasksCreated += 1;
      }
    }

    if (settings.autoJoiningApproaching) {
      const now = Date.now();
      const maxWindow = new Date(now + settings.joiningApproachingDays * 86_400_000);
      const minWindow = new Date(now - 2 * 86_400_000);
      const approachingOffers = await prisma.offerPlacement
        .findMany({
          where: {
            organizationId: buildOrgFilter(orgId),
            offerStatus: { in: [OfferStatus.EXTENDED, OfferStatus.ACCEPTED] },
            expectedJoiningDate: {
              gte: minWindow,
              lte: maxWindow,
            },
          },
          include: {
            candidate: { select: { id: true, name: true } },
            job: { select: { id: true, position: true, client: true, clientId: true, ownerId: true, created_by: true } },
            application: { select: { id: true, assignedRecruiterId: true } },
          },
          take: 50,
        })
        .catch(() => []);

      for (const offer of approachingOffers) {
        if (!offer.expectedJoiningDate) continue;
        const res = await triggerAutomatedTask({
          organizationId: orgId,
          triggerType: 'JOINING_APPROACHING',
          triggerKey: `JOINING_APPROACHING:${offer.applicationId || offer.id}`,
          title: `Joining date approaching: ${offer.candidate?.name || 'Candidate'} on ${offer.expectedJoiningDate.toISOString().slice(0, 10)}`,
          description: `Confirm Day-1 onboarding & joining confirmation for ${offer.candidate?.name || 'Candidate'} (${offer.job?.position || 'Position'} at ${offer.job?.client || 'Client'}).`,
          taskType: 'JOINING_CHECK_IN',
          priority: TaskPriority.URGENT,
          dueInHours: 12,
          explicitDueAt: new Date(Math.min(offer.expectedJoiningDate.getTime(), now + 24 * 3_600_000)),
          candidateId: offer.candidateId,
          jobId: offer.jobId,
          applicationId: offer.applicationId,
          clientId: offer.job?.clientId || null,
          preferredAssigneeId: offer.application?.assignedRecruiterId || offer.job?.ownerId || offer.job?.created_by || offer.createdById || null,
          actor,
        });
        if (res.created) joiningTasksCreated += 1;
      }
    }
  } catch (err) {
    console.warn('[TaskTriggerSweep] Non-fatal error during trigger sweep:', err);
  }

  return { feedbackTasksCreated, joiningTasksCreated };
}

export async function listTasksForCaller(
  caller: TaskCallerContext,
  query: {
    view?: string;
    status?: string;
    taskType?: string;
    priority?: string;
    assignedToId?: string;
    triggerType?: string;
    candidateId?: string;
    jobId?: string;
    applicationId?: string;
    clientId?: string;
    dueFilter?: string;
    search?: string;
    sync?: boolean;
  }
) {
  const callerOrg = caller.organizationId || 'org-tasknera';
  const superAdmin = isSuperAdminUser(caller);
  const scope = await resolveAccessScope(caller as any);
  const manager = isTaskManagerRole(caller);
  const requestedView = String(query.view || 'my').toLowerCase().trim();
  const isTeamView = manager && requestedView === 'team';

  await sweepTimeBasedTaskTriggers(callerOrg, caller, Boolean(query.sync));

  const baseWhere: any = { AND: [ACTIVE_RECORD_FILTER] };
  if (!superAdmin) {
    baseWhere.organizationId = buildOrgFilter(callerOrg);
  }

  if (!isTeamView) {
    if (isUuid(caller.userId)) {
      baseWhere.OR = [
        { assignedToId: caller.userId },
        { AND: [{ createdById: caller.userId }, { assignedToId: null }] },
      ];
    } else {
      baseWhere.assignedToId = '__none__';
    }
  } else {
    if (!scope.isAdmin) {
      const teamIds = Array.from(scope.teamUserIds).filter(isUuid);
      if (query.assignedToId && query.assignedToId !== 'ALL') {
        if (query.assignedToId === 'UNASSIGNED') {
          baseWhere.assignedToId = null;
          if (teamIds.length > 0) baseWhere.createdById = { in: teamIds };
        } else if (isUuid(query.assignedToId) && scope.teamUserIds.has(query.assignedToId)) {
          baseWhere.assignedToId = query.assignedToId;
        } else {
          baseWhere.assignedToId = '__OUT_OF_SCOPE__';
        }
      } else if (teamIds.length > 0) {
        baseWhere.OR = [
          { assignedToId: { in: teamIds } },
          { AND: [{ assignedToId: null }, { createdById: { in: teamIds } }] },
        ];
      }
    } else if (query.assignedToId && query.assignedToId !== 'ALL') {
      if (query.assignedToId === 'UNASSIGNED') {
        baseWhere.assignedToId = null;
      } else if (isUuid(query.assignedToId)) {
        baseWhere.assignedToId = query.assignedToId;
      }
    }
  }

  if (query.candidateId && isUuid(query.candidateId)) {
    baseWhere.candidateId = query.candidateId;
  }
  if (query.jobId && isUuid(query.jobId)) {
    baseWhere.jobId = query.jobId;
  }
  if (query.applicationId && isUuid(query.applicationId)) {
    baseWhere.applicationId = query.applicationId;
  }
  if (query.clientId && isUuid(query.clientId)) {
    baseWhere.clientId = query.clientId;
  }
  if (query.taskType && query.taskType !== 'ALL') {
    baseWhere.taskType = String(query.taskType).toUpperCase().trim();
  }
  if (query.priority && query.priority !== 'ALL') {
    const pUpper = String(query.priority).toUpperCase().trim();
    if ((Object.values(TaskPriority) as string[]).includes(pUpper)) {
      baseWhere.priority = pUpper as TaskPriority;
    }
  }
  if (query.triggerType && query.triggerType !== 'ALL') {
    if (query.triggerType === 'AUTO') {
      baseWhere.triggerType = { not: 'MANUAL' };
    } else {
      baseWhere.triggerType = String(query.triggerType).toUpperCase().trim();
    }
  }

  const rawRows = await prisma.task.findMany({
    where: baseWhere,
    include: TASK_INCLUDE,
    orderBy: [{ status: 'asc' }, { dueAt: 'asc' }, { createdAt: 'desc' }],
    take: 500,
  });

  const now = new Date();
  const formattedAll = rawRows.map((row) => formatTaskDto(row, now));

  const summary = {
    total: formattedAll.length,
    open: formattedAll.filter((t) => t.status === 'OPEN').length,
    inProgress: formattedAll.filter((t) => t.status === 'IN_PROGRESS').length,
    blocked: formattedAll.filter((t) => t.status === 'BLOCKED').length,
    completed: formattedAll.filter((t) => t.status === 'COMPLETED').length,
    cancelled: formattedAll.filter((t) => t.status === 'CANCELLED').length,
    overdue: formattedAll.filter((t) => t.isOverdue).length,
    dueToday: formattedAll.filter((t) => t.isDueToday).length,
    dueReminders: formattedAll.filter((t) => t.isReminderDue).length,
    autoTriggered: formattedAll.filter((t) => t.isAutoTriggered).length,
  };

  // Team breakdown for Manager visibility
  const teamMap = new Map<
    string,
    {
      userId: string;
      name: string;
      email: string;
      role: string;
      total: number;
      open: number;
      inProgress: number;
      overdue: number;
      completed: number;
    }
  >();

  if (manager) {
    for (const t of formattedAll) {
      const uid = t.assignedTo?.id || 'UNASSIGNED';
      const current = teamMap.get(uid) || {
        userId: uid,
        name: t.assignedTo?.name || t.assignedTo?.email || 'Unassigned',
        email: t.assignedTo?.email || '',
        role: t.assignedTo?.role || 'RECRUITER',
        total: 0,
        open: 0,
        inProgress: 0,
        overdue: 0,
        completed: 0,
      };
      current.total += 1;
      if (t.status === 'OPEN') current.open += 1;
      if (t.status === 'IN_PROGRESS') current.inProgress += 1;
      if (t.status === 'COMPLETED') current.completed += 1;
      if (t.isOverdue) current.overdue += 1;
      teamMap.set(uid, current);
    }
  }

  let filtered = formattedAll;
  if (query.status && query.status !== 'ALL') {
    const stUpper = String(query.status).toUpperCase().trim();
    if (stUpper === 'OVERDUE') {
      filtered = filtered.filter((t) => t.isOverdue);
    } else if (stUpper === 'ACTIVE') {
      filtered = filtered.filter((t) => ['OPEN', 'IN_PROGRESS', 'BLOCKED'].includes(t.status));
    } else {
      filtered = filtered.filter((t) => t.status === stUpper);
    }
  }

  if (query.dueFilter && query.dueFilter !== 'all') {
    const df = query.dueFilter.toLowerCase();
    if (df === 'overdue') filtered = filtered.filter((t) => t.isOverdue);
    else if (df === 'today') filtered = filtered.filter((t) => t.isDueToday);
    else if (df === 'upcoming') filtered = filtered.filter((t) => !t.isOverdue && t.dueAt && !['COMPLETED', 'CANCELLED'].includes(t.status));
    else if (df === 'completed') filtered = filtered.filter((t) => t.status === 'COMPLETED');
  }

  const q = String(query.search || '').trim().toLowerCase();
  if (q) {
    filtered = filtered.filter((t) =>
      [
        t.taskCode,
        t.title,
        t.description,
        t.taskType,
        t.completionNotes,
        t.candidate?.name,
        t.candidate?.candidateCode,
        t.job?.position,
        t.job?.jobCode,
        t.client?.name,
        t.application?.applicationCode,
        t.assignedTo?.name,
        t.assignedTo?.email,
      ]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q))
    );
  }

  return {
    tasks: filtered,
    summary,
    isManager: manager,
    view: isTeamView ? 'team' : 'my',
    teamBreakdown: Array.from(teamMap.values()).sort((a, b) => b.overdue - a.overdue || b.total - a.total),
  };
}

export async function createManualTaskForCaller(
  caller: TaskCallerContext,
  body: Record<string, any>
) {
  const callerOrg = caller.organizationId || 'org-tasknera';
  const superAdmin = isSuperAdminUser(caller);
  const manager = isTaskManagerRole(caller);
  const settings = await getTaskReminderSettings(callerOrg);

  const { title, status, priority } = validateTaskPayload({
    title: body.title,
    status: body.status,
    priority: body.priority,
  });

  const taskType = String(body.taskType || 'FOLLOW_UP').toUpperCase().trim() || 'FOLLOW_UP';
  const description = body.description ? String(body.description).trim() : null;
  const dueAt = parseValidDate(body.dueAt);
  if (body.dueAt && !dueAt) {
    throw new Error('Invalid due date value.');
  }

  const reminderEnabled = body.reminderEnabled !== undefined ? Boolean(body.reminderEnabled) : settings.defaultReminderOffsetHours >= 0;
  const reminderOffsetHours =
    body.reminderOffsetHours !== undefined && Number.isFinite(Number(body.reminderOffsetHours))
      ? Math.max(0, Math.min(168, Math.round(Number(body.reminderOffsetHours))))
      : settings.defaultReminderOffsetHours;
  const explicitReminderAt = parseValidDate(body.reminderAt);
  const reminderAt = computeReminderAt({
    dueAt,
    reminderEnabled,
    reminderOffsetHours,
    explicitReminderAt,
  });
  const reminderChannel =
    body.reminderChannel && ['IN_APP', 'EMAIL', 'BOTH'].includes(String(body.reminderChannel).toUpperCase())
      ? String(body.reminderChannel).toUpperCase()
      : settings.defaultReminderChannel;

  // Resolve and verify assignee inside organization
  let assignedToId: string | null = isUuid(caller.userId) ? caller.userId : null;
  if (body.assignedToId === null || body.assignedToId === '') {
    assignedToId = null;
  } else if (body.assignedToId && isUuid(String(body.assignedToId))) {
    const requestedOwner = String(body.assignedToId);
    if (!manager && requestedOwner !== caller.userId) {
      throw new Error('Only managers/admins can assign tasks to other team members.');
    }
    const targetUser = await prisma.user.findUnique({
      where: { id: requestedOwner },
      select: { id: true, organizationId: true, isActive: true },
    });
    if (!targetUser || !targetUser.isActive) {
      throw new Error('Selected task owner not found or inactive.');
    }
    if (!superAdmin && !isSameOrg(targetUser.organizationId, callerOrg)) {
      throw new Error('Forbidden: Cannot assign task to a user outside your organization.');
    }
    assignedToId = targetUser.id;
  }

  // Validate linked entities inside organization
  let applicationId: string | null = body.applicationId && isUuid(String(body.applicationId)) ? String(body.applicationId) : null;
  let candidateId: string | null = body.candidateId && isUuid(String(body.candidateId)) ? String(body.candidateId) : null;
  let jobId: string | null = body.jobId && isUuid(String(body.jobId)) ? String(body.jobId) : null;
  let clientId: string | null = body.clientId && isUuid(String(body.clientId)) ? String(body.clientId) : null;

  if (applicationId) {
    const app = await prisma.candidateApplication.findUnique({
      where: { id: applicationId },
      select: { id: true, organizationId: true, candidate_id: true, job_id: true, job: { select: { clientId: true } } },
    });
    if (!app || (!superAdmin && !isSameOrg(app.organizationId, callerOrg))) {
      throw new Error('Linked application not found in organization.');
    }
    if (!candidateId) candidateId = app.candidate_id;
    if (!jobId) jobId = app.job_id;
    if (!clientId && app.job?.clientId) clientId = app.job.clientId;
  }

  if (candidateId) {
    const cand = await prisma.candidate.findUnique({ where: { id: candidateId }, select: { id: true, organizationId: true } });
    if (!cand || (!superAdmin && !isSameOrg(cand.organizationId, callerOrg))) {
      throw new Error('Linked candidate not found in organization.');
    }
  }

  if (jobId) {
    const job = await prisma.job.findUnique({ where: { id: jobId }, select: { id: true, organizationId: true, clientId: true } });
    if (!job || (!superAdmin && !isSameOrg(job.organizationId, callerOrg))) {
      throw new Error('Linked job not found in organization.');
    }
    if (!clientId && job.clientId) clientId = job.clientId;
  }

  if (clientId) {
    const client = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true, organizationId: true } });
    if (!client || (!superAdmin && !isSameOrg(client.organizationId, callerOrg))) {
      throw new Error('Linked client not found in organization.');
    }
  }

  const creatorId = await resolveValidCreatorUserId(callerOrg, [caller.userId]);
  if (!creatorId) {
    throw new Error('Could not resolve valid creator account.');
  }

  const taskCode = await generateNextTaskCode(callerOrg);
  const completedAt = status === TaskStatus.COMPLETED ? new Date() : null;
  const completionNotes = body.completionNotes ? String(body.completionNotes).trim() : null;

  const created = await prisma.task.create({
    data: {
      taskCode,
      organizationId: callerOrg,
      jobId,
      candidateId,
      applicationId,
      clientId,
      assignedToId,
      createdById: creatorId,
      title,
      description,
      taskType,
      priority,
      status,
      dueAt,
      completedAt,
      completionNotes,
      triggerType: 'MANUAL',
      triggerKey: null,
      reminderEnabled,
      reminderAt,
      reminderOffsetHours,
      reminderChannel,
    },
    include: TASK_INCLUDE,
  });

  await recordActivityLog({
    organizationId: callerOrg,
    actorId: caller.userId,
    actorEmail: caller.email,
    actorRole: caller.role,
    action: 'TASK_CREATED',
    entityType: 'Task',
    entityId: created.id,
    summary: `Created task ${taskCode}: ${created.title}`,
    changes: {
      taskCode,
      taskType,
      priority,
      status,
      assignedToId,
      candidateId,
      jobId,
      applicationId,
      clientId,
    },
  }).catch(() => null);

  return formatTaskDto(created);
}

export async function updateTaskForCaller(
  caller: TaskCallerContext,
  taskId: string,
  body: Record<string, any>
) {
  const callerOrg = caller.organizationId || 'org-tasknera';
  const superAdmin = isSuperAdminUser(caller);
  const manager = isTaskManagerRole(caller);

  const existing = await prisma.task.findUnique({
    where: { id: taskId },
    include: TASK_INCLUDE,
  });

  if (!existing || existing.deletedAt) {
    const err: any = new Error('Task not found.');
    err.statusCode = 404;
    throw err;
  }

  if (!superAdmin && !isSameOrg(existing.organizationId, callerOrg)) {
    const err: any = new Error('Forbidden: Task belongs to another organization.');
    err.statusCode = 403;
    throw err;
  }

  if (!manager && existing.assignedToId !== caller.userId && existing.createdById !== caller.userId) {
    const err: any = new Error('Forbidden: You can only update tasks assigned to you or created by you.');
    err.statusCode = 403;
    throw err;
  }

  const updateData: Record<string, any> = {};

  if (body.title !== undefined) {
    const cleanTitle = String(body.title || '').trim();
    if (cleanTitle.length < 2) throw new Error('Task title must be at least 2 characters.');
    updateData.title = cleanTitle;
  }
  if (body.description !== undefined) {
    updateData.description = body.description ? String(body.description).trim() : null;
  }
  if (body.taskType !== undefined) {
    updateData.taskType = String(body.taskType || 'FOLLOW_UP').toUpperCase().trim() || 'FOLLOW_UP';
  }
  if (body.priority !== undefined) {
    const { priority } = validateTaskPayload({ title: updateData.title || existing.title, priority: body.priority });
    updateData.priority = priority;
  }
  if (body.status !== undefined) {
    const { status } = validateTaskPayload({ title: updateData.title || existing.title, status: body.status });
    updateData.status = status;
    if (status === TaskStatus.COMPLETED) {
      updateData.completedAt = existing.completedAt || new Date();
    } else {
      updateData.completedAt = null;
    }
  }
  if (body.completionNotes !== undefined) {
    updateData.completionNotes = body.completionNotes ? String(body.completionNotes).trim() : null;
  }

  let nextDueAt = existing.dueAt;
  if (body.dueAt !== undefined) {
    if (!body.dueAt) {
      nextDueAt = null;
      updateData.dueAt = null;
    } else {
      const parsed = parseValidDate(body.dueAt);
      if (!parsed) throw new Error('Invalid due date value.');
      nextDueAt = parsed;
      updateData.dueAt = parsed;
    }
  }

  const nextReminderEnabled = body.reminderEnabled !== undefined ? Boolean(body.reminderEnabled) : existing.reminderEnabled;
  const nextReminderOffset =
    body.reminderOffsetHours !== undefined && Number.isFinite(Number(body.reminderOffsetHours))
      ? Math.max(0, Math.min(168, Math.round(Number(body.reminderOffsetHours))))
      : (existing.reminderOffsetHours ?? 24);

  if (
    body.reminderEnabled !== undefined ||
    body.reminderOffsetHours !== undefined ||
    body.reminderAt !== undefined ||
    body.dueAt !== undefined
  ) {
    updateData.reminderEnabled = nextReminderEnabled;
    updateData.reminderOffsetHours = nextReminderOffset;
    const explicitRem = body.reminderAt !== undefined ? parseValidDate(body.reminderAt) : null;
    updateData.reminderAt = computeReminderAt({
      dueAt: nextDueAt,
      reminderEnabled: nextReminderEnabled,
      reminderOffsetHours: nextReminderOffset,
      explicitReminderAt: explicitRem,
    });
  }

  if (body.reminderChannel && ['IN_APP', 'EMAIL', 'BOTH'].includes(String(body.reminderChannel).toUpperCase())) {
    updateData.reminderChannel = String(body.reminderChannel).toUpperCase();
  }

  if (body.assignedToId !== undefined) {
    if (!body.assignedToId) {
      if (!manager && existing.createdById !== caller.userId) {
        throw new Error('Only managers can unassign tasks.');
      }
      updateData.assignedToId = null;
    } else if (isUuid(String(body.assignedToId))) {
      const nextOwner = String(body.assignedToId);
      if (!manager && nextOwner !== caller.userId && nextOwner !== existing.assignedToId) {
        throw new Error('Only managers/admins can reassign tasks to other team members.');
      }
      const u = await prisma.user.findUnique({ where: { id: nextOwner }, select: { id: true, organizationId: true, isActive: true } });
      if (!u || !u.isActive) throw new Error('Selected assignee not found.');
      if (!superAdmin && !isSameOrg(u.organizationId, existing.organizationId)) {
        throw new Error('Forbidden: Cannot assign task outside organization.');
      }
      updateData.assignedToId = u.id;
    }
  }

  if (body.candidateId !== undefined) {
    updateData.candidateId = body.candidateId && isUuid(String(body.candidateId)) ? String(body.candidateId) : null;
  }
  if (body.jobId !== undefined) {
    updateData.jobId = body.jobId && isUuid(String(body.jobId)) ? String(body.jobId) : null;
  }
  if (body.applicationId !== undefined) {
    updateData.applicationId = body.applicationId && isUuid(String(body.applicationId)) ? String(body.applicationId) : null;
  }
  if (body.clientId !== undefined) {
    updateData.clientId = body.clientId && isUuid(String(body.clientId)) ? String(body.clientId) : null;
  }

  const updated = await prisma.task.update({
    where: { id: existing.id },
    data: updateData,
    include: TASK_INCLUDE,
  });

  const diff = computeRecordDiff(
    {
      title: existing.title,
      status: existing.status,
      priority: existing.priority,
      assignedToId: existing.assignedToId,
      dueAt: existing.dueAt,
      completionNotes: existing.completionNotes,
    },
    {
      title: updated.title,
      status: updated.status,
      priority: updated.priority,
      assignedToId: updated.assignedToId,
      dueAt: updated.dueAt,
      completionNotes: updated.completionNotes,
    }
  );

  await recordActivityLog({
    organizationId: existing.organizationId,
    actorId: caller.userId,
    actorEmail: caller.email,
    actorRole: caller.role,
    action: updated.status === TaskStatus.COMPLETED && existing.status !== TaskStatus.COMPLETED ? 'TASK_COMPLETED' : 'TASK_UPDATED',
    entityType: 'Task',
    entityId: updated.id,
    summary:
      updated.status === TaskStatus.COMPLETED
        ? `Completed task ${updated.taskCode || updated.id}: ${updated.title}`
        : `Updated task ${updated.taskCode || updated.id}: ${updated.title}`,
    previousValue: diff.previousValue,
    newValue: diff.newValue,
    changes: {
      previousStatus: existing.status,
      newStatus: updated.status,
      completionNotes: updated.completionNotes,
      assignedToId: updated.assignedToId,
    },
  }).catch(() => null);

  return formatTaskDto(updated);
}

export async function deleteTaskForCaller(caller: TaskCallerContext, taskId: string, reason?: string | null): Promise<void> {
  const callerOrg = caller.organizationId || 'org-tasknera';
  const superAdmin = isSuperAdminUser(caller);
  const manager = isTaskManagerRole(caller);

  const existing = await prisma.task.findUnique({
    where: { id: taskId },
    select: { id: true, organizationId: true, createdById: true, assignedToId: true, taskCode: true, title: true, status: true, deletedAt: true },
  });

  if (!existing || existing.deletedAt) {
    const err: any = new Error('Task not found.');
    err.statusCode = 404;
    throw err;
  }

  if (!superAdmin && !isSameOrg(existing.organizationId, callerOrg)) {
    const err: any = new Error('Forbidden: Task belongs to another organization.');
    err.statusCode = 403;
    throw err;
  }

  if (!manager && existing.createdById !== caller.userId) {
    const err: any = new Error('Forbidden: Only managers or the task creator can delete this task.');
    err.statusCode = 403;
    throw err;
  }

  const now = new Date();
  const deleteReason = reason ? String(reason).trim() : 'Soft deleted by user';
  await prisma.task.update({
    where: { id: existing.id },
    data: {
      deletedAt: now,
      deletedById: isUuid(caller.userId) ? caller.userId : null,
      deleteReason,
    },
  });

  await recordActivityLog({
    organizationId: existing.organizationId,
    actorId: caller.userId,
    actorEmail: caller.email,
    actorRole: caller.role,
    action: 'TASK_SOFT_DELETED',
    entityType: 'Task',
    entityId: existing.id,
    summary: `Soft-deleted task ${existing.taskCode || existing.id}: ${existing.title}`,
    previousValue: { deletedAt: null, status: existing.status, title: existing.title },
    newValue: { deletedAt: now.toISOString(), deletedById: caller.userId, deleteReason },
  }).catch(() => null);
}
