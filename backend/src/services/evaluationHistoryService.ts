import { ApplicationStage, Prisma } from '@prisma/client';
import prisma from '../config/prisma';
import { isUuid } from '../utils/orgUtils';
import { generateNextApplicationCode } from './applicationService';
import { recordApplicationEvent } from './activityHistoryService';

export type EvaluationTriggerType =
  | 'AI_EVALUATION'
  | 'RE_EVALUATION'
  | 'RECRUITER_OVERRIDE'
  | 'RECRUITER_DECISION';

export interface SaveEvaluationWithVersionInput {
  organizationId: string;
  candidateId: string;
  jobId: string;
  candidateJobId?: string | null;
  actorUserId: string;
  actorRole?: string | null;
  actorName?: string | null;
  score: number;
  atsScore?: number | null;
  matchLevel?: string | null;
  mandatoryCompliance?: string | null;
  mandatoryFailed?: boolean;
  /** Explicit human decision. During AI runs this should remain REVIEW unless an existing human decision is preserved. */
  explicitDecision?: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT' | null;
  decisionReason?: string | null;
  recruiterNotes?: string | null;
  aiModel?: string | null;
  scoringVersion?: string | null;
  isDeterministic?: boolean;
  triggerType: EvaluationTriggerType;
  auditData: Record<string, any>;
  evaluatedAt?: Date;
}

/**
 * Ensures every Evaluation is linked to a CandidateApplication without ever auto-shortlisting
 * or overriding an existing workflow stage, and snapshots every EvaluationVersion cleanly.
 */
