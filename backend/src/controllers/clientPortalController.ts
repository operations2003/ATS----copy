import { Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';
import { resolveValidCandidateName } from '../services/cvParsingService';
import { parseJobDescription } from '../services/jdParsingService';
import { deduplicateRequirements, normalizeCategory } from '../utils/requirementUtils';
import { isSuperAdminUser, isSameOrg, resolveAuditOrgId } from '../utils/orgUtils';
import { persistJobDocumentBinary, cascadeDeleteJobsFromDb } from '../services/jobDocumentService';
import {
  generateNextJobCode,
  recordJobActivity,
  resolveOrUpsertClient,
  syncJobRecruiters,
} from '../services/jobManagementService';
import { deleteCandidate } from './candidateController';
import { triggerTaskForStageTransition } from '../services/taskService';

export type ClientJdWorkflowStatus =
  | 'PENDING_REVIEW'
  | 'SENT_FOR_INTERVIEW'
  | 'NOT_SENT'
  | 'SELECTED'
  | 'REJECTED';

export interface SubmissionStats {
  total: number;
  pendingReview: number;
  sentForInterview: number;
  notSent: number;
  selected: number;
  rejected: number;
  submittedCount?: number;
}

export interface ClientJdRecord {
  id: string;
  jobId?: string;
  title: string;
  description?: string;
  department?: string;
  location?: string;
  workMode?: string;
  mode?: string;
  salary?: string;
  status?: string;
  assignedRecruiter?: string;
  createdAt?: string;
  mandatoryRequirementsCount?: number;
  totalRequirementsCount?: number;
  requirements?: any[];
  uploadedBy?: 'CLIENT' | 'RECRUITER' | 'ADMIN';
  uploadedByName?: string;
  fileName?: string;
  enabledRounds?: string[];
  pipelineStages?: string[];
  submissionStats?: SubmissionStats;
}

export const JD_INTERVIEW_ROUNDS = ['Round 1', 'Round 2', 'Round 3'] as const;
export const JD_PIPELINE_STAGES_ORDER = [
  'Screened',
  'Shortlisted',
  'Round 1',
  'Round 2',
  'Round 3',
  'Selected',
  'Joined',
] as const;

const normalizeSingleRoundName = (val: unknown): (typeof JD_INTERVIEW_ROUNDS)[number] | null => {
  const s = String(val || '').toLowerCase().replace(/[_-]+/g, ' ').trim();
  if (!s) return null;
  if (s === 'round 1' || s === 'round1' || s === 'r1') return 'Round 1';
  if (s === 'round 2' || s === 'round2' || s === 'r2') return 'Round 2';
  if (s === 'round 3' || s === 'round3' || s === 'r3') return 'Round 3';
  return null;
};

/**
 * Normalizes custom per-JD interview round configuration (ON/OFF toggles for Round 1, Round 2, Round 3)
 * into canonical enabledRounds + ordered pipelineStages arrays.
 */
export const normalizeJdPipelineConfig = (input?: {
  enabledRounds?: unknown;
  pipelineStages?: unknown;
}): {
  enabledRounds: string[];
  pipelineStages: string[];
  isCustom: boolean;
} => {
  const hasEnabledRounds = Array.isArray(input?.enabledRounds);
  const hasPipelineStages = Array.isArray(input?.pipelineStages);

  if (!hasEnabledRounds && !hasPipelineStages) {
    return {
      enabledRounds: [...JD_INTERVIEW_ROUNDS],
      pipelineStages: [...JD_PIPELINE_STAGES_ORDER],
      isCustom: false,
    };
  }

  const rawSource = hasEnabledRounds ? (input!.enabledRounds as unknown[]) : (input!.pipelineStages as unknown[]);
  const pickedSet = new Set<string>();
  for (const item of rawSource) {
    const norm = normalizeSingleRoundName(item);
    if (norm) pickedSet.add(norm);
  }

  const enabledRounds = JD_INTERVIEW_ROUNDS.filter((r) => pickedSet.has(r));
  const pipelineStages = ['Screened', 'Shortlisted', ...enabledRounds, 'Selected', 'Joined'];
  return {
    enabledRounds,
    pipelineStages,
    isCustom: true,
  };
};

export interface ClientPortalRecord {
  id: string;
  clientName: string;
  targetRole?: string;
  contactName?: string;
  clientEmail?: string;
  clientPhone?: string;
  welcomeNote?: string;
  token: string;
  shareUrl: string;
  expiresAt: string;
  createdAt: string;
  views: number;
  assignedMember?: string;
  assignedMemberRole?: string;
  assignedAt?: string;
  organizationId?: string;
  createdBy?: string;
  jds?: ClientJdRecord[];
  candidates?: any[];
  summaryStats?: SubmissionStats;
}

const DATA_DIR = path.join(__dirname, '../../data');
const DATA_FILE = path.join(DATA_DIR, 'clientPortals.json');
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (val?: string | null): boolean => Boolean(val && UUID_REGEX.test(val.trim()));

export const isAdminUser = (user?: AuthRequest['user']): boolean => {
  if (!user) return false;
  const role = String(user.role || '').toUpperCase().trim();
  return ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN'].includes(role);
};

const findAuthorizedPortal = (rawId: string, user?: AuthRequest['user']): ClientPortalRecord | undefined => {
  const isSuper = isSuperAdminUser(user);
  const callerOrg = user?.organizationId || 'org-tasknera';
  return portalCache.find((p) => {
    const matchesOrg = isSuper || isSameOrg(p.organizationId, callerOrg);
    if (!matchesOrg) return false;
    return p.id === rawId || p.clientName.toLowerCase().trim() === rawId.toLowerCase();
  });
};

const emptyStats = (): SubmissionStats => ({
  total: 0,
  pendingReview: 0,
  sentForInterview: 0,
  notSent: 0,
  selected: 0,
  rejected: 0,
  submittedCount: 0,
});

const normalizeWorkflowStatus = (raw?: string | null): ClientJdWorkflowStatus => {
  const s = String(raw || '').toUpperCase().trim();
  if (
    s === 'SENT_FOR_INTERVIEW' ||
    s === 'INTERVIEW' ||
    s === 'INTERVIEW_SCHEDULED' ||
    s === 'SHORTLISTED' ||
    s === 'SUBMIT' ||
    s === 'ACCEPT'
  ) {
    return 'SENT_FOR_INTERVIEW';
  }
  if (s === 'NOT_SENT' || s === 'DECLINED' || s === 'DO_NOT_SEND') {
    return 'NOT_SENT';
  }
  if (s === 'SELECTED' || s === 'HIRED' || s === 'OFFERED') {
    return 'SELECTED';
  }
  if (s === 'REJECTED' || s === 'REJECT') {
    return 'REJECTED';
  }
  return 'PENDING_REVIEW';
};

// In-memory cache
let portalCache: ClientPortalRecord[] = [];

const loadPortals = (): ClientPortalRecord[] => {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(DATA_FILE)) {
      const content = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        portalCache = parsed;
        return portalCache;
      }
    }
  } catch (err) {
    console.warn('[ClientPortals] Error loading file:', err);
  }
  return portalCache;
};

const savePortals = (portals: ClientPortalRecord[]): void => {
  try {
    portalCache = portals;
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(portals, null, 2), 'utf8');
  } catch (err) {
    console.error('[ClientPortals] Error saving file:', err);
  }
};

if (!process.env.VERCEL) {
  loadPortals();
}

const resolveValidAuditOrgId = async (orgId?: string | null): Promise<string | null> => {
  return resolveAuditOrgId(prisma, orgId);
};

const persistPortalToDb = async (portal: ClientPortalRecord): Promise<void> => {
  try {
    const validOrgId = await resolveValidAuditOrgId(portal.organizationId);
    const existing = await prisma.auditLog.findFirst({
      where: {
        targetType: 'CLIENT_PORTAL',
        targetId: portal.id,
      },
    });
    if (existing) {
      await prisma.auditLog.update({
        where: { id: existing.id },
        data: {
          organizationId: validOrgId,
          action: 'CLIENT_PORTAL_UPDATED',
          details: portal as any,
        },
      });
    } else {
      await prisma.auditLog.create({
        data: {
          organizationId: validOrgId,
          action: 'CLIENT_PORTAL_SAVED',
          targetType: 'CLIENT_PORTAL',
          targetId: portal.id,
          details: portal as any,
        },
      });
    }
  } catch (err: any) {
    console.warn('[ClientPortals] Failed to persist portal to PostgreSQL:', err?.message || err);
  }
};

const deletePortalFromDb = async (id: string): Promise<void> => {
  try {
    await prisma.auditLog.deleteMany({
      where: {
        targetType: 'CLIENT_PORTAL',
        targetId: id,
      },
    });
  } catch (err: any) {
    console.warn('[ClientPortals] Failed to delete portal from PostgreSQL:', err?.message || err);
  }
};

const GENERIC_CLIENT_NAMES = new Set([
  'client organization',
  'enterprise client',
  'direct client',
  'client not specified',
  'test client',
  'test client 2',
  'unknown client',
]);

const canonicalOrgKey = (orgId?: string | null): string => {
  const clean = String(orgId || 'org-tasknera').trim();
  return INTERNAL_ORG_IDS.includes(clean) ? 'org-tasknera' : clean;
};

