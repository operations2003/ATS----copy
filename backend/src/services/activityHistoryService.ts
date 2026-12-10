import prisma from '../config/prisma';
import { ApplicationStage, Prisma } from '@prisma/client';

/**
 * Records an immutable application-level timeline event for independent per-application progress history.
 */
export async function recordApplicationEvent(params: {
  organizationId: string;
  applicationId: string;
  candidateId: string;
  jobId: string;
  eventType: string;
  title: string;
  description?: string | null;
  fromStage?: ApplicationStage | string | null;
  toStage?: ApplicationStage | string | null;
  metadata?: Record<string, unknown>;
  actorId?: string | null;
  actorName?: string | null;
  actorRole?: string | null;
  eventKey?: string;
}): Promise<void> {
  if (!params.applicationId || !params.candidateId || !params.jobId) return;
  try {
    const data = {
      organizationId: params.organizationId,
      applicationId: params.applicationId,
      candidateId: params.candidateId,
      jobId: params.jobId,
      eventType: params.eventType,
      fromStage: params.fromStage ? String(params.fromStage) : null,
      toStage: params.toStage ? String(params.toStage) : null,
      title: params.title,
      description: params.description || null,
      metadata: (params.metadata as Prisma.InputJsonValue) || undefined,
      actorId: params.actorId || null,
      actorName: params.actorName || null,
      actorRole: params.actorRole || null,
    };

    if (params.eventKey) {
      await prisma.applicationEvent.upsert({
        where: {
          organizationId_eventKey: {
            organizationId: params.organizationId,
            eventKey: params.eventKey,
          },
        },
        update: {},
        create: { ...data, eventKey: params.eventKey },
      });
    } else {
      await prisma.applicationEvent.create({ data });
    }
  } catch (err: any) {
    console.warn('[ApplicationEvent Notice]:', err?.message || err);
  }
}

/**
 * Records a clean structured system/user activity log entry decoupled from AuditLog binary blobs.
 */
export async function recordActivityLog(params: {
  organizationId: string;
  actorId?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  summary: string;
  changes?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
  activityKey?: string;
}): Promise<void> {
  try {
    const data = {
      organizationId: params.organizationId,
      actorId: params.actorId || null,
      actorEmail: params.actorEmail || null,
      actorRole: params.actorRole || null,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId || null,
      summary: params.summary,
      changes: (params.changes as Prisma.InputJsonValue) || undefined,
      ipAddress: params.ipAddress || null,
      userAgent: params.userAgent || null,
    };

    if (params.activityKey) {
      await prisma.activityLog.upsert({
        where: {
          organizationId_activityKey: {
            organizationId: params.organizationId,
            activityKey: params.activityKey,
          },
        },
        update: {},
        create: { ...data, activityKey: params.activityKey },
      });
    } else {
      await prisma.activityLog.create({ data });
    }
  } catch (err: any) {
    console.warn('[ActivityLog Notice]:', err?.message || err);
  }
}