export async function saveEvaluationWithVersion(
  input: SaveEvaluationWithVersionInput
): Promise<{ evaluation: any; version: any; applicationId: string | null }> {
  const {
    organizationId,
    candidateId,
    jobId,
    candidateJobId,
    actorUserId,
    actorRole,
    actorName,
    score,
    atsScore,
    matchLevel,
    mandatoryCompliance,
    mandatoryFailed,
    explicitDecision,
    decisionReason,
    recruiterNotes,
    aiModel,
    scoringVersion,
    isDeterministic,
    triggerType,
    auditData,
  } = input;

  const timestamp = input.evaluatedAt || new Date();
  const safeScore = Math.min(100, Math.max(0, Math.round(Number(score) || 0)));
  const safeAtsScore =
    atsScore !== undefined && atsScore !== null
      ? Math.min(100, Math.max(0, Math.round(Number(atsScore))))
      : safeScore;

  // 1. Link CandidateApplication if both IDs are valid UUIDs — NEVER auto-shortlist on evaluation!
  let applicationId: string | null = null;
  let existingAppStage: ApplicationStage | null = null;

  if (isUuid(candidateId) && isUuid(jobId)) {
    try {
      const existingApp = await prisma.candidateApplication.findUnique({
        where: { job_id_candidate_id: { job_id: jobId, candidate_id: candidateId } },
        select: { id: true, applicationCode: true, currentStage: true },
      });

      if (existingApp) {
        existingAppStage = existingApp.currentStage;
        const appCode =
          existingApp.applicationCode || (await generateNextApplicationCode(organizationId).catch(() => undefined));
        const updatedApp = await prisma.candidateApplication.update({
          where: { id: existingApp.id },
          data: {
            organizationId,
            match_score: safeScore,
            ...(appCode && !existingApp.applicationCode ? { applicationCode: appCode } : {}),
            updated_at: timestamp,
          },
          select: { id: true },
        });
        applicationId = updatedApp.id;
      } else {
        const appCode = await generateNextApplicationCode(organizationId).catch(() => undefined);
        const createdApp = await prisma.candidateApplication.create({
          data: {
            applicationCode: appCode,
            organizationId,
            job_id: jobId,
            candidate_id: candidateId,
            match_score: safeScore,
            stage: 'SCREENING',
            currentStage: ApplicationStage.SCREENING,
            stageEnteredAt: timestamp,
            assignedRecruiterId: isUuid(actorUserId) ? actorUserId : null,
            status: 'active',
          },
          select: { id: true },
        });
        applicationId = createdApp.id;
        existingAppStage = ApplicationStage.SCREENING;
      }
    } catch (appErr) {
      console.warn('[EvaluationHistory] Application link notice:', appErr);
    }
  }

  // 2. Fetch existing Evaluation row (single latest projection per candidateId + jobId)
  const existingEval = await prisma.evaluation
    .findFirst({
      where: { candidateId, jobId },
      include: {
        versions: {
          orderBy: { versionNumber: 'desc' },
          take: 1,
          select: { versionNumber: true },
        },
      },
    })
    .catch(() => null);

  // Automated AI runs NEVER auto-approve or finalize human workflow decision
  const resolvedDecision =
    explicitDecision ||
    (existingEval?.decision === 'SUBMIT' || existingEval?.decision === 'DO NOT SUBMIT' || existingEval?.decision === 'REJECT'
      ? existingEval.decision
      : 'REVIEW');

  const isHumanReviewTrigger =
    triggerType === 'RECRUITER_DECISION' || triggerType === 'RECRUITER_OVERRIDE';

  let evaluationRecord: any;
  let versionNumber = 1;

  if (existingEval) {
    // Backfill v1 snapshot if existing evaluation predated EvaluationVersion tracking
    if (!existingEval.versions || existingEval.versions.length === 0) {
      await prisma.evaluationVersion
        .create({
          data: {
            organizationId: existingEval.organizationId || organizationId,
            evaluationId: existingEval.id,
            applicationId: existingEval.applicationId || applicationId,
            candidateId: existingEval.candidateId,
            jobId: existingEval.jobId,
            createdByUserId: isUuid(existingEval.evaluatedBy)
              ? existingEval.evaluatedBy
              : isUuid(existingEval.createdByUserId)
              ? existingEval.createdByUserId
              : null,
            versionNumber: 1,
            triggerType: 'AI_EVALUATION',
            score: existingEval.score,
            atsScore: existingEval.atsScore ?? existingEval.score,
            matchLevel: existingEval.matchLevel,
            mandatoryCompliance: existingEval.mandatoryCompliance,
            mandatoryFailed: Boolean(existingEval.mandatoryFailed),
            decision: existingEval.decision || 'REVIEW',
            decisionReason: existingEval.decisionReason,
            aiModel: existingEval.aiModel,
            scoringVersion: existingEval.scoringVersion,
            auditData: (existingEval.auditData as Prisma.InputJsonValue) || {},
            createdAt: existingEval.createdAt,
          },
        })
        .catch(() => null);
      versionNumber = Math.max(existingEval.currentVersion || 1, 1) + 1;
    } else {
      versionNumber = Math.max(existingEval.versions[0].versionNumber, existingEval.currentVersion || 1) + 1;
    }

    const enrichedAudit = {
      ...auditData,
      evaluationId: existingEval.id,
      applicationId,
      versionNumber,
      evaluatedAt: timestamp.toISOString(),
      status: 'completed',
    };

    evaluationRecord = await prisma.evaluation.update({
      where: { id: existingEval.id },
      data: {
        organizationId,
        applicationId: applicationId ?? existingEval.applicationId,
        candidateJobId: candidateJobId ?? existingEval.candidateJobId ?? jobId,
        score: safeScore,
        atsScore: safeAtsScore,
        matchLevel: matchLevel ?? existingEval.matchLevel,
        mandatoryCompliance: mandatoryCompliance ?? existingEval.mandatoryCompliance,
        mandatoryFailed: mandatoryFailed ?? existingEval.mandatoryFailed,
        decision: resolvedDecision,
        ...(decisionReason !== undefined ? { decisionReason } : {}),
        ...(recruiterNotes !== undefined ? { recruiterNotes } : {}),
        ...(isHumanReviewTrigger
          ? {
              reviewedByUserId: isUuid(actorUserId) ? actorUserId : null,
              reviewedAt: timestamp,
            }
          : {}),
        aiModel: aiModel ?? existingEval.aiModel,
        scoringVersion: scoringVersion ?? existingEval.scoringVersion,
        isDeterministic: Boolean(isDeterministic),
        currentVersion: versionNumber,
        status: 'COMPLETED',
        evaluatedBy: isUuid(actorUserId) ? actorUserId : existingEval.evaluatedBy,
        auditData: enrichedAudit as Prisma.InputJsonValue,
        updatedAt: timestamp,
      },
    });
  } else {
    const preAudit = {
      ...auditData,
      applicationId,
      versionNumber: 1,
      evaluatedAt: timestamp.toISOString(),
      status: 'completed',
    };

    evaluationRecord = await prisma.evaluation.create({
      data: {
        organizationId,
        applicationId,
        candidateId,
        jobId,
        candidateJobId: candidateJobId || jobId,
        createdByUserId: actorUserId,
        evaluatedBy: isUuid(actorUserId) ? actorUserId : actorUserId,
        score: safeScore,
        atsScore: safeAtsScore,
        matchLevel: matchLevel || null,
        mandatoryCompliance: mandatoryCompliance || 'N/A',
        mandatoryFailed: Boolean(mandatoryFailed),
        decision: resolvedDecision,
        decisionReason: decisionReason || null,
        recruiterNotes: recruiterNotes || null,
        ...(isHumanReviewTrigger
          ? {
              reviewedByUserId: isUuid(actorUserId) ? actorUserId : null,
              reviewedAt: timestamp,
            }
          : {}),
        aiModel: aiModel || null,
        scoringVersion: scoringVersion || null,
        isDeterministic: Boolean(isDeterministic),
        currentVersion: 1,
        status: 'COMPLETED',
        auditData: preAudit as Prisma.InputJsonValue,
      },
    });
  }

  // 3. Persist immutable EvaluationVersion record
  const versionAudit = {
    ...auditData,
    evaluationId: evaluationRecord.id,
    applicationId,
    versionNumber,
    evaluatedAt: timestamp.toISOString(),
    status: 'completed',
  };

  const versionRecord = await prisma.evaluationVersion
    .create({
      data: {
        organizationId,
        evaluationId: evaluationRecord.id,
        applicationId,
        candidateId,
        jobId,
        createdByUserId: isUuid(actorUserId) ? actorUserId : null,
        versionNumber,
        triggerType,
        score: safeScore,
        atsScore: safeAtsScore,
        matchLevel: matchLevel || evaluationRecord.matchLevel,
        mandatoryCompliance: mandatoryCompliance || evaluationRecord.mandatoryCompliance,
        mandatoryFailed: Boolean(mandatoryFailed ?? evaluationRecord.mandatoryFailed),
        decision: resolvedDecision,
        decisionReason: decisionReason || null,
        aiModel: aiModel || evaluationRecord.aiModel,
        scoringVersion: scoringVersion || evaluationRecord.scoringVersion,
        auditData: versionAudit as Prisma.InputJsonValue,
        createdAt: timestamp,
      },
    })
    .catch((err) => {
      console.warn('[EvaluationVersion] Version record creation notice:', err?.message || err);
      return null;
    });

  // 4. Record ApplicationEvent timeline entry
  if (applicationId) {
    const eventType =
      triggerType === 'RECRUITER_DECISION'
        ? 'RECRUITER_DECISION'
        : triggerType === 'RECRUITER_OVERRIDE'
        ? 'RECRUITER_OVERRIDE'
        : versionNumber > 1
        ? 'RE_EVALUATION_COMPLETED'
        : 'EVALUATION_COMPLETED';

    const titleMap: Record<EvaluationTriggerType, string> = {
      AI_EVALUATION: `AI evaluation v${versionNumber} completed (${safeScore}%)`,
      RE_EVALUATION: `JD re-evaluation v${versionNumber} completed (${safeScore}%)`,
      RECRUITER_OVERRIDE: `Recruiter criteria review v${versionNumber} (${safeScore}%)`,
      RECRUITER_DECISION: `Recruiter decision recorded: ${resolvedDecision} (v${versionNumber})`,
    };

    await recordApplicationEvent({
      organizationId,
      applicationId,
      candidateId,
      jobId,
      eventType,
      toStage: existingAppStage || ApplicationStage.SCREENING,
      title: titleMap[triggerType],
      description: decisionReason || evaluationRecord.matchLevel || undefined,
      metadata: {
        evaluationId: evaluationRecord.id,
        versionNumber,
        score: safeScore,
        decision: resolvedDecision,
      },
      actorId: isUuid(actorUserId) ? actorUserId : null,
      actorName: actorName || undefined,
      actorRole: actorRole || undefined,
    }).catch(() => null);
  }

  return { evaluation: evaluationRecord, version: versionRecord, applicationId };
}

