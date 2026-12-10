import { ApplicationStage } from '@prisma/client';
import prisma from '../config/prisma';
import { buildOrgFilter, isSameOrg, isUuid } from '../utils/orgUtils';
import { deriveApplicationOutcomeFromStage, normalizeToApplicationStage } from '../utils/dbValidation';
import { recordActivityLog, recordApplicationEvent } from './activityHistoryService';

export const APPLICATION_OUTCOMES = [
  'IN_PROGRESS',
  'SHORTLISTED',
  'SUBMITTED',
  'INTERVIEWING',
  'SELECTED',
  'OFFERED',
  'HIRED',
  'REJECTED',
  'ON_HOLD',
  'WITHDRAWN',
  'ARCHIVED',
] as const;

export const APPLICATION_STATUSES = ['active', 'on_hold', 'rejected', 'hired', 'withdrawn', 'closed', 'archived_orphan'] as const;

export async function generateNextApplicationCode(organizationId: string): Promise<string> {
  const rows = await prisma.candidateApplication
    .findMany({
      where: {
        organizationId: buildOrgFilter(organizationId),
        applicationCode: { not: null },
      },
      select: { applicationCode: true },
    })
    .catch(() => []);

  let maxNum = 1000;
  for (const r of rows) {
    const m = String(r.applicationCode || '').match(/^APP-(\d+)$/i);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return `APP-${maxNum + 1}`;
}

export async function resolveAuthorizedApplication(
  idOrCode: string,
  callerOrg: string,
  isSuperAdmin: boolean
): Promise<{ app: any | null; forbidden: boolean }> {
  const key = String(idOrCode || '').trim();
  if (!key) return { app: null, forbidden: false };

  let app: any = null;
  if (isUuid(key)) {
    app = await prisma.candidateApplication.findUnique({ where: { id: key } }).catch(() => null);
  } else if (/^APP-\d+$/i.test(key)) {
    app = await prisma.candidateApplication
      .findFirst({
        where: {
          applicationCode: key.toUpperCase(),
          ...(isSuperAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) }),
        },
      })
      .catch(() => null);
  }

  if (!app) return { app: null, forbidden: false };
  const appOrg = app.organizationId || 'org-tasknera';
  if (!isSuperAdmin && !isSameOrg(appOrg, callerOrg)) {
    return { app: null, forbidden: true };
  }
  return { app, forbidden: false };
}

export async function recordAppStageOrMutationEvents(params: {
  organizationId: string;
  applicationId: string;
  candidateId: string;
  jobId: string;
  fromStage?: string | null;
  toStage?: ApplicationStage | string | null;
  eventType: string;
  title: string;
  description?: string | null;
  actorId?: string | null;
  actorEmail?: string | null;
  actorName?: string | null;
  actorRole?: string | null;
  metadata?: Record<string, unknown>;
}) {
  await recordApplicationEvent({
    organizationId: params.organizationId,
    applicationId: params.applicationId,
    candidateId: params.candidateId,
    jobId: params.jobId,
    eventType: params.eventType,
    fromStage: params.fromStage || null,
    toStage: params.toStage ? String(params.toStage) : null,
    title: params.title,
    description: params.description || null,
    actorId: params.actorId || null,
    actorName: params.actorName || params.actorEmail || null,
    actorRole: params.actorRole || null,
    metadata: params.metadata,
  });

  await recordActivityLog({
    organizationId: params.organizationId,
    actorId: params.actorId || null,
    actorEmail: params.actorEmail || null,
    actorRole: params.actorRole || null,
    action: params.eventType,
    entityType: 'CandidateApplication',
    entityId: params.applicationId,
    summary: params.title,
    changes: {
      candidateId: params.candidateId,
      jobId: params.jobId,
      fromStage: params.fromStage || null,
      toStage: params.toStage || null,
      ...(params.metadata || {}),
    },
  });
}

export function deriveAppStatusFromStage(stage: ApplicationStage): string {
  if (stage === ApplicationStage.JOINED) return 'hired';
  if (stage === ApplicationStage.REJECTED || stage === ApplicationStage.DROPPED) return 'rejected';
  if (stage === ApplicationStage.WITHDRAWN) return 'withdrawn';
  if (stage === ApplicationStage.ON_HOLD) return 'on_hold';
  return 'active';
}

export { deriveApplicationOutcomeFromStage, normalizeToApplicationStage };
