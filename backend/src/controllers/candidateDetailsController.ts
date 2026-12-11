import { Response } from 'express';
import crypto from 'crypto';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';
import { isUuid, isSameOrg as orgsMatch, resolveAuditOrgId } from '../utils/orgUtils';
import { syncCandidateToPipeline } from './workspacePersistenceController';
import { withIdentityLock } from '../services/candidateLifecycleService';

const TARGET_TYPE = 'CANDIDATE_SUBMISSION_DETAILS';
const FILE_TARGET_TYPE = 'CANDIDATE_DETAIL_FILE';

export interface CandidateDetailFileMeta {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: string;
  uploadedByName?: string;
  uploadedByEmail?: string;
}

const isAdminRole = (user?: AuthRequest['user']): boolean => {
  if (!user) return false;
  const role = String(user.role || '').toUpperCase().trim();
  return ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN', 'TEAM_LEADER'].includes(role);
};

const resolveValidAuditOrgId = async (orgId?: string | null): Promise<string | null> => {
  return resolveAuditOrgId(prisma, orgId);
};

export interface CandidateSubmissionDetailsPayload {
  id: string;
  candidateId: string;
  jobId?: string;
  jobTitle?: string;
  clientName?: string;
  atsScore?: number | null;
  name: string;
  fatherName: string;
  contactNumber: string;
  email: string;
  dob: string;
  qualification: string;
  currentLocation: string;
  currentCtc: string;
  experience: string;
  process: string;
  languagesKnown: string;
  aadhaarNumber: string;
  panNumber: string;
  maritalStatus: string;
  altMobileNumber: string;
  organizationId: string;
  submittedByUserId?: string;
  submittedByName?: string;
  submittedByEmail?: string;
  submittedAt: string;
  updatedAt: string;
  originalCvFileName?: string;
  hasOriginalCv?: boolean;
  hasOriginalCvBinary?: boolean;
  files?: CandidateDetailFileMeta[];
}

const buildTargetKey = (candidateId: string, jobId?: string): string => {
  const cid = candidateId.trim();
  const jid = String(jobId || '').trim();
  return jid ? `${cid}:::${jid}` : cid;
};

const sanitizeRecord = (raw: any, fallbackOrg: string): CandidateSubmissionDetailsPayload | null => {
  if (!raw || typeof raw !== 'object') return null;
  const candidateId = String(raw.candidateId || '').trim();
  const name = String(raw.name || '').trim();
  if (!candidateId && !name) return null;
  return {
    id: String(raw.id || buildTargetKey(candidateId || name, raw.jobId)),
    candidateId: candidateId || String(raw.id || ''),
    jobId: raw.jobId ? String(raw.jobId).trim() : undefined,
    jobTitle: raw.jobTitle ? String(raw.jobTitle).trim() : undefined,
    clientName: raw.clientName ? String(raw.clientName).trim() : undefined,
    atsScore: typeof raw.atsScore === 'number' ? raw.atsScore : null,
    name,
    fatherName: String(raw.fatherName || '').trim(),
    contactNumber: String(raw.contactNumber || '').trim(),
    email: String(raw.email || '').trim(),
    dob: String(raw.dob || '').trim(),
    qualification: String(raw.qualification || '').trim(),
    currentLocation: String(raw.currentLocation || '').trim(),
    currentCtc: String(raw.currentCtc || '').trim(),
    experience: String(raw.experience || '').trim(),
    process: String(raw.process || '').trim(),
    languagesKnown: String(raw.languagesKnown || '').trim(),
    aadhaarNumber: String(raw.aadhaarNumber || '').trim(),
    panNumber: String(raw.panNumber || '').trim().toUpperCase(),
    maritalStatus: String(raw.maritalStatus || '').trim(),
    altMobileNumber: String(raw.altMobileNumber || '').trim(),
    organizationId: String(raw.organizationId || fallbackOrg),
    submittedByUserId: raw.submittedByUserId ? String(raw.submittedByUserId) : undefined,
    submittedByName: raw.submittedByName ? String(raw.submittedByName) : undefined,
    submittedByEmail: raw.submittedByEmail ? String(raw.submittedByEmail) : undefined,
    submittedAt: String(raw.submittedAt || new Date().toISOString()),
    updatedAt: String(raw.updatedAt || new Date().toISOString()),
    originalCvFileName: raw.originalCvFileName ? String(raw.originalCvFileName).trim() : undefined,
    hasOriginalCv: typeof raw.hasOriginalCv === 'boolean' ? raw.hasOriginalCv : Boolean(raw.originalCvFileName),
    hasOriginalCvBinary: typeof raw.hasOriginalCvBinary === 'boolean' ? raw.hasOriginalCvBinary : undefined,
    files: Array.isArray(raw.files)
      ? raw.files
          .filter((f: any) => f && f.id && f.fileName)
          .map((f: any) => ({
            id: String(f.id),
            fileName: String(f.fileName),
            mimeType: String(f.mimeType || 'application/octet-stream'),
            fileSize: Number(f.fileSize || 0),
            uploadedAt: String(f.uploadedAt || new Date().toISOString()),
            uploadedByName: f.uploadedByName ? String(f.uploadedByName) : undefined,
            uploadedByEmail: f.uploadedByEmail ? String(f.uploadedByEmail) : undefined,
          }))
      : [],
  };
};