const restorePortalsFromDb = async (): Promise<void> => {
  try {
    const dbLogs = await prisma.auditLog.findMany({
      where: { targetType: 'CLIENT_PORTAL' },
      orderBy: { createdAt: 'desc' },
    });
    const restored: ClientPortalRecord[] = [];
    if (dbLogs && dbLogs.length > 0) {
      const seen = new Set<string>();
      for (const log of dbLogs) {
        if (log.targetId && !seen.has(log.targetId) && log.details) {
          seen.add(log.targetId);
          restored.push(log.details as any);
        }
      }
    }

    // Reconcile/auto-create Client Portals from persistent PostgreSQL Job records
    // so client accounts & JDs remain synced even if CLIENT_PORTAL audit logs were empty/cleared
    const dbJobs = await prisma.job
      .findMany({
        orderBy: { created_at: 'desc' },
        include: {
          requirements: { select: { id: true, is_mandatory: true } },
          user: { select: { name: true, email: true } },
        },
      })
      .catch(() => []);

    const portalsByOrgClient = new Map<string, ClientPortalRecord>();
    for (const p of restored) {
      if (!p?.clientName) continue;
      const key = `${canonicalOrgKey(p.organizationId)}:::${p.clientName.toLowerCase().trim()}`;
      if (!portalsByOrgClient.has(key)) {
        portalsByOrgClient.set(key, p);
      }
    }

    const newlySyncedPortals: ClientPortalRecord[] = [];
    for (const job of dbJobs) {
      const rawClient = String(job.client || '').trim();
      const clientLower = rawClient.toLowerCase();
      if (!rawClient || GENERIC_CLIENT_NAMES.has(clientLower)) continue;

      const orgKey = canonicalOrgKey(job.organizationId);
      const mapKey = `${orgKey}:::${clientLower}`;
      let portal = portalsByOrgClient.get(mapKey);

      const jdRecord: ClientJdRecord = {
        id: job.id,
        jobId: job.id,
        title: job.position,
        description: job.jd_text || '',
        location: job.location || 'Remote / Hybrid',
        workMode: job.work_mode || 'Hybrid',
        mode: job.work_mode || 'Hybrid',
        salary: job.salary || 'Competitive Market Rate',
        status: 'Open for CV Submissions',
        createdAt: job.created_at
          ? job.created_at.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
          : 'Recent',
        mandatoryRequirementsCount: (job.requirements || []).filter((r) => r.is_mandatory).length,
        totalRequirementsCount: (job.requirements || []).length,
        uploadedBy: 'ADMIN',
        uploadedByName: job.user?.name || job.user?.email || 'Admin',
      };

      if (!portal) {
        const digest = crypto.createHash('sha256').update(mapKey).digest('hex').slice(0, 10);
        const slug = clientLower.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'client';
        const token = `client_${slug}_${digest}`;
        portal = {
          id: `portal-${digest}`,
          clientName: rawClient,
          targetRole: job.position,
          token,
          shareUrl: `/share/${token}`,
          expiresAt: 'Never',
          createdAt: job.created_at
            ? job.created_at.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
            : 'Active',
          views: 0,
          organizationId: job.organizationId || orgKey,
          createdBy: job.created_by || undefined,
          jds: [jdRecord],
        };
        restored.push(portal);
        portalsByOrgClient.set(mapKey, portal);
        newlySyncedPortals.push(portal);
      } else {
        portal.jds = Array.isArray(portal.jds) ? portal.jds : [];
        const hasJob = portal.jds.some(
          (j) =>
            j.jobId === job.id ||
            j.id === job.id ||
            j.title.toLowerCase().trim() === job.position.toLowerCase().trim()
        );
        if (!hasJob) {
          portal.jds.push(jdRecord);
        }
      }
    }

    portalCache = restored;
    if (!process.env.VERCEL) {
      savePortals(portalCache);
    }

    for (const p of newlySyncedPortals) {
      await persistPortalToDb(p);
    }
  } catch (err: any) {
    console.warn('[ClientPortals] Failed to restore from PostgreSQL:', err?.message || err);
  }
};

const INTERNAL_ORG_IDS = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];

const orgsMatch = (orgA?: string | null, orgB?: string | null): boolean => {
  const a = String(orgA || 'org-tasknera').trim();
  const b = String(orgB || 'org-tasknera').trim();
  if (a === b) return true;
  return INTERNAL_ORG_IDS.includes(a) && INTERNAL_ORG_IDS.includes(b);
};

export const getClientPortalsSnapshot = async (
  organizationId?: string | null,
  isSuperAdmin: boolean = false
): Promise<ClientPortalRecord[]> => {
  loadPortals();
  await restorePortalsFromDb();
  if (isSuperAdmin) return portalCache;
  return portalCache.filter((p) => orgsMatch(p.organizationId, organizationId));
};

const buildClientJdRequirements = (jd: ClientJdRecord) => {
  const explicitReqs = Array.isArray(jd.requirements) ? jd.requirements : [];
  let sourceReqs = explicitReqs;

  const descText = String(jd.description || '').trim();
  const hasMeaningfulDesc =
    descText.length >= 35 && !/^Client Job Description for\s+/i.test(descText);

  if (sourceReqs.length === 0 && hasMeaningfulDesc) {
    try {
      const parsed = parseJobDescription(descText, jd.fileName || 'job_description.pdf');
      if (parsed?.data?.requirements && Array.isArray(parsed.data.requirements)) {
        sourceReqs = parsed.data.requirements;
      }
    } catch (err) {
      console.warn('[ClientPortals] Failed to parse JD description into requirements:', err);
    }
  }

  return deduplicateRequirements(
    sourceReqs
      .map((r: any) => {
        const isMand = Boolean(r.is_mandatory ?? r.isMandatory ?? r.mandatory ?? false);
        const text = String(r.requirement || r.text || r.name || '').trim();
        return {
          requirement: text,
          category: normalizeCategory(r.category),
          is_mandatory: isMand,
          weight: typeof r.weight === 'number' ? Math.min(3.0, Math.max(1.0, r.weight)) : (isMand ? 2.0 : 1.0),
          evidence_required: Boolean(r.evidence_required ?? r.evidenceRequired ?? isMand),
          source_evidence: String(r.sourceEvidence || r.source_evidence || text).trim(),
          needs_verification: Boolean(r.needs_verification ?? r.needsVerification ?? false),
        };
      })
      .filter((r: any) => r.requirement.length > 0)
  );
};

/**
 * Ensures a ClientJdRecord has a backing PostgreSQL Job record so any recruiter can upload CVs
 * against it and get deterministic ATS scoring.
 */
