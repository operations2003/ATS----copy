import { Response } from 'express';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL_ORG_IDS = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];
const TARGET_TYPE = 'CANDIDATE_SUBMISSION_DETAILS';

const isUuid = (val?: string | null): boolean => Boolean(val && UUID_REGEX.test(val.trim()));

const orgsMatch = (orgA?: string | null, orgB?: string | null): boolean => {
  const a = String(orgA || 'org-tasknera').trim();
  const b = String(orgB || 'org-tasknera').trim();
  if (a === b) return true;
  return INTERNAL_ORG_IDS.includes(a) && INTERNAL_ORG_IDS.includes(b);
};

const isAdminRole = (user?: AuthRequest['user']): boolean => {
  if (!user) return false;
  const role = String(user.role || '').toUpperCase().trim();
  const email = String(user.email || '').toLowerCase().trim();
  return (
    ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN', 'TEAM_LEADER'].includes(role) ||
    email === 'operations@tasknera.com' ||
    email === 'admin@gmail.com'
  );
};

const resolveValidAuditOrgId = async (orgId?: string | null): Promise<string | null> => {
  if (orgId && isUuid(orgId)) {
    const found = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true } }).catch(() => null);
    if (found) return found.id;
  }
  const fallback = await prisma.organization.findFirst({ select: { id: true } }).catch(() => null);
  return fallback?.id || null;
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
    const candidateId = paramCandidateId || String(body.candidateId || `cand-${Date.now()}`).trim();
    const jobId = body.jobId ? String(body.jobId).trim() : '';
    const name = String(body.name || '').trim();

    if (!name) {
      res.status(400).json({ error: 'Candidate Name is required.' });
      return;
    }

    const userOrgId = req.user.organizationId || 'org-tasknera';
    const validOrgId = await resolveValidAuditOrgId(userOrgId);
    const submitterUser = isUuid(req.user.userId)
      ? await prisma.user.findUnique({ where: { id: req.user.userId }, select: { id: true, name: true, email: true } }).catch(() => null)
      : null;

    const targetId = buildTargetKey(candidateId, jobId);
    const existingLog = await prisma.auditLog.findFirst({
      where: {
        targetType: TARGET_TYPE,
        OR: [{ targetId }, { targetId: candidateId }],
      },
      orderBy: { createdAt: 'desc' },
    });

    const existingDetails: any = existingLog?.details && typeof existingLog.details === 'object' ? existingLog.details : {};
    const nowIso = new Date().toISOString();

    const record: CandidateSubmissionDetailsPayload = {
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
      submittedByUserId: existingDetails.submittedByUserId || req.user.userId,
      submittedByName: submitterUser?.name || existingDetails.submittedByName || req.user.email || 'Recruiter',
      submittedByEmail: submitterUser?.email || existingDetails.submittedByEmail || req.user.email || '',
      submittedAt: existingDetails.submittedAt || nowIso,
      updatedAt: nowIso,
    };

    if (existingLog) {
      await prisma.auditLog.update({
        where: { id: existingLog.id },
        data: {
          organizationId: validOrgId,
          userId: isUuid(req.user.userId) ? req.user.userId : existingLog.userId,
          action: 'CANDIDATE_DETAILS_UPDATED',
          targetId,
          details: record as any,
        },
      });
    } else {
      await prisma.auditLog.create({
        data: {
          organizationId: validOrgId,
          userId: isUuid(req.user.userId) ? req.user.userId : null,
          action: 'CANDIDATE_DETAILS_SUBMITTED',
          targetType: TARGET_TYPE,
          targetId,
          details: record as any,
        },
      });
    }

    // Keep core Candidate & Evaluation rows synchronized when candidateId is a database UUID
    if (isUuid(candidateId)) {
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

      const evalWhere: any = { candidateId };
      if (jobId) {
        evalWhere.OR = isUuid(jobId) ? [{ jobId }, { candidateJobId: jobId }] : [{ candidateJobId: jobId }];
      }
      await prisma.evaluation.updateMany({
        where: evalWhere,
        data: { decision: 'SUBMIT', updatedAt: new Date() },
      }).catch(() => null);

      if (jobId && isUuid(jobId)) {
        await prisma.candidateApplication.updateMany({
          where: { candidate_id: candidateId, job_id: jobId },
          data: { stage: 'SHORTLISTED', status: 'active' },
        }).catch(() => null);
      }
    }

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
      res.status(200).json({ success: true, detail: parsed });
      return;
    }

    res.status(404).json({ error: 'Candidate details not found', detail: null });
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
    if (parsed && !isSuperAdmin && !orgsMatch(parsed.organizationId, callerOrg)) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    await prisma.auditLog.deleteMany({
      where: { targetType: TARGET_TYPE, targetId },
    });

    res.status(200).json({ success: true, message: 'Candidate detail removed' });
  } catch (err: any) {
    console.error('[Delete Candidate Detail Error]', err);
    res.status(500).json({ error: 'Failed to delete candidate detail' });
  }
};