// POST /api/candidates/submission-details (also /api/candidates/:candidateId/submission-details)
export const saveCandidateSubmissionDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const body = req.body || {};
    const paramCandidateId = req.params.candidateId ? String(req.params.candidateId).trim() : '';
    const candidateId = paramCandidateId || String(body.candidateId || '').trim() || crypto.randomUUID();
    const jobId = body.jobId ? String(body.jobId).trim() : '';
    const name = String(body.name || '').trim();

    if (!name) {
      res.status(400).json({ error: 'Candidate Name is required.' });
      return;
    }

    const userOrgId = req.user.organizationId || 'org-tasknera';
    const isSuperAdminCaller = String(req.user.role || '').toUpperCase() === 'SUPER_ADMIN';
    let targetCandidate: { id: string; organizationId: string | null; resume_file_url: string | null; file_hash: string | null } | null = null;
    if (isUuid(candidateId)) {
      targetCandidate = await prisma.candidate.findUnique({
        where: { id: candidateId },
        select: { id: true, organizationId: true, resume_file_url: true, file_hash: true },
      }).catch(() => null);
      if (targetCandidate && !isSuperAdminCaller && !orgsMatch(targetCandidate.organizationId, userOrgId)) {
        res.status(403).json({ error: 'Forbidden: Candidate belongs to another organization.' });
        return;
      }
    }

    const validOrgId = await resolveValidAuditOrgId(userOrgId);
    const submitterUser = isUuid(req.user.userId)
      ? await prisma.user.findUnique({ where: { id: req.user.userId }, select: { id: true, name: true, email: true } }).catch(() => null)
      : null;

    const targetId = buildTargetKey(candidateId, jobId);
    const savedAuditRecord = await withIdentityLock([`sub_details:${userOrgId}:${targetId}`], async () => {
      const candidateLogs = await prisma.auditLog.findMany({
        where: {
          targetType: TARGET_TYPE,
          OR: [{ targetId }, { targetId: candidateId }],
        },
        orderBy: { createdAt: 'desc' },
      });
      const existingLog = candidateLogs.find((l) => {
        const det: any = l.details;
        const logOrg = det?.organizationId;
        return isSuperAdminCaller || !logOrg || orgsMatch(logOrg, userOrgId);
      });

      const existingDetails: any = existingLog?.details && typeof existingLog.details === 'object' ? existingLog.details : {};
      const nowIso = new Date().toISOString();

      const resolvedOriginalCvName =
        String(
          existingDetails.originalCvFileName ||
          targetCandidate?.resume_file_url ||
          body.originalCvFileName ||
          ''
        ).trim() || undefined;

      const recordPayload: CandidateSubmissionDetailsPayload = {
        id: targetId,
        candidateId,
        jobId: jobId || existingDetails.jobId || undefined,
        jobTitle: String(body.jobTitle || existingDetails.jobTitle || body.process || '').trim() || undefined,
        clientName: String(body.clientName || existingDetails.clientName || '').trim() || undefined,
        atsScore: typeof body.atsScore === 'number' ? body.atsScore : (typeof existingDetails.atsScore === 'number' ? existingDetails.atsScore : null),
        name,
        fatherName: String(body.fatherName || '').trim(),
        contactNumber: String(body.contactNumber || '').trim(),
        email: String(body.email || '').trim(),
        dob: String(body.dob || '').trim(),
        qualification: String(body.qualification || '').trim(),
        currentLocation: String(body.currentLocation || '').trim(),
        currentCtc: String(body.currentCtc || '').trim(),
        experience: String(body.experience || '').trim(),
        process: String(body.process || '').trim(),
        languagesKnown: String(body.languagesKnown || '').trim(),
        aadhaarNumber: String(body.aadhaarNumber || '').trim(),
        panNumber: String(body.panNumber || '').trim().toUpperCase(),
        maritalStatus: String(body.maritalStatus || '').trim(),
        altMobileNumber: String(body.altMobileNumber || '').trim(),
        organizationId: userOrgId,
        submittedByUserId: existingDetails.submittedByUserId || req.user!.userId,
        submittedByName: submitterUser?.name || existingDetails.submittedByName || req.user!.email || 'Recruiter',
        submittedByEmail: submitterUser?.email || existingDetails.submittedByEmail || req.user!.email || '',
        submittedAt: existingDetails.submittedAt || nowIso,
        updatedAt: nowIso,
        originalCvFileName: resolvedOriginalCvName,
        hasOriginalCv: Boolean(resolvedOriginalCvName || targetCandidate?.file_hash || targetCandidate),
        files: Array.isArray(existingDetails.files) ? existingDetails.files : [],
      };

      if (existingLog) {
        await prisma.auditLog.update({
          where: { id: existingLog.id },
          data: {
            organizationId: validOrgId,
            userId: submitterUser?.id || existingLog.userId || null,
            action: 'CANDIDATE_DETAILS_UPDATED',
            targetId,
            details: recordPayload as any,
          },
        });
      } else {
        await prisma.auditLog.create({
          data: {
            organizationId: validOrgId,
            userId: submitterUser?.id || null,
            action: 'CANDIDATE_DETAILS_SUBMITTED',
            targetType: TARGET_TYPE,
            targetId,
            details: recordPayload as any,
          },
        });
      }

      return { record: recordPayload, existingDetails };
    });

    const record = savedAuditRecord.record;
    const existingDetails = savedAuditRecord.existingDetails;

    // Keep core Candidate, CandidateApplication & Evaluation rows synchronized (never lose data across views)
    const ownerUserId =
      (isUuid(existingDetails.submittedByUserId) ? existingDetails.submittedByUserId : null) ||
      submitterUser?.id ||
      (isUuid(req.user.userId) ? req.user.userId : null);

    if (isUuid(candidateId) && !targetCandidate && ownerUserId) {
      targetCandidate = await prisma.candidate
        .create({
          data: {
            id: candidateId,
            job_id: jobId && isUuid(jobId) ? jobId : null,
            organizationId: validOrgId || userOrgId || 'org-tasknera',
            name: record.name,
            email: record.email || null,
            phone: record.contactNumber || null,
            location: record.currentLocation || null,
            total_experience: record.experience || null,
            resume_file_url: record.originalCvFileName || null,
            parsing_status: 'PARSED',
            processing_stage: 'completed',
            source: 'candidate_details',
            created_by: ownerUserId,
          },
          select: { id: true, organizationId: true, resume_file_url: true, file_hash: true },
        })
        .catch(() => null);
    }

    if (isUuid(candidateId) && targetCandidate) {
      await prisma.candidate.update({
        where: { id: candidateId },
        data: {
          name: record.name,
          ...(record.email ? { email: record.email } : {}),
          ...(record.contactNumber ? { phone: record.contactNumber } : {}),
          ...(record.currentLocation ? { location: record.currentLocation } : {}),
          ...(record.experience ? { total_experience: record.experience } : {}),
        },
      }).catch(() => null);

      if (jobId && isUuid(jobId)) {
        await prisma.candidateApplication
          .upsert({
            where: { job_id_candidate_id: { job_id: jobId, candidate_id: candidateId } },
            update: {
              ...(typeof record.atsScore === 'number' ? { match_score: record.atsScore } : {}),
            },
            create: {
              job_id: jobId,
              candidate_id: candidateId,
              stage: 'SCREENING',
              match_score: typeof record.atsScore === 'number' ? record.atsScore : null,
              status: 'active',
            },
          })
          .catch(() => null);
      }

      const evalWhere: any = { candidateId };
      if (jobId) {
        evalWhere.OR = isUuid(jobId) ? [{ jobId }, { candidateJobId: jobId }] : [{ candidateJobId: jobId }];
      }
      const evalUpdateRes = await prisma.evaluation.updateMany({
        where: evalWhere,
        data: { decision: 'SUBMIT', updatedAt: new Date() },
      });

      if ((evalUpdateRes?.count || 0) === 0 && jobId && isUuid(jobId) && ownerUserId) {
        const evalScore = typeof record.atsScore === 'number' ? Math.round(record.atsScore) : 0;
        await prisma.evaluation
          .create({
            data: {
              organizationId: validOrgId || userOrgId || 'org-tasknera',
              candidateId,
              jobId,
              candidateJobId: jobId,
              createdByUserId: ownerUserId,
              evaluatedBy: submitterUser?.id || ownerUserId,
              score: evalScore,
              atsScore: evalScore,
              matchLevel: evalScore >= 75 ? 'STRONG MATCH' : evalScore >= 50 ? 'MODERATE MATCH' : 'LOW FIT',
              mandatoryCompliance: 'N/A',
              decision: 'SUBMIT',
              status: 'COMPLETED',
            },
          })
          .catch(() => null);
      }
    }

    // Always synchronize submitted candidate into Recruiter Pipeline starting in Screened
    await syncCandidateToPipeline({
      candidateId,
      jobId: record.jobId,
      decision: 'SUBMIT',
      stage: 'Screened',
      organizationId: targetCandidate?.organizationId || userOrgId,
      user: req.user,
      candidateData: {
        name: record.name,
        role: record.jobTitle || record.process || 'Candidate',
        requisitionId: record.jobId || 'other',
        requisitionTitle: record.jobTitle || record.process || 'General Requisition',
        clientName: record.clientName || '',
        score: typeof record.atsScore === 'number' ? Math.round(record.atsScore) : undefined,
        recruiterName: record.submittedByName,
        emailId: record.email,
        phoneNumber: record.contactNumber,
        currentLocation: record.currentLocation,
        totalWorkExperience: record.experience,
        currentCtc: record.currentCtc,
      },
    }).catch((pipeErr) => {
      console.warn('[Save Candidate Submission Details] Non-fatal pipeline sync warning:', pipeErr);
    });

    res.status(200).json({ success: true, detail: record });
  } catch (err: any) {
    console.error('[Save Candidate Submission Details Error]', err);
    res.status(500).json({ error: err?.message || 'Failed to save candidate details' });
  }
};