export const ensureJobForClientJd = async (
  portal: ClientPortalRecord,
  jd: ClientJdRecord,
  user?: AuthRequest['user']
): Promise<string | undefined> => {
  const reqList = buildClientJdRequirements(jd);
  const descText = String(jd.description || '').trim();
  const hasMeaningfulDesc =
    descText.length >= 35 && !/^Client Job Description for\s+/i.test(descText);
  const pipelineConfig = normalizeJdPipelineConfig(jd);

  const backfillExistingJobIfNeeded = async (existingJob: { id: string; jd_text: string | null; normalized_jd?: any; _count: { requirements: number } }) => {
    try {
      const updateData: any = {};
      if ((!existingJob.jd_text || existingJob.jd_text.trim().length < 20) && hasMeaningfulDesc) {
        updateData.jd_text = descText;
        updateData.original_jd = descText;
      }
      if (pipelineConfig.isCustom) {
        const prevNorm =
          existingJob.normalized_jd && typeof existingJob.normalized_jd === 'object' && !Array.isArray(existingJob.normalized_jd)
            ? existingJob.normalized_jd
            : {};
        updateData.normalized_jd = {
          ...prevNorm,
          enabledRounds: pipelineConfig.enabledRounds,
          pipelineStages: pipelineConfig.pipelineStages,
        };
      }
      if (Object.keys(updateData).length > 0) {
        await prisma.job.update({
          where: { id: existingJob.id },
          data: updateData,
        }).catch(() => null);
      }
      if (existingJob._count.requirements === 0 && reqList.length > 0) {
        await prisma.requirement.createMany({
          data: reqList.map((r: any) => ({
            job_id: existingJob.id,
            requirement: r.requirement,
            category: r.category,
            weight: r.weight,
            is_mandatory: r.is_mandatory,
            evidence_required: r.evidence_required,
            source_evidence: r.source_evidence,
            needs_verification: r.needs_verification,
          })),
        }).catch(() => null);
      }
    } catch { }
    return existingJob.id;
  };

  const existingJobId = jd.jobId || (isUuid(jd.id) ? jd.id : undefined);
  if (existingJobId && isUuid(existingJobId)) {
    const found = await prisma.job.findUnique({
      where: { id: existingJobId },
      select: { id: true, jd_text: true, normalized_jd: true, _count: { select: { requirements: true } } },
    }).catch(() => null);
    if (found) return backfillExistingJobIfNeeded(found);
  }

  // Try finding an existing Job by client + position
  const matchedByTitle = await prisma.job.findFirst({
    where: {
      client: { equals: portal.clientName.trim(), mode: 'insensitive' },
      position: { equals: jd.title.trim(), mode: 'insensitive' },
      ...(portal.organizationId
        ? {
          organizationId: INTERNAL_ORG_IDS.includes(portal.organizationId)
            ? { in: INTERNAL_ORG_IDS }
            : portal.organizationId,
        }
        : {}),
    },
    select: { id: true, jd_text: true, normalized_jd: true, _count: { select: { requirements: true } } },
  }).catch(() => null);
  if (matchedByTitle) return backfillExistingJobIfNeeded(matchedByTitle);

  let creatorUserId: string | undefined =
    user?.userId && isUuid(user.userId)
      ? user.userId
      : portal.createdBy && isUuid(portal.createdBy)
        ? portal.createdBy
        : undefined;

  if (!creatorUserId) {
    const targetOrg = portal.organizationId || user?.organizationId || 'org-tasknera';
    const fallbackUser = await prisma.user.findFirst({
      where: {
        organizationId: INTERNAL_ORG_IDS.includes(targetOrg)
          ? { in: INTERNAL_ORG_IDS }
          : targetOrg,
      },
      orderBy: { id: 'asc' },
      select: { id: true },
    }).catch(() => null);
    creatorUserId = fallbackUser?.id;
  }

  if (!creatorUserId || !isUuid(creatorUserId)) return undefined;

  try {
    const resolvedOrgId = portal.organizationId || user?.organizationId || 'org-tasknera';
    const [resolvedClient, generatedJobCode] = await Promise.all([
      resolveOrUpsertClient({
        organizationId: resolvedOrgId,
        clientName: portal.clientName.trim(),
      }).catch(() => null),
      generateNextJobCode(resolvedOrgId).catch(() => undefined),
    ]);

    const createdJob = await prisma.job.create({
      data: {
        jobCode: generatedJobCode,
        clientId: resolvedClient?.id,
        client: resolvedClient?.name || portal.clientName.trim(),
        position: jd.title.trim(),
        location: jd.location ? String(jd.location).trim() : 'Remote / Hybrid',
        work_mode: jd.workMode || jd.mode || 'Hybrid',
        salary: jd.salary || 'Competitive Market Rate',
        jd_text: descText,
        original_jd: hasMeaningfulDesc ? descText : undefined,
        normalized_jd: {
          enabledRounds: pipelineConfig.enabledRounds,
          pipelineStages: pipelineConfig.pipelineStages,
        },
        jd_file_url: jd.fileName || undefined,
        status: 'active',
        created_by: creatorUserId,
        ownerId: creatorUserId,
        organizationId: resolvedOrgId,
        requirements: reqList.length > 0 ? { create: reqList } : undefined,
      },
    });
    await syncJobRecruiters({
      organizationId: resolvedOrgId,
      jobId: createdJob.id,
      recruiters: [{ userId: creatorUserId, assignmentRole: 'LEAD_RECRUITER' }],
      assignedById: creatorUserId,
      replaceExisting: false,
    }).catch(() => null);
    if (user?.userId) {
      await recordJobActivity({
        organizationId: resolvedOrgId,
        jobId: createdJob.id,
        actorId: user.userId,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'CREATE_JOB',
        summary: `Uploaded client JD ${generatedJobCode ? `${generatedJobCode} - ` : ''}${jd.title.trim()} (${portal.clientName.trim()})`,
        changes: { clientPortalId: portal.id, source: 'client_portal' },
      }).catch(() => null);
    }
    return createdJob.id;
  } catch (err) {
    console.warn('[ClientPortals] Failed to create PostgreSQL Job for JD:', err);
    return undefined;
  }
};

/**
 * Resolves the PostgreSQL Job ID for a ClientJdRecord and fetches live submission stats.
 */
const enrichPortalsWithLiveStats = async (portals: ClientPortalRecord[]): Promise<ClientPortalRecord[]> => {
  if (!portals || portals.length === 0) return [];

  try {
    const [allJobs, allEvaluations, submissionDetailLogs] = await Promise.all([
      prisma.job.findMany({
        select: {
          id: true,
          client: true,
          position: true,
          location: true,
          work_mode: true,
          salary: true,
          jd_text: true,
          normalized_jd: true,
          organizationId: true,
          created_at: true,
          candidates: { select: { id: true } },
          applications: { select: { candidate_id: true, stage: true } },
        },
      }),
      prisma.evaluation.findMany({
        select: {
          candidateId: true,
          jobId: true,
          candidateJobId: true,
          decision: true,
        },
      }),
      prisma.auditLog.findMany({
        where: { targetType: 'CANDIDATE_SUBMISSION_DETAILS' },
        select: { details: true },
      }),
    ]);

    const jobById = new Map<string, typeof allJobs[number]>();
    const jobByClientTitle = new Map<string, typeof allJobs[number]>();
    const jobsByClientName = new Map<string, Array<typeof allJobs[number]>>();
    const jobIds: string[] = [];

    for (const j of allJobs) {
      jobById.set(j.id, j);
      jobIds.push(j.id);
      const cName = j.client.toLowerCase().trim();
      const key = `${cName}:::${j.position.toLowerCase().trim()}`;
      if (!jobByClientTitle.has(key)) jobByClientTitle.set(key, j);
      const list = jobsByClientName.get(cName) || [];
      list.push(j);
      jobsByClientName.set(cName, list);

    }

    const evalsByJobKey = new Map<string, Array<{ candidateId: string; decision: string }>>();
    const pushEval = (key: string | null | undefined, ev: { candidateId: string; decision: string }) => {
      if (!key) return;
      const list = evalsByJobKey.get(key) || [];
      list.push(ev);
      evalsByJobKey.set(key, list);
    };
    for (const ev of allEvaluations) {
      pushEval(ev.jobId, { candidateId: ev.candidateId, decision: ev.decision });
      if (ev.candidateJobId && ev.candidateJobId !== ev.jobId) {
        pushEval(ev.candidateJobId, { candidateId: ev.candidateId, decision: ev.decision });
      }
    }

    // Track submitted candidates from Candidate Details form (scoped by organization)
    const sentCandsByJobKey = new Map<string, Set<string>>();
    const sentCandsByOrgClient = new Map<string, Set<string>>();
    for (const log of submissionDetailLogs) {
      const det: any = log.details;
      if (!det || typeof det !== 'object') continue;
      const cid = String(det.candidateId || det.id || '').trim();
      if (!cid) continue;
      const jid = String(det.jobId || '').trim();
      const cName = String(det.clientName || '').toLowerCase().trim();
      const detOrg = String(det.organizationId || 'org-tasknera').trim();
      if (jid) {
        const s = sentCandsByJobKey.get(jid) || new Set<string>();
        s.add(cid);
        sentCandsByJobKey.set(jid, s);
      }
      if (cName) {
        const orgKey = `${INTERNAL_ORG_IDS.includes(detOrg) ? 'org-tasknera' : detOrg}:::${cName}`;
        const s = sentCandsByOrgClient.get(orgKey) || new Set<string>();
        s.add(cid);
        sentCandsByOrgClient.set(orgKey, s);
      }
    }

    const activities = jobIds.length
      ? await prisma.candidateHiringActivity.findMany({
        where: { jobId: { in: jobIds } },
        orderBy: { createdAt: 'desc' },
        select: { jobId: true, candidateId: true, status: true },
      })
      : [];

    // Latest status per jobId::candidateId
    const latestStatusMap = new Map<string, ClientJdWorkflowStatus>();
    for (const act of activities) {
      const k = `${act.jobId}:::${act.candidateId}`;
      if (!latestStatusMap.has(k)) {
        latestStatusMap.set(k, normalizeWorkflowStatus(act.status));
      }
    }

    return portals.map((portal) => {
      const summaryStats = emptyStats();
      const normalizedClientName = portal.clientName.toLowerCase().trim();

      // Merge portal.jds + any DB Jobs matching portal.clientName
      const baseJds: ClientJdRecord[] = [...(portal.jds || [])];
      const dbJobsForClient = jobsByClientName.get(normalizedClientName) || [];
      for (const dbJob of dbJobsForClient) {
        if (!orgsMatch(dbJob.organizationId, portal.organizationId)) continue;
        const alreadyListed = baseJds.some(
          (jd) =>
            jd.jobId === dbJob.id ||
            jd.id === dbJob.id ||
            jd.title.toLowerCase().trim() === dbJob.position.toLowerCase().trim()
        );
        if (!alreadyListed) {
          const dbNormConfig = normalizeJdPipelineConfig(
            dbJob.normalized_jd && typeof dbJob.normalized_jd === 'object' ? (dbJob.normalized_jd as any) : undefined
          );
          baseJds.push({
            id: dbJob.id,
            jobId: dbJob.id,
            title: dbJob.position,
            description: dbJob.jd_text || '',
            location: dbJob.location || 'Remote / Hybrid',
            workMode: dbJob.work_mode || 'Hybrid',
            mode: dbJob.work_mode || 'Hybrid',
            salary: dbJob.salary || 'Competitive Market Rate',
            status: 'Open for CV Submissions',
            createdAt: dbJob.created_at
              ? dbJob.created_at.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
              : 'Recent',
            uploadedBy: 'ADMIN',
            enabledRounds: dbNormConfig.enabledRounds,
            pipelineStages: dbNormConfig.pipelineStages,
          });
        }
      }

      const portalOrg = String(portal.organizationId || 'org-tasknera').trim();
      const orgClientKey = `${INTERNAL_ORG_IDS.includes(portalOrg) ? 'org-tasknera' : portalOrg}:::${normalizedClientName}`;
      const clientSentSet = new Set<string>(sentCandsByOrgClient.get(orgClientKey) || []);
      const clientApplicantSet = new Set<string>();

      const enrichedJds = baseJds.map((jd) => {
        const matchedJob =
          (jd.jobId ? jobById.get(jd.jobId) : undefined) ||
          (isUuid(jd.id) ? jobById.get(jd.id) : undefined) ||
          jobByClientTitle.get(`${normalizedClientName}:::${jd.title.toLowerCase().trim()}`);

        const resolvedJobId = matchedJob?.id || jd.jobId || (isUuid(jd.id) ? jd.id : undefined);
        const stats = emptyStats();

        const candStageMap = new Map<string, string | null>();
        const sentSetForJd = new Set<string>();

        if (matchedJob) {
          for (const c of matchedJob.candidates) candStageMap.set(c.id, null);
          for (const a of matchedJob.applications) candStageMap.set(a.candidate_id, a.stage);
        }

        const directJdEvals = jd.id ? evalsByJobKey.get(jd.id) || [] : [];
        const evalCandidates =
          directJdEvals.length > 0
            ? directJdEvals
            : resolvedJobId
              ? evalsByJobKey.get(resolvedJobId) || []
              : [];
        for (const ev of evalCandidates) {
          candStageMap.set(ev.candidateId, ev.decision);
          const dec = String(ev.decision || '').toUpperCase().trim();
          if (dec === 'SUBMIT' || dec === 'ACCEPT') {
            sentSetForJd.add(ev.candidateId);
          }
        }

        const submittedDetailCids = [
          ...(resolvedJobId ? Array.from(sentCandsByJobKey.get(resolvedJobId) || []) : []),
          ...(jd.id && jd.id !== resolvedJobId ? Array.from(sentCandsByJobKey.get(jd.id) || []) : []),
        ];
        for (const cid of submittedDetailCids) {
          sentSetForJd.add(cid);
          if (!candStageMap.has(cid)) {
            candStageMap.set(cid, 'SENT_FOR_INTERVIEW');
          }
        }

        for (const [candId, appStage] of candStageMap.entries()) {
          clientApplicantSet.add(candId);
          const actStatus = matchedJob ? latestStatusMap.get(`${matchedJob.id}:::${candId}`) : undefined;
          const st = actStatus || normalizeWorkflowStatus(appStage);
          stats.total += 1;
          if (st === 'PENDING_REVIEW') stats.pendingReview += 1;
          else if (st === 'SENT_FOR_INTERVIEW') {
            stats.sentForInterview += 1;
            sentSetForJd.add(candId);
          } else if (st === 'NOT_SENT') stats.notSent += 1;
          else if (st === 'SELECTED') {
            stats.selected += 1;
            sentSetForJd.add(candId);
          } else if (st === 'REJECTED') stats.rejected += 1;
        }

        for (const cid of sentSetForJd) {
          clientSentSet.add(cid);
          clientApplicantSet.add(cid);
        }

        stats.submittedCount = sentSetForJd.size;

        summaryStats.pendingReview += stats.pendingReview;
        summaryStats.sentForInterview += stats.sentForInterview;
        summaryStats.notSent += stats.notSent;
        summaryStats.selected += stats.selected;
        summaryStats.rejected += stats.rejected;

        const resolvedPipeline =
          Array.isArray(jd.enabledRounds) || Array.isArray(jd.pipelineStages)
            ? normalizeJdPipelineConfig(jd)
            : matchedJob?.normalized_jd && typeof matchedJob.normalized_jd === 'object'
              ? normalizeJdPipelineConfig(matchedJob.normalized_jd as any)
              : normalizeJdPipelineConfig();

        return {
          ...jd,
          jobId: resolvedJobId,
          enabledRounds: resolvedPipeline.enabledRounds,
          pipelineStages: resolvedPipeline.pipelineStages,
          submissionStats: stats,
        };
      });

      summaryStats.total = Math.max(clientApplicantSet.size, clientSentSet.size);
      summaryStats.submittedCount = clientSentSet.size;

      return {
        ...portal,
        jds: enrichedJds,
        summaryStats,
      };
    });
  } catch (err) {
    console.warn('[ClientPortals] Failed to enrich stats:', err);
    return portals;
  }
};