/**
 * Fetches ordered EvaluationVersion snapshots (vN .. v1) with graceful legacy v1 synthesis.
 */
export async function getEvaluationVersionHistory(
  evaluationId: string,
  legacyEval?: {
    id: string;
    score: number;
    atsScore?: number | null;
    matchLevel?: string | null;
    mandatoryCompliance?: string | null;
    mandatoryFailed?: boolean;
    decision?: string;
    decisionReason?: string | null;
    aiModel?: string | null;
    scoringVersion?: string | null;
    auditData?: any;
    createdAt?: Date;
    updatedAt?: Date;
    creator?: { name?: string | null; email?: string | null } | null;
  }
) {
  const rows = await prisma.evaluationVersion
    .findMany({
      where: { evaluationId },
      include: {
        creator: { select: { id: true, name: true, email: true, role: true } },
      },
      orderBy: { versionNumber: 'desc' },
    })
    .catch(() => []);

  if (rows.length > 0) {
    return rows.map((v) => ({
      id: v.id,
      versionNumber: v.versionNumber,
      triggerType: v.triggerType,
      score: Math.round(v.score),
      atsScore: Math.round(v.atsScore ?? v.score),
      matchLevel: v.matchLevel,
      mandatoryCompliance: v.mandatoryCompliance,
      mandatoryFailed: v.mandatoryFailed,
      decision: v.decision,
      decisionReason: v.decisionReason,
      aiModel: v.aiModel,
      scoringVersion: v.scoringVersion,
      createdAt: v.createdAt.toISOString(),
      createdBy: v.creator?.name || v.creator?.email || 'ATS Engine',
      auditData: v.auditData,
    }));
  }

  if (legacyEval) {
    return [
      {
        id: `${legacyEval.id}-v1`,
        versionNumber: 1,
        triggerType: 'AI_EVALUATION',
        score: Math.round(legacyEval.score),
        atsScore: Math.round(legacyEval.atsScore ?? legacyEval.score),
        matchLevel: legacyEval.matchLevel || null,
        mandatoryCompliance: legacyEval.mandatoryCompliance || null,
        mandatoryFailed: Boolean(legacyEval.mandatoryFailed),
        decision: legacyEval.decision || 'REVIEW',
        decisionReason: legacyEval.decisionReason || null,
        aiModel: legacyEval.aiModel || null,
        scoringVersion: legacyEval.scoringVersion || null,
        createdAt: (legacyEval.updatedAt || legacyEval.createdAt || new Date()).toISOString(),
        createdBy: legacyEval.creator?.name || legacyEval.creator?.email || 'ATS Engine',
        auditData: legacyEval.auditData,
      },
    ];
  }

  return [];
}