// GET /api/candidates/submission-details
export const getAllCandidateSubmissionDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(200).json({ success: true, count: 0, details: [] });
      return;
    }

    const isSuperAdmin =
      String(req.user.role || '').toUpperCase() === 'SUPER_ADMIN' ||
      req.user.email?.toLowerCase().trim() === 'operations@tasknera.com' ||
      req.user.email?.toLowerCase().trim() === 'admin@gmail.com';
    const callerIsAdmin = isSuperAdmin || isAdminRole(req.user);
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const search = String(req.query.search || '').trim().toLowerCase();
    const filterCandidateId = String(req.query.candidateId || '').trim();
    const filterJobId = String(req.query.jobId || '').trim();

    const logs = await prisma.auditLog.findMany({
      where: { targetType: TARGET_TYPE },
      orderBy: { createdAt: 'desc' },
    });

    const seenKeys = new Set<string>();
    const results: CandidateSubmissionDetailsPayload[] = [];

    for (const log of logs) {
      const parsed = sanitizeRecord(log.details, callerOrg);
      if (!parsed) continue;
      if (seenKeys.has(parsed.id)) continue;
      seenKeys.add(parsed.id);

      if (!isSuperAdmin && !orgsMatch(parsed.organizationId, callerOrg)) {
        continue;
      }
      if (!callerIsAdmin && parsed.submittedByUserId && parsed.submittedByUserId !== req.user.userId) {
        continue;
      }
      if (filterCandidateId && parsed.candidateId !== filterCandidateId) {
        continue;
      }
      if (filterJobId && parsed.jobId !== filterJobId) {
        continue;
      }
      if (search) {
        const hay = [
          parsed.name,
          parsed.fatherName,
          parsed.email,
          parsed.contactNumber,
          parsed.altMobileNumber,
          parsed.currentLocation,
          parsed.process,
          parsed.qualification,
          parsed.panNumber,
          parsed.aadhaarNumber,
          parsed.clientName,
          parsed.jobTitle,
          parsed.submittedByName,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) continue;
      }

      results.push(parsed);
    }

    // Batch-enrich with original evaluation CV filename/availability (no blob fields fetched)
    const candidateUuids = Array.from(
      new Set(results.map((r) => r.candidateId).filter((cid) => isUuid(cid)))
    );
    if (candidateUuids.length > 0) {
      const dbCands = await prisma.candidate.findMany({
        where: { id: { in: candidateUuids } },
        select: { id: true, resume_file_url: true, file_hash: true },
      }).catch(() => []);

      const candHashes = dbCands.map((c) => c.file_hash).filter((h): h is string => Boolean(h));
      const resumeLogs = await prisma.auditLog.findMany({
        where: {
          targetType: 'CANDIDATE_RESUME',
          targetId: { in: [...candidateUuids, ...candHashes] },
        },
        select: { targetId: true },
      }).catch(() => []);

      const candMap = new Map(dbCands.map((c) => [c.id, c]));
      const resumeSet = new Set(resumeLogs.map((l) => l.targetId).filter(Boolean));
      for (const item of results) {
        const c = candMap.get(item.candidateId);
        if (!item.originalCvFileName && c?.resume_file_url) {
          item.originalCvFileName = c.resume_file_url;
        }
        const hasBinary = Boolean(
          resumeSet.has(item.candidateId) || (c?.file_hash && resumeSet.has(c.file_hash))
        );
        item.hasOriginalCvBinary = hasBinary;
        item.hasOriginalCv = Boolean(
          hasBinary || item.originalCvFileName || c?.resume_file_url || c?.file_hash || isUuid(item.candidateId)
        );
      }
    }

    res.status(200).json({ success: true, count: results.length, details: results });
  } catch (err: any) {
    console.error('[Get Candidate Submission Details Error]', err);
    res.status(500).json({ error: 'Failed to load candidate details', details: [] });
  }
};