// GET /api/client-portals
export const getClientPortals = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    loadPortals();
    await restorePortalsFromDb();
    const user = req.user;

    let visiblePortals = portalCache;
    if (user && user.role !== 'SUPER_ADMIN') {
      const orgId = user.organizationId || 'org-tasknera';
      const internalSet = new Set(['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c']);
      visiblePortals = portalCache.filter((p) => {
        if (!p) return false;
        const pOrg = p.organizationId || 'org-tasknera';
        if (pOrg === orgId) return true;
        return internalSet.has(pOrg) && internalSet.has(orgId);
      });
    }

    const enriched = await enrichPortalsWithLiveStats(visiblePortals);
    res.status(200).json({ success: true, clientPortals: enriched });
  } catch (err: any) {
    console.error('[Get Client Portals Error]', err);
    res.status(500).json({ error: 'Failed to fetch client portals' });
  }
};

// POST /api/client-portals (Admin only)
export const saveClientPortal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user;
    if (!isAdminUser(user)) {
      res.status(403).json({ error: 'Only administrators can create client accounts.' });
      return;
    }

    const portalData: ClientPortalRecord = req.body;
    if (!portalData || !portalData.clientName) {
      res.status(400).json({ error: 'Client name is required' });
      return;
    }

    loadPortals();
    await restorePortalsFromDb();

    const isSuper = isSuperAdminUser(user);
    const callerOrg = user?.organizationId || 'org-tasknera';
    const targetOrg = isSuper && portalData.organizationId ? String(portalData.organizationId).trim() : callerOrg;

    const newRecord: ClientPortalRecord = {
      id: portalData.id || `share-${Date.now()}`,
      clientName: String(portalData.clientName).trim(),
      targetRole: portalData.targetRole,
      contactName: portalData.contactName,
      clientEmail: portalData.clientEmail,
      clientPhone: portalData.clientPhone,
      welcomeNote: portalData.welcomeNote,
      token: portalData.token,
      shareUrl: portalData.shareUrl,
      expiresAt: portalData.expiresAt || 'Never',
      createdAt: portalData.createdAt || 'Active',
      views: typeof portalData.views === 'number' ? portalData.views : 0,
      assignedMember: portalData.assignedMember,
      assignedMemberRole: portalData.assignedMemberRole,
      assignedAt: portalData.assignedAt,
      jds: Array.isArray(portalData.jds) ? portalData.jds : [],
      organizationId: targetOrg,
      createdBy: user?.userId,
    };

    const existingIdx = portalCache.findIndex((p) => {
      const sameOrg = isSameOrg(p.organizationId, targetOrg);
      return sameOrg && (p.id === newRecord.id || p.clientName.toLowerCase().trim() === newRecord.clientName.toLowerCase().trim());
    });

    if (existingIdx !== -1) {
      portalCache[existingIdx] = {
        ...portalCache[existingIdx],
        ...newRecord,
        jds: newRecord.jds && newRecord.jds.length > 0 ? newRecord.jds : portalCache[existingIdx].jds || [],
      };
    } else {
      newRecord.jds = newRecord.jds || [];
      portalCache.unshift(newRecord);
    }

    const savedRecord = existingIdx !== -1 ? portalCache[existingIdx] : newRecord;
    savePortals(portalCache);
    await persistPortalToDb(savedRecord);

    const normClientName = savedRecord.clientName.toLowerCase().replace(/\s+/g, ' ').trim();
    const existingClientRow = await prisma.client
      .findFirst({
        where: {
          organizationId: targetOrg,
          OR: [{ portalId: savedRecord.id }, { normalizedName: normClientName }],
        },
      })
      .catch(() => null);
    if (!existingClientRow) {
      await prisma.client
        .create({
          data: {
            organizationId: targetOrg,
            name: savedRecord.clientName,
            normalizedName: normClientName,
            contactName: savedRecord.contactName || null,
            email: savedRecord.clientEmail || null,
            phone: savedRecord.clientPhone || null,
            portalId: savedRecord.id,
            status: 'active',
          },
        })
        .catch(() => null);
    } else if (!existingClientRow.portalId) {
      await prisma.client
        .update({
          where: { id: existingClientRow.id },
          data: { portalId: savedRecord.id },
        })
        .catch(() => null);
    }

    res.status(201).json({ success: true, clientPortal: savedRecord });
  } catch (err: any) {
    console.error('[Save Client Portal Error]', err);
    res.status(500).json({ error: 'Failed to save client portal' });
  }
};