// GET /api/candidates/:candidateId/submission-details
export const getCandidateSubmissionDetailById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const candidateId = String(req.params.candidateId || '').trim();
    const jobId = String(req.query.jobId || '').trim();
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const isSuperAdmin = String(req.user.role || '').toUpperCase() === 'SUPER_ADMIN';

    const logs = await prisma.auditLog.findMany({
      where: {
        targetType: TARGET_TYPE,
        OR: [
          ...(jobId ? [{ targetId: buildTargetKey(candidateId, jobId) }] : []),
          { targetId: candidateId },
          { targetId: { startsWith: `${candidateId}:::` } },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });

    for (const log of logs) {
      const parsed = sanitizeRecord(log.details, callerOrg);
      if (!parsed) continue;
      if (!isSuperAdmin && !orgsMatch(parsed.organizationId, callerOrg)) continue;
      if (!isAdminRole(req.user) && parsed.submittedByUserId && parsed.submittedByUserId !== req.user.userId) {
        continue;
      }
      if (isUuid(parsed.candidateId)) {
        const candMeta = await prisma.candidate.findUnique({
          where: { id: parsed.candidateId },
          select: { id: true, resume_file_url: true, file_hash: true },
        }).catch(() => null);
        const lookupKeys = [parsed.candidateId, candMeta?.file_hash].filter((v): v is string => Boolean(v));
        const resumeLog = lookupKeys.length > 0
          ? await prisma.auditLog.findFirst({
              where: { targetType: 'CANDIDATE_RESUME', targetId: { in: lookupKeys } },
              select: { id: true },
            }).catch(() => null)
          : null;
        if (!parsed.originalCvFileName && candMeta?.resume_file_url) {
          parsed.originalCvFileName = candMeta.resume_file_url;
        }
        parsed.hasOriginalCvBinary = Boolean(resumeLog);
        parsed.hasOriginalCv = Boolean(
          resumeLog || parsed.originalCvFileName || candMeta?.resume_file_url || candMeta?.file_hash || candMeta
        );
      }
      res.status(200).json({ success: true, detail: parsed });
      return;
    }

    res.status(200).json({ success: true, detail: null });
  } catch (err: any) {
    console.error('[Get Single Candidate Detail Error]', err);
    res.status(500).json({ error: 'Failed to load candidate detail' });
  }
};