// POST /api/client-portals/assign (Admin only)
export const assignClientPortal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdminUser(req.user)) {
      res.status(403).json({ error: 'Only administrators can assign client accounts.' });
      return;
    }

    const { clientName, assignedMember, assignedMemberRole, assignedAt } = req.body;
    if (!clientName || !assignedMember) {
      res.status(400).json({ error: 'clientName and assignedMember are required' });
      return;
    }

    loadPortals();
    await restorePortalsFromDb();

    const isSuper = isSuperAdminUser(req.user);
    const callerOrg = req.user?.organizationId || 'org-tasknera';

    let updated = false;
    portalCache = portalCache.map((p) => {
      if ((isSuper || isSameOrg(p.organizationId, callerOrg)) && p.clientName.toLowerCase().trim() === clientName.toLowerCase().trim()) {
        updated = true;
        return {
          ...p,
          assignedMember,
          assignedMemberRole: assignedMemberRole || p.assignedMemberRole || 'Technical Recruiter',
          assignedAt: assignedAt || new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
        };
      }
      return p;
    });

    if (!updated) {
      const newRecord: ClientPortalRecord = {
        id: `share-${Date.now()}`,
        clientName,
        token: `client_${clientName.toLowerCase().replace(/\s+/g, '_')}_${Date.now()}`,
        shareUrl: `/share/client_${clientName.toLowerCase().replace(/\s+/g, '_')}_${Date.now()}?client=${encodeURIComponent(clientName)}`,
        expiresAt: 'Never',
        createdAt: 'Active',
        views: 0,
        assignedMember,
        assignedMemberRole: assignedMemberRole || 'Technical Recruiter',
        assignedAt: assignedAt || new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
        organizationId: callerOrg,
        jds: [],
      };
      portalCache.unshift(newRecord);
    }

    savePortals(portalCache);

    const targetPortal = portalCache.find(
      (p) => (isSuper || isSameOrg(p.organizationId, callerOrg)) && p.clientName.toLowerCase().trim() === clientName.toLowerCase().trim()
    );
    if (targetPortal) {
      await persistPortalToDb(targetPortal);
    }

    res.status(200).json({ success: true, message: `Assigned ${clientName} to ${assignedMember}` });
  } catch (err: any) {
    console.error('[Assign Client Portal Error]', err);
    res.status(500).json({ error: 'Failed to assign client portal' });
  }
};

// DELETE /api/client-portals/:id (Admin only)
export const deleteClientPortal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!isAdminUser(user)) {
      res.status(403).json({ error: 'Only administrators can delete client accounts.' });
      return;
    }

    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : String(req.params.id || '');
    loadPortals();
    await restorePortalsFromDb();

    const target = findAuthorizedPortal(rawId, user);
    if (!target) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    // Delete linked PostgreSQL/MongoDB jobs belonging to this client
    const linkedJobIds = new Set<string>(
      (target.jds || [])
        .flatMap((j) => [j.jobId, j.id])
        .filter((id): id is string => Boolean(id && String(id).trim()))
    );

    if (target.clientName) {
      const clientJobs = await prisma.job
        .findMany({
          where: {
            client: { equals: target.clientName.trim(), mode: 'insensitive' },
          },
          select: { id: true, organizationId: true },
        })
        .catch(() => []);
      for (const cj of clientJobs) {
        if (isSameOrg(cj.organizationId, target.organizationId)) {
          linkedJobIds.add(cj.id);
        }
      }
    }

    const idsToDelete = Array.from(linkedJobIds);
    if (idsToDelete.length > 0) {
      await cascadeDeleteJobsFromDb(idsToDelete);
      try {
        const { GLOBAL_JOB_STORE } = await import('./jobController');
        for (const id of idsToDelete) GLOBAL_JOB_STORE.delete(id);
      } catch { }
    }

    portalCache = portalCache.filter((p) => p.id !== rawId);
    savePortals(portalCache);
    await deletePortalFromDb(rawId);

    res.status(200).json({
      success: true,
      deletedJobIds: idsToDelete,
      message: 'Client account and associated JDs deleted successfully',
    });
  } catch (err: any) {
    console.error('[Delete Client Portal Error]', err);
    res.status(500).json({ error: 'Failed to delete client portal' });
  }
};

// PUT /api/client-portals/:id (Admin only)
export const updateClientPortal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!isAdminUser(user)) {
      res.status(403).json({ error: 'Only administrators can update client accounts.' });
      return;
    }

    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : String(req.params.id || '');
    const updates = req.body;

    loadPortals();
    await restorePortalsFromDb();

    const existing = findAuthorizedPortal(rawId, user);
    if (!existing) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }
    const idx = portalCache.findIndex((p) => p.id === existing.id);

    const allowedUpdateFields: Partial<ClientPortalRecord> = {
      ...(updates?.clientName !== undefined ? { clientName: String(updates.clientName).trim() } : {}),
      ...(updates?.targetRole !== undefined ? { targetRole: updates.targetRole } : {}),
      ...(updates?.contactName !== undefined ? { contactName: updates.contactName } : {}),
      ...(updates?.clientEmail !== undefined ? { clientEmail: updates.clientEmail } : {}),
      ...(updates?.clientPhone !== undefined ? { clientPhone: updates.clientPhone } : {}),
      ...(updates?.welcomeNote !== undefined ? { welcomeNote: updates.welcomeNote } : {}),
      ...(updates?.assignedMember !== undefined ? { assignedMember: updates.assignedMember } : {}),
      ...(updates?.assignedMemberRole !== undefined ? { assignedMemberRole: updates.assignedMemberRole } : {}),
      ...(updates?.assignedAt !== undefined ? { assignedAt: updates.assignedAt } : {}),
      ...(updates?.expiresAt !== undefined ? { expiresAt: updates.expiresAt } : {}),
    };

    portalCache[idx] = {
      ...portalCache[idx],
      ...allowedUpdateFields,
      id: existing.id,
      jds: updates?.jds !== undefined ? updates.jds : portalCache[idx].jds || [],
    };

    savePortals(portalCache);
    await persistPortalToDb(portalCache[idx]);

    // Sync updates to unified Client profile if linked
    const updatedPortal = portalCache[idx];
    const normUpdatedName = updatedPortal.clientName.toLowerCase().replace(/\s+/g, ' ').trim();
    await prisma.client
      .updateMany({
        where: {
          OR: [
            { portalId: existing.id },
            { organizationId: existing.organizationId || 'org-tasknera', normalizedName: existing.clientName.toLowerCase().replace(/\s+/g, ' ').trim() },
          ],
        },
        data: {
          name: updatedPortal.clientName,
          normalizedName: normUpdatedName,
          ...(updatedPortal.contactName !== undefined ? { contactName: updatedPortal.contactName || null } : {}),
          ...(updatedPortal.clientEmail !== undefined ? { email: updatedPortal.clientEmail || null } : {}),
          ...(updatedPortal.clientPhone !== undefined ? { phone: updatedPortal.clientPhone || null } : {}),
          portalId: existing.id,
        },
      })
      .catch(() => null);

    res.status(200).json({ success: true, clientPortal: portalCache[idx] });
  } catch (err: any) {
    console.error('[Update Client Portal Error]', err);
    res.status(500).json({ error: 'Failed to update client portal' });
  }
};

// GET /api/client-portals/share/:token (Public - no auth required)
export const getPublicClientPortal = async (req: any, res: Response): Promise<void> => {
  try {
    const rawToken = String(req.params.token || '').trim();
    if (!rawToken || rawToken.length < 6) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }
    loadPortals();
    await restorePortalsFromDb();

    const portal = portalCache.find((p) => Boolean(p.token) && p.token === rawToken);

    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    portal.views = (portal.views || 0) + 1;
    savePortals(portalCache);

    res.status(200).json({ success: true, clientPortal: { ...portal, candidates: portal.candidates || [] } });
  } catch (err: any) {
    console.error('[Get Public Client Portal Error]', err);
    res.status(500).json({ error: 'Failed to fetch client portal' });
  }
};