// DELETE /api/candidates/submission-details/:id
export const deleteCandidateSubmissionDetail = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const targetId = decodeURIComponent(String(req.params.id || '').trim());
    if (!targetId) {
      res.status(400).json({ error: 'Detail ID is required' });
      return;
    }

    const existing = await prisma.auditLog.findFirst({
      where: {
        targetType: TARGET_TYPE,
        targetId,
      },
    });

    if (!existing) {
      res.status(404).json({ error: 'Candidate detail record not found' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const parsed = sanitizeRecord(existing.details, callerOrg);
    const isSuperAdmin = String(req.user.role || '').toUpperCase() === 'SUPER_ADMIN';
    if (parsed && !isSuperAdmin) {
      if (!orgsMatch(parsed.organizationId, callerOrg)) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      if (!isAdminRole(req.user) && parsed.submittedByUserId !== req.user.userId) {
        res.status(403).json({ error: 'Forbidden: Only administrators or the submitter can delete this record.' });
        return;
      }
    }

    await prisma.auditLog.deleteMany({
      where: { targetType: TARGET_TYPE, targetId },
    });

    const attachedIds = Array.isArray(parsed?.files) ? parsed.files.map((f) => f.id).filter(Boolean) : [];
    if (attachedIds.length > 0) {
      await prisma.auditLog.deleteMany({
        where: { targetType: FILE_TARGET_TYPE, targetId: { in: attachedIds } },
      }).catch(() => null);
    }

    res.status(200).json({ success: true, message: 'Candidate detail removed' });
  } catch (err: any) {
    console.error('[Delete Candidate Detail Error]', err);
    res.status(500).json({ error: 'Failed to delete candidate detail' });
  }
};

/**
 * Resolves an authorized CANDIDATE_SUBMISSION_DETAILS AuditLog entry by targetId or candidateId.
 */
async function findAuthorizedDetailLog(detailIdOrCandId: string, user: AuthRequest['user']) {
  const cleanId = decodeURIComponent(String(detailIdOrCandId || '').trim());
  if (!cleanId || !user) return null;

  const isSuperAdmin =
    String(user.role || '').toUpperCase() === 'SUPER_ADMIN' ||
    user.email?.toLowerCase().trim() === 'operations@tasknera.com' ||
    user.email?.toLowerCase().trim() === 'admin@gmail.com';
  const callerOrg = user.organizationId || 'org-tasknera';

  const logs = await prisma.auditLog.findMany({
    where: {
      targetType: TARGET_TYPE,
      OR: [
        { targetId: cleanId },
        { targetId: { startsWith: `${cleanId}:::` } },
      ],
    },
    orderBy: { createdAt: 'desc' },
  });

  for (const log of logs) {
    const parsed = sanitizeRecord(log.details, callerOrg);
    if (!parsed) continue;
    if (!isSuperAdmin && !orgsMatch(parsed.organizationId, callerOrg)) continue;
    if (!isSuperAdmin && !isAdminRole(user) && parsed.submittedByUserId && parsed.submittedByUserId !== user.userId) {
      continue;
    }
    return { log, parsed };
  }
  return null;
}

// POST /api/candidates/submission-details/:detailId/files
export const uploadCandidateDetailFiles = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const detailId = decodeURIComponent(String(req.params.detailId || '').trim());
    const found = await findAuthorizedDetailLog(detailId, req.user);
    if (!found) {
      res.status(404).json({ error: 'Candidate detail record not found' });
      return;
    }

    const files = (Array.isArray(req.files) ? req.files : req.file ? [req.file] : []) as Express.Multer.File[];
    if (files.length === 0) {
      res.status(400).json({ error: 'No files provided to upload.' });
      return;
    }

    const userOrgId = req.user.organizationId || found.parsed.organizationId || 'org-tasknera';
    const validOrgId = await resolveValidAuditOrgId(userOrgId);
    const uploaderUser = isUuid(req.user.userId)
      ? await prisma.user.findUnique({ where: { id: req.user.userId }, select: { id: true, name: true, email: true } }).catch(() => null)
      : null;
    const uploaderName = uploaderUser?.name || req.user.email || 'Recruiter';
    const uploaderEmail = uploaderUser?.email || req.user.email || '';
    const nowIso = new Date().toISOString();

    const uploadedMeta: CandidateDetailFileMeta[] = [];
    for (const file of files) {
      const fileId = crypto.randomUUID();
      const fileName = file.originalname || 'document.pdf';
      const mimeType = file.mimetype || 'application/octet-stream';
      const fileSize = file.size || file.buffer.length;

      await prisma.auditLog.create({
        data: {
          organizationId: validOrgId,
          userId: uploaderUser?.id || null,
          action: 'CANDIDATE_DETAIL_FILE_UPLOADED',
          targetType: FILE_TARGET_TYPE,
          targetId: fileId,
          details: {
            id: fileId,
            detailId: found.parsed.id,
            candidateId: found.parsed.candidateId,
            organizationId: found.parsed.organizationId || userOrgId,
            fileName,
            mimeType,
            fileSize,
            dataBase64: file.buffer.toString('base64'),
            uploadedByUserId: req.user.userId,
            uploadedByName: uploaderName,
            uploadedByEmail: uploaderEmail,
            uploadedAt: nowIso,
          } as any,
        },
      });

      uploadedMeta.push({
        id: fileId,
        fileName,
        mimeType,
        fileSize,
        uploadedAt: nowIso,
        uploadedByName: uploaderName,
        uploadedByEmail: uploaderEmail,
      });
    }

    const updatedRecord: CandidateSubmissionDetailsPayload = {
      ...found.parsed,
      updatedAt: nowIso,
      files: [...uploadedMeta, ...(found.parsed.files || [])],
    };

    await prisma.auditLog.update({
      where: { id: found.log.id },
      data: { details: updatedRecord as any },
    });

    res.status(201).json({
      success: true,
      uploadedFiles: uploadedMeta,
      detail: updatedRecord,
    });
  } catch (err: any) {
    console.error('[Upload Candidate Detail Files Error]', err);
    res.status(500).json({ error: err?.message || 'Failed to upload candidate file(s)' });
  }
};