// POST /api/client-portals/share/:token/jds (Public)
export const addJdToClientPortalPublic = async (req: any, res: Response): Promise<void> => {
  try {
    const rawToken = String(req.params.token || '').trim();
    if (!rawToken || rawToken.length < 6) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }
    const { jd, jds } = req.body;
    loadPortals();
    await restorePortalsFromDb();

    const portal = portalCache.find((p) => Boolean(p.token) && p.token === rawToken);

    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    if (!portal.jds) portal.jds = [];

    const incomingJds: ClientJdRecord[] = Array.isArray(jds) ? jds : jd ? [jd] : [];
    for (const newJd of incomingJds) {
      if (!newJd || !newJd.title) continue;
      const resolvedJobId = await ensureJobForClientJd(portal, newJd, undefined);
      const builtReqs = buildClientJdRequirements(newJd);
      const mandatoryCount =
        builtReqs.length > 0
          ? builtReqs.filter((r: any) => r.is_mandatory).length
          : (newJd.mandatoryRequirementsCount ?? 0);
      const pipelineConfig = normalizeJdPipelineConfig(newJd);
      const normalizedRecord: ClientJdRecord = {
        id: resolvedJobId || newJd.id || `jd-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        jobId: resolvedJobId || newJd.jobId,
        title: newJd.title,
        description: newJd.description || '',
        location: newJd.location || 'Remote / Hybrid',
        workMode: newJd.workMode || newJd.mode || 'Hybrid',
        mode: newJd.workMode || newJd.mode || 'Hybrid',
        salary: newJd.salary || 'Competitive Market Rate',
        status: newJd.status || 'Open for CV Submissions',
        assignedRecruiter: newJd.assignedRecruiter || portal.assignedMember || 'All Recruiters',
        createdAt: newJd.createdAt || new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
        mandatoryRequirementsCount: mandatoryCount,
        totalRequirementsCount: builtReqs.length > 0 ? builtReqs.length : (newJd.totalRequirementsCount ?? 0),
        requirements: builtReqs,
        uploadedBy: 'CLIENT',
        fileName: newJd.fileName,
        enabledRounds: pipelineConfig.enabledRounds,
        pipelineStages: pipelineConfig.pipelineStages,
      };
      const existingIdx = portal.jds.findIndex(
        (j) =>
          (normalizedRecord.jobId && j.jobId === normalizedRecord.jobId) ||
          j.id === normalizedRecord.id ||
          j.title.toLowerCase().trim() === normalizedRecord.title.toLowerCase().trim()
      );
      if (existingIdx !== -1) {
        portal.jds[existingIdx] = { ...portal.jds[existingIdx], ...normalizedRecord };
      } else {
        portal.jds.unshift(normalizedRecord);
      }
    }

    savePortals(portalCache);
    await persistPortalToDb(portal);

    res.status(200).json({ success: true, jds: portal.jds, clientPortal: portal });
  } catch (err: any) {
    console.error('[Add Client Portal JD Public Error]', err);
    res.status(500).json({ error: 'Failed to upload JD' });
  }
};

// POST /api/client-portals/:id/jds (Authenticated org members & admins with JD upload permission)
export const addJdToClientPortalAuth = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    if (!isSuperAdminUser(req.user) && req.user.allowJdUpload === false) {
      res.status(403).json({
        error: 'JD Upload Permission is disabled for your account. Contact an administrator to enable JD uploads.',
        code: 'JD_UPLOAD_PERMISSION_DENIED',
      });
      return;
    }

    const rawId = String(req.params.id || '').trim();
    const { jd, jds } = req.body;
    loadPortals();
    await restorePortalsFromDb();

    const portal = findAuthorizedPortal(rawId, req.user);
    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    if (!portal.jds) portal.jds = [];

    const incomingJds: any[] = Array.isArray(jds) ? jds : jd ? [jd] : [];
    for (const newJd of incomingJds) {
      if (!newJd || !newJd.title) continue;

      const resolvedJobId = await ensureJobForClientJd(portal, newJd, req.user);
      const builtReqs = buildClientJdRequirements(newJd);
      const mandatoryCount =
        builtReqs.length > 0
          ? builtReqs.filter((r: any) => r.is_mandatory).length
          : (newJd.mandatoryRequirementsCount ?? 0);
      const pipelineConfig = normalizeJdPipelineConfig(newJd);
      const recordId =
        resolvedJobId || newJd.id || `jd-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`;
      const normalizedRecord: ClientJdRecord = {
        id: recordId,
        jobId: resolvedJobId || newJd.jobId,
        title: newJd.title,
        description: newJd.description || '',
        location: newJd.location || 'Remote / Hybrid',
        workMode: newJd.workMode || newJd.mode || 'Hybrid',
        mode: newJd.workMode || newJd.mode || 'Hybrid',
        salary: newJd.salary || 'Competitive Market Rate',
        status: newJd.status || 'Open for CV Submissions',
        assignedRecruiter: newJd.assignedRecruiter || portal.assignedMember || 'All Recruiters',
        createdAt: newJd.createdAt || new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
        mandatoryRequirementsCount: mandatoryCount,
        totalRequirementsCount: builtReqs.length > 0 ? builtReqs.length : (newJd.totalRequirementsCount ?? 0),
        requirements: builtReqs,
        uploadedBy: isAdminUser(req.user) ? 'ADMIN' : 'RECRUITER',
        uploadedByName: newJd.uploadedByName || req.user?.email || (isAdminUser(req.user) ? 'Admin' : 'Recruiter'),
        fileName: newJd.fileName,
        enabledRounds: pipelineConfig.enabledRounds,
        pipelineStages: pipelineConfig.pipelineStages,
      };

      // Archive uploaded binary JD file atomically alongside JD creation when included
      const rawDocBase64 = typeof newJd.documentBase64 === 'string' ? newJd.documentBase64.trim() : '';
      if (rawDocBase64.length > 0) {
        try {
          const docBuffer = Buffer.from(rawDocBase64, 'base64');
          if (docBuffer.length > 0) {
            const targetIds = [recordId, resolvedJobId, newJd.id, newJd.jobId].filter(
              (v): v is string => Boolean(v && String(v).trim())
            );
            await persistJobDocumentBinary({
              targetIds,
              primaryId: resolvedJobId || recordId,
              organizationId: portal.organizationId || req.user?.organizationId,
              userId: req.user?.userId,
              fileName: newJd.fileName || `${newJd.title}.pdf`,
              mimeType: newJd.documentMimeType,
              buffer: docBuffer,
            });
          }
        } catch (docArchiveErr) {
          console.warn('[ClientPortals] Failed to archive inline JD document:', docArchiveErr);
        }
      }

      const existingIdx = portal.jds.findIndex(
        (j) =>
          (normalizedRecord.jobId && j.jobId === normalizedRecord.jobId) ||
          j.id === normalizedRecord.id ||
          j.title.toLowerCase().trim() === normalizedRecord.title.toLowerCase().trim()
      );
      if (existingIdx !== -1) {
        portal.jds[existingIdx] = { ...portal.jds[existingIdx], ...normalizedRecord };
      } else {
        portal.jds.unshift(normalizedRecord);
      }
    }

    savePortals(portalCache);
    await persistPortalToDb(portal);

    const [enriched] = await enrichPortalsWithLiveStats([portal]);
    res.status(200).json({ success: true, jds: enriched.jds || portal.jds, clientPortal: enriched || portal });
  } catch (err: any) {
    console.error('[Add Client Portal JD Auth Error]', err);
    res.status(500).json({ error: 'Failed to upload JD' });
  }
};

// DELETE /api/client-portals/:id/jds/:jdId (Admin only)
export const deleteJdFromClientPortal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdminUser(req.user)) {
      res.status(403).json({ error: 'Only administrators can delete Job Descriptions.' });
      return;
    }

    const rawId = String(req.params.id || '').trim();
    const rawJdId = String(req.params.jdId || '').trim();

    loadPortals();
    await restorePortalsFromDb();

    const portal = findAuthorizedPortal(rawId, req.user);
    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    const targetJd = (portal.jds || []).find((j) => j.id === rawJdId || j.jobId === rawJdId);
    if (!targetJd) {
      res.status(404).json({ error: 'Job Description not found' });
      return;
    }

    const candidateJobIds = new Set<string>(
      [targetJd.jobId, targetJd.id, rawJdId].filter((v): v is string => Boolean(v && String(v).trim()))
    );

    // Also locate any DB Job matching client + position in case jobId wasn't stored on the portal record
    if (portal.clientName && targetJd.title) {
      const matchedJobs = await prisma.job
        .findMany({
          where: {
            client: { equals: portal.clientName.trim(), mode: 'insensitive' },
            position: { equals: targetJd.title.trim(), mode: 'insensitive' },
          },
          select: { id: true, organizationId: true },
        })
        .catch(() => []);
      for (const mj of matchedJobs) {
        if (isSameOrg(mj.organizationId, portal.organizationId)) {
          candidateJobIds.add(mj.id);
        }
      }
    }

    const idsToDelete = Array.from(candidateJobIds);
    await cascadeDeleteJobsFromDb(idsToDelete);
    try {
      const { GLOBAL_JOB_STORE } = await import('./jobController');
      for (const id of idsToDelete) {
        GLOBAL_JOB_STORE.delete(id);
      }
    } catch { }

    portal.jds = (portal.jds || []).filter(
      (j) => j.id !== targetJd.id && j.jobId !== rawJdId && (!targetJd.jobId || j.jobId !== targetJd.jobId)
    );
    savePortals(portalCache);
    await persistPortalToDb(portal);

    const [enriched] = await enrichPortalsWithLiveStats([portal]);
    res.status(200).json({
      success: true,
      deletedJobIds: idsToDelete,
      jds: enriched.jds || [],
      clientPortal: enriched || portal,
    });
  } catch (err: any) {
    console.error('[Delete Client JD Error]', err);
    res.status(500).json({ error: 'Failed to delete JD' });
  }
};

export const updateJdPipelineStages = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawId = String(req.params.id || '').trim();
    const rawJdId = String(req.params.jdId || '').trim();

    loadPortals();
    await restorePortalsFromDb();

    const portal = findAuthorizedPortal(rawId, req.user);
    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    if (!portal.jds) portal.jds = [];
    const targetIdx = portal.jds.findIndex((j) => j.id === rawJdId || j.jobId === rawJdId);
    const pipelineConfig = normalizeJdPipelineConfig(req.body);

    let dbJobId: string | undefined = isUuid(rawJdId) ? rawJdId : undefined;
    if (targetIdx !== -1) {
      portal.jds[targetIdx] = {
        ...portal.jds[targetIdx],
        enabledRounds: pipelineConfig.enabledRounds,
        pipelineStages: pipelineConfig.pipelineStages,
      };
      if (portal.jds[targetIdx].jobId && isUuid(portal.jds[targetIdx].jobId)) {
        dbJobId = portal.jds[targetIdx].jobId;
      }
      savePortals(portalCache);
      await persistPortalToDb(portal);
    }

    if (dbJobId) {
      const existingDbJob = await prisma.job
        .findUnique({ where: { id: dbJobId }, select: { id: true, normalized_jd: true } })
        .catch(() => null);
      if (existingDbJob) {
        const prevNorm =
          existingDbJob.normalized_jd &&
          typeof existingDbJob.normalized_jd === 'object' &&
          !Array.isArray(existingDbJob.normalized_jd)
            ? (existingDbJob.normalized_jd as Record<string, any>)
            : {};
        await prisma.job
          .update({
            where: { id: existingDbJob.id },
            data: {
              normalized_jd: {
                ...prevNorm,
                enabledRounds: pipelineConfig.enabledRounds,
                pipelineStages: pipelineConfig.pipelineStages,
              },
            },
          })
          .catch(() => null);
      }
    }

    const [enriched] = await enrichPortalsWithLiveStats([portal]);
    res.status(200).json({
      success: true,
      enabledRounds: pipelineConfig.enabledRounds,
      pipelineStages: pipelineConfig.pipelineStages,
      clientPortal: enriched || portal,
    });
  } catch (err: any) {
    console.error('[Update JD Pipeline Stages Error]', err);
    res.status(500).json({ error: 'Failed to update JD pipeline rounds' });
  }
};

export const removeJobFromClientPortals = async (jobId: string): Promise<void> => {
  if (!jobId) return;
  try {
    loadPortals();
    await restorePortalsFromDb();
    let changed = false;
    for (const portal of portalCache) {
      const before = (portal.jds || []).length;
      portal.jds = (portal.jds || []).filter((j) => j.jobId !== jobId && j.id !== jobId);
      if (portal.jds.length !== before) {
        changed = true;
        await persistPortalToDb(portal);
      }
    }
    if (changed) {
      savePortals(portalCache);
    }
  } catch (err) {
    console.warn('[ClientPortal] removeJobFromClientPortals error:', err);
  }
};

// GET /api/client-portals/:id/jds
export const getClientPortalJds = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawId = String(req.params.id || '').trim();
    loadPortals();
    await restorePortalsFromDb();

    const portal = findAuthorizedPortal(rawId, req.user);
    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    const [enriched] = await enrichPortalsWithLiveStats([portal]);
    res.status(200).json({ success: true, jds: enriched.jds || [] });
  } catch (err: any) {
    console.error('[Get Client Portal JDs Error]', err);
    res.status(500).json({ error: 'Failed to get JDs' });
  }
};

// GET /api/client-portals/:id/jds/:jdId/candidates (Accessible to Admins & all Recruiters)
export const getClientJdCandidates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawId = String(req.params.id || '').trim();
    const rawJdId = String(req.params.jdId || '').trim();

    loadPortals();
    await restorePortalsFromDb();

    const portal = findAuthorizedPortal(rawId, req.user);
    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    const targetJd = (portal.jds || []).find((j) => j.id === rawJdId || j.jobId === rawJdId);
    let resolvedJobId = targetJd?.jobId || (isUuid(rawJdId) ? rawJdId : undefined);

    if (!resolvedJobId && targetJd) {
      const matchedJob = await prisma.job.findFirst({
        where: {
          client: { equals: portal.clientName.trim(), mode: 'insensitive' },
          position: { equals: targetJd.title.trim(), mode: 'insensitive' },
          ...(portal.organizationId ? { organizationId: portal.organizationId } : {}),
        },
        select: { id: true },
      }).catch(() => null);
      if (matchedJob) resolvedJobId = matchedJob.id;
    }

    const evalRows = await prisma.evaluation.findMany({
      where: {
        OR: [
          ...(resolvedJobId && isUuid(resolvedJobId) ? [{ jobId: resolvedJobId }] : []),
          { candidateJobId: rawJdId },
          ...(targetJd?.jobId ? [{ candidateJobId: targetJd.jobId }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      include: {
        candidate: {
          include: {
            user: { select: { id: true, name: true, email: true, role: true } },
            skills: { select: { skill: true } },
            evaluations: {
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
            applications: {
              ...(resolvedJobId && isUuid(resolvedJobId) ? { where: { job_id: resolvedJobId } } : {}),
              orderBy: { updated_at: 'desc' },
              take: 1,
            },
          },
        },
      },
    }).catch(() => []);

    const [directCandidates, applications, activities] = (resolvedJobId && isUuid(resolvedJobId))
      ? await Promise.all([
        prisma.candidate.findMany({
          where: { job_id: resolvedJobId },
          include: {
            user: { select: { id: true, name: true, email: true, role: true } },
            skills: { select: { skill: true } },
            evaluations: {
              where: { jobId: resolvedJobId },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
            applications: {
              where: { job_id: resolvedJobId },
              take: 1,
            },
          },
        }),
        prisma.candidateApplication.findMany({
          where: { job_id: resolvedJobId },
          include: {
            candidate: {
              include: {
                user: { select: { id: true, name: true, email: true, role: true } },
                skills: { select: { skill: true } },
                evaluations: {
                  where: { jobId: resolvedJobId },
                  orderBy: { createdAt: 'desc' },
                  take: 1,
                },
              },
            },
          },
        }),
        prisma.candidateHiringActivity.findMany({
          where: { jobId: resolvedJobId },
          orderBy: { createdAt: 'desc' },
        }),
      ])
      : [[], [], []];

    const candMap = new Map<string, any>();
    const dedupKeyToId = new Map<string, string>();
    const normFileKey = (f?: string | null) => {
      const s = String(f || '').trim().toLowerCase().replace(/â€“|â€”/g, '-').replace(/[^a-z0-9.]+/g, ' ').trim();
      return s && s !== 'cv.pdf' ? s : '';
    };
    const getCandKeys = (cand: any) => {
      const keys: string[] = [];
      if (cand?.id) keys.push(`id:${cand.id}`);
      if (cand?.file_hash && String(cand.file_hash).trim()) keys.push(`hash:${String(cand.file_hash).trim().toLowerCase()}`);
      if (cand?.email && String(cand.email).includes('@')) keys.push(`email:${String(cand.email).trim().toLowerCase()}`);
      const digits = String(cand?.phone || '').replace(/[^0-9]/g, '');
      if (digits.length >= 7) keys.push(`phone:${digits.slice(-10)}`);
      if ((!cand?.id || !/^[0-9a-f-]{36}$/i.test(cand.id)) && !cand?.file_hash && !cand?.email) {
        const fn = normFileKey(cand?.resume_file_url || cand?.fileName);
        if (fn) keys.push(`file:${fn}`);
      }
      return keys;
    };
    const upsertCandEntry = (
      cand: any,
      appStage: string | null,
      appScore: number | null,
      appCurrentStage?: string | null
    ) => {
      if (!cand || !cand.id) return;
      const keys = getCandKeys(cand);
      let existingId: string | undefined;
      for (const k of keys) {
        const hit = dedupKeyToId.get(k);
        if (hit) {
          existingId = hit;
          break;
        }
      }
      if (existingId && candMap.has(existingId)) {
        const prev = candMap.get(existingId);
        const merged = {
          ...prev,
          ...cand,
          appStage: prev.appStage || appStage,
          appCurrentStage: prev.appCurrentStage || appCurrentStage || null,
          appScore: prev.appScore ?? appScore,
        };
        candMap.set(existingId, merged);
        for (const k of keys) dedupKeyToId.set(k, existingId);
      } else {
        candMap.set(cand.id, {
          ...cand,
          appStage,
          appCurrentStage: appCurrentStage || null,
          appScore,
        });
        for (const k of keys) dedupKeyToId.set(k, cand.id);
      }
    };

    for (const ev of evalRows) {
      if (ev.candidate) {
        upsertCandEntry(
          ev.candidate,
          ev.candidate.applications?.[0]?.stage || null,
          ev.atsScore ?? ev.score ?? null,
          ev.candidate.applications?.[0]?.currentStage || null
        );
      }
    }
    for (const app of applications) {
      if (app.candidate) {
        upsertCandEntry(app.candidate, app.stage, app.match_score ?? null, app.currentStage || null);
      }
    }
    for (const cand of directCandidates) {
      upsertCandEntry(
        cand,
        cand.applications?.[0]?.stage || null,
        cand.applications?.[0]?.match_score ?? null,
        cand.applications?.[0]?.currentStage || null
      );
    }

    const candIdsList = Array.from(candMap.keys());
    const effectiveActivities =
      activities.length > 0 || !candIdsList.length
        ? activities
        : await prisma.candidateHiringActivity
          .findMany({
            where: {
              candidateId: { in: candIdsList },
              ...(resolvedJobId && isUuid(resolvedJobId) ? { jobId: resolvedJobId } : {}),
            },
            orderBy: { createdAt: 'desc' },
          })
          .catch(() => []);

    const historyByCand = new Map<string, typeof effectiveActivities>();
    for (const act of effectiveActivities) {
      const list = historyByCand.get(act.candidateId) || [];
      list.push(act);
      historyByCand.set(act.candidateId, list);
    }

    const stats = emptyStats();
    const formatted = Array.from(candMap.values()).map((c) => {
      const history = historyByCand.get(c.id) || [];
      const latestAct = history[0] || null;
      const workflowStatus = latestAct
        ? normalizeWorkflowStatus(latestAct.status)
        : normalizeWorkflowStatus(c.appStage);

      stats.total += 1;
      if (workflowStatus === 'PENDING_REVIEW') stats.pendingReview += 1;
      else if (workflowStatus === 'SENT_FOR_INTERVIEW') stats.sentForInterview += 1;
      else if (workflowStatus === 'NOT_SENT') stats.notSent += 1;
      else if (workflowStatus === 'SELECTED') stats.selected += 1;
      else if (workflowStatus === 'REJECTED') stats.rejected += 1;

      const latestEval = c.evaluations?.[0] || null;
      const rawScore = latestEval?.atsScore ?? latestEval?.score ?? c.appScore ?? 0;

      return {
        id: c.id,
        jobId: resolvedJobId,
        name: resolveValidCandidateName(c.name, c.raw_text, c.resume_file_url),
        email: c.email || '',
        phone: c.phone || '',
        location: c.location || '',
        totalExperience: c.total_experience || '0 yrs',
        currentTitle: c.current_title || '',
        currentCompany: c.current_company || '',
        summary: c.summary || '',
        fileName: c.resume_file_url || '',
        skills: Array.isArray(c.skills) ? c.skills.map((s: any) => s.skill) : [],
        atsScore: typeof rawScore === 'number' ? Math.round(rawScore) : 0,
        matchLevel: latestEval?.matchLevel || (rawScore >= 75 ? 'STRONG MATCH' : rawScore >= 50 ? 'GOOD MATCH' : 'PARTIAL MATCH'),
        evaluationId: latestEval?.id || null,
        uploadedBy: {
          id: c.user?.id || c.created_by || '',
          name: c.user?.name || c.user?.email || 'Recruiter',
          email: c.user?.email || '',
          role: c.user?.role || 'MEMBER',
        },
        uploadedAt: c.created_at ? c.created_at.toISOString() : new Date().toISOString(),
        stage: c.appStage || null,
        currentStage: c.appCurrentStage || c.appStage || null,
        workflowStatus,
        interviewRound: latestAct?.interviewRound || null,
        interviewDate: latestAct?.interviewDate ? latestAct.interviewDate.toISOString() : null,
        interviewerName: latestAct?.interviewerName || null,
        feedback: latestAct?.feedback || null,
        rejectionReason: latestAct?.rejectionReason || null,
        decisionUpdatedBy: latestAct?.updatedBy || null,
        decisionUpdatedAt: latestAct?.createdAt ? latestAct.createdAt.toISOString() : null,
        hiringHistory: history.map((h) => ({
          id: h.id,
          status: normalizeWorkflowStatus(h.status),
          previousStatus: h.previousStatus ? normalizeWorkflowStatus(h.previousStatus) : null,
          interviewRound: h.interviewRound,
          interviewDate: h.interviewDate ? h.interviewDate.toISOString() : null,
          interviewerName: h.interviewerName,
          feedback: h.feedback,
          rejectionReason: h.rejectionReason,
          updatedBy: h.updatedBy,
          updatedByRole: h.updatedByRole,
          createdAt: h.createdAt.toISOString(),
        })),
      };
    });

    // Sort newest first, with ATS score tiebreaker
    formatted.sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());

    res.status(200).json({
      success: true,
      jobId: resolvedJobId,
      candidates: formatted,
      stats,
    });
  } catch (err: any) {
    console.error('[Get Client JD Candidates Error]', err);
    res.status(500).json({ error: 'Failed to fetch submitted CVs for JD' });
  }
};

// DELETE /api/client-portals/:id/jds/:jdId/candidates/:candidateId
export const deleteClientJdCandidate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawId = String(req.params.id || '').trim();
    const rawJdId = String(req.params.jdId || '').trim();

    loadPortals();
    await restorePortalsFromDb();

    const portal = findAuthorizedPortal(rawId, req.user);
    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    const targetJd = (portal.jds || []).find((j) => j.id === rawJdId || j.jobId === rawJdId);
    req.params.jobId = targetJd?.jobId || rawJdId;
    await deleteCandidate(req, res);
  } catch (err: any) {
    console.error('[Delete Client JD Candidate Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to delete candidate' });
    }
  }
};

// POST /api/client-portals/:id/jds/:jdId/decision (Admin only - Interview & Selection/Rejection decision)
export const updateClientJdCandidateDecision = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isAdminUser(req.user)) {
      res.status(403).json({ error: 'Only administrators can decide interview and selection outcomes.' });
      return;
    }

    const rawId = String(req.params.id || '').trim();
    const rawJdId = String(req.params.jdId || '').trim();
    const {
      candidateId,
      status,
      interviewRound,
      interviewDate,
      interviewerName,
      feedback,
      rejectionReason,
    } = req.body;

    if (!candidateId || !isUuid(candidateId)) {
      res.status(400).json({ error: 'Valid candidateId UUID is required.' });
      return;
    }

    const allowedStatuses: ClientJdWorkflowStatus[] = [
      'PENDING_REVIEW',
      'SENT_FOR_INTERVIEW',
      'NOT_SENT',
      'SELECTED',
      'REJECTED',
    ];
    const nextStatus = String(status || '').toUpperCase().trim() as ClientJdWorkflowStatus;
    if (!allowedStatuses.includes(nextStatus)) {
      res.status(400).json({ error: `Invalid status. Allowed: ${allowedStatuses.join(', ')}` });
      return;
    }

    loadPortals();
    await restorePortalsFromDb();

    const portal = findAuthorizedPortal(rawId, req.user);
    if (!portal) {
      res.status(404).json({ error: 'Client portal not found' });
      return;
    }

    const targetJd = (portal.jds || []).find((j) => j.id === rawJdId || j.jobId === rawJdId);
    let resolvedJobId = targetJd?.jobId || (isUuid(rawJdId) ? rawJdId : undefined);
    if (!resolvedJobId && targetJd) {
      const matchedJob = await prisma.job.findFirst({
        where: {
          client: { equals: portal.clientName.trim(), mode: 'insensitive' },
          position: { equals: targetJd.title.trim(), mode: 'insensitive' },
          ...(portal.organizationId ? { organizationId: portal.organizationId } : {}),
        },
        select: { id: true },
      }).catch(() => null);
      if (matchedJob) resolvedJobId = matchedJob.id;
    }

    if (!resolvedJobId || !isUuid(resolvedJobId)) {
      res.status(404).json({ error: 'Backing job requisition UUID not found for this JD.' });
      return;
    }

    const prevActivity = await prisma.candidateHiringActivity.findFirst({
      where: { jobId: resolvedJobId, candidateId },
      orderBy: { createdAt: 'desc' },
    });
    const previousStatus = prevActivity ? normalizeWorkflowStatus(prevActivity.status) : 'PENDING_REVIEW';

    let adminName = req.user?.email || 'Administrator';
    if (req.user?.userId && isUuid(req.user.userId)) {
      const dbUser = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { name: true, email: true } }).catch(() => null);
      if (dbUser?.name || dbUser?.email) adminName = dbUser.name || dbUser.email;
    }

    const parsedInterviewDate = interviewDate ? new Date(interviewDate) : null;
    const validInterviewDate = parsedInterviewDate && !isNaN(parsedInterviewDate.getTime()) ? parsedInterviewDate : null;

    const activity = await prisma.candidateHiringActivity.create({
      data: {
        organizationId: portal.organizationId || req.user?.organizationId || 'org-tasknera',
        jobId: resolvedJobId,
        candidateId,
        status: nextStatus,
        previousStatus,
        interviewRound: interviewRound ? String(interviewRound).trim() : null,
        interviewDate: validInterviewDate,
        interviewerName: interviewerName ? String(interviewerName).trim() : null,
        feedback: feedback ? String(feedback).trim() : null,
        rejectionReason: rejectionReason ? String(rejectionReason).trim() : null,
        updatedBy: adminName,
        updatedByRole: 'ADMIN',
      },
    });

    // Synchronize CandidateApplication stage and Evaluation decision
    await prisma.candidateApplication.upsert({
      where: {
        job_id_candidate_id: {
          job_id: resolvedJobId,
          candidate_id: candidateId,
        },
      },
      update: {
        stage: nextStatus,
        status: nextStatus === 'REJECTED' || nextStatus === 'NOT_SENT' ? 'rejected' : nextStatus === 'SELECTED' ? 'selected' : 'active',
      },
      create: {
        job_id: resolvedJobId,
        candidate_id: candidateId,
        stage: nextStatus,
        status: 'active',
      },
    }).catch(() => null);

    const evalDecision =
      nextStatus === 'SENT_FOR_INTERVIEW' || nextStatus === 'SELECTED'
        ? 'SUBMIT'
        : nextStatus === 'NOT_SENT' || nextStatus === 'REJECTED'
          ? 'DO NOT SUBMIT'
          : 'REVIEW';

    await prisma.evaluation.updateMany({
      where: { jobId: resolvedJobId, candidateId },
      data: { decision: evalDecision, updatedAt: new Date() },
    }).catch(() => null);

    if (nextStatus === 'SENT_FOR_INTERVIEW' || nextStatus === 'SELECTED') {
      const appRec = await prisma.candidateApplication
        .findUnique({ where: { job_id_candidate_id: { job_id: resolvedJobId, candidate_id: candidateId } }, select: { id: true } })
        .catch(() => null);
      await triggerTaskForStageTransition({
        targetStage: nextStatus === 'SELECTED' ? 'SELECTED' : 'SUBMITTED_TO_CLIENT',
        applicationId: appRec?.id || null,
        candidateId,
        jobId: resolvedJobId,
        organizationId: portal.organizationId || req.user?.organizationId || 'org-tasknera',
        actor: {
          userId: req.user?.userId || '',
          email: req.user?.email || null,
          role: req.user?.role || null,
        },
      }).catch(() => null);
    }

    res.status(200).json({
      success: true,
      activity: {
        id: activity.id,
        status: nextStatus,
        previousStatus,
        interviewRound: activity.interviewRound,
        interviewDate: activity.interviewDate ? activity.interviewDate.toISOString() : null,
        interviewerName: activity.interviewerName,
        feedback: activity.feedback,
        rejectionReason: activity.rejectionReason,
        updatedBy: activity.updatedBy,
        createdAt: activity.createdAt.toISOString(),
      },
    });
  } catch (err: any) {
    console.error('[Update Client JD Candidate Decision Error]', err);
    res.status(500).json({ error: 'Failed to update candidate workflow decision' });
  }
};