// GET /api/candidates/submission-details/:detailId/files/:fileId
export const getCandidateDetailFile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const detailId = decodeURIComponent(String(req.params.detailId || '').trim());
    const fileId = decodeURIComponent(String(req.params.fileId || '').trim());

    const found = await findAuthorizedDetailLog(detailId, req.user);
    if (!found) {
      res.status(404).json({ error: 'Candidate detail record not found' });
      return;
    }

    const fileLog = await prisma.auditLog.findFirst({
      where: { targetType: FILE_TARGET_TYPE, targetId: fileId },
      orderBy: { createdAt: 'desc' },
    });

    const details: any = fileLog?.details;
    if (!details || !details.dataBase64) {
      res.status(404).json({ error: 'Uploaded file not found' });
      return;
    }

    if (details.detailId && details.detailId !== found.parsed.id && details.candidateId !== found.parsed.candidateId) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const buffer = Buffer.from(String(details.dataBase64), 'base64');
    const safeName = String(details.fileName || 'candidate-file').replace(/["\r\n]/g, '_');
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';

    res.setHeader('Content-Type', String(details.mimeType || 'application/octet-stream'));
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
    res.status(200).send(buffer);
  } catch (err: any) {
    console.error('[Get Candidate Detail File Error]', err);
    res.status(500).json({ error: 'Failed to retrieve candidate file' });
  }
};

// DELETE /api/candidates/submission-details/:detailId/files/:fileId
export const deleteCandidateDetailFile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const detailId = decodeURIComponent(String(req.params.detailId || '').trim());
    const fileId = decodeURIComponent(String(req.params.fileId || '').trim());

    const found = await findAuthorizedDetailLog(detailId, req.user);
    if (!found) {
      res.status(404).json({ error: 'Candidate detail record not found' });
      return;
    }

    await prisma.auditLog.deleteMany({
      where: { targetType: FILE_TARGET_TYPE, targetId: fileId },
    });

    const updatedRecord: CandidateSubmissionDetailsPayload = {
      ...found.parsed,
      updatedAt: new Date().toISOString(),
      files: (found.parsed.files || []).filter((f) => f.id !== fileId),
    };

    await prisma.auditLog.update({
      where: { id: found.log.id },
      data: { details: updatedRecord as any },
    });

    res.status(200).json({ success: true, detail: updatedRecord });
  } catch (err: any) {
    console.error('[Delete Candidate Detail File Error]', err);
    res.status(500).json({ error: 'Failed to delete candidate file' });
  }
};
