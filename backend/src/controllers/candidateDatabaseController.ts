import crypto from 'crypto';
import * as XLSX from 'xlsx';
import { Response } from 'express';
import { ApplicationStage, ParsingStatus } from '@prisma/client';
import { AuthRequest } from '../middleware/authMiddleware';
import prisma from '../config/prisma';
import {
  buildOrgFilter,
  isSameOrg,
  isSuperAdminUser,
  isUuid,
  resolveAuditOrgId,
} from '../utils/orgUtils';
import {
  buildCandidateCanonicalKey,
  normalizeEmailNullable,
  normalizePhoneNullable,
} from '../utils/dbValidation';
import {
  createCandidateWithUniqueCode,
  findExistingCandidateByIdentity,
  isMultiWordValidName,
  syncCandidateChildRelations,
  loadResumeBinary,
  withIdentityLock,
} from '../services/candidateLifecycleService';
import { computeRecordDiff, recordActivityLog, recordApplicationEvent } from '../services/activityHistoryService';
import {
  ACTIVE_RECORD_FILTER,
  canAccessCandidateRecord,
  resolveAccessScope,
  sanitizeCandidateForCaller,
  userHasPermission,
} from '../services/rbacService';
import { generateNextApplicationCode } from '../services/applicationService';
import {
  getPrismaUniqueConstraintTarget,
  isPrismaUniqueConstraintError,
  nextSequentialCode,
} from '../utils/codeGenerator';
import {
  evaluateAndEnrichCandidateRecord,
  mapDbCandidateToRecord,
} from './candidateController';

/**
 * Parses a notice period label (e.g. "Immediate", "15 days", "2 months") into integer days.
 */
export function parseNoticePeriodDays(notice?: string | number | null): number | null {
  if (typeof notice === 'number' && Number.isFinite(notice) && notice >= 0) {
    return Math.round(notice);
  }
  const s = String(notice || '').trim().toLowerCase();
  if (!s) return null;
  if (s.includes('immediate') || s === '0' || s.includes('serving')) return 0;
  const numMatch = s.match(/(\d+(?:\.\d+)?)/);
  if (!numMatch) return null;
  const val = parseFloat(numMatch[1]);
  if (!Number.isFinite(val)) return null;
  if (s.includes('month')) return Math.round(val * 30);
  if (s.includes('week')) return Math.round(val * 7);
  return Math.round(val);
}

/**
 * Extracts optional CTC & notice period hints from parsed CV text when explicitly mentioned.
 */
export function extractCompensationAndNoticeFromText(rawText?: string | null): {
  currentCtc: string | null;
  expectedCtc: string | null;
  noticePeriod: string | null;
  noticePeriodDays: number | null;
} {
  const text = String(rawText || '');
  if (!text.trim()) {
    return { currentCtc: null, expectedCtc: null, noticePeriod: null, noticePeriodDays: null };
  }

  const curCtcMatch = text.match(/(?:current\s*ctc|present\s*ctc|current\s*salary)\s*[:\-]?\s*([^\n,;]{2,30})/i);
  const expCtcMatch = text.match(/(?:expected\s*ctc|expected\s*salary|ectc)\s*[:\-]?\s*([^\n,;]{2,30})/i);
  const noticeMatch = text.match(/(?:notice\s*period)\s*[:\-]?\s*(immediate|serving(?:\s+notice)?|\d+\s*(?:days?|weeks?|months?))/i);

  const noticePeriod = noticeMatch ? noticeMatch[1].trim() : null;
  return {
    currentCtc: curCtcMatch ? curCtcMatch[1].trim() : null,
    expectedCtc: expCtcMatch ? expCtcMatch[1].trim() : null,
    noticePeriod,
    noticePeriodDays: parseNoticePeriodDays(noticePeriod),
  };
}

/**
 * Generates the next unique sequential candidateCode (CAND-1001, CAND-1002, ...) for an organization.
 */
export async function generateNextCandidateCode(organizationId: string): Promise<string> {
  return nextSequentialCode({
    organizationId,
    entity: 'CANDIDATE',
    prefix: 'CAND',
    startAt: 1000,
  });
}

function normalizeSkillsInput(rawSkills: unknown): string[] {
  if (Array.isArray(rawSkills)) {
    return Array.from(new Set(rawSkills.map((s) => String(s || '').trim()).filter(Boolean)));
  }
  if (typeof rawSkills === 'string') {
    return Array.from(new Set(rawSkills.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean)));
  }
  return [];
}

function buildSyntheticRawText(input: {
  name: string;
  currentTitle?: string | null;
  currentCompany?: string | null;
  totalExperience?: string | null;
  location?: string | null;
  skills: string[];
  summary?: string | null;
  currentCtc?: string | null;
  expectedCtc?: string | null;
  noticePeriod?: string | null;
}): string {
  return [
    input.name,
    input.currentTitle ? `Role: ${input.currentTitle}` : '',
    input.currentCompany ? `Company: ${input.currentCompany}` : '',
    input.totalExperience ? `Experience: ${input.totalExperience}` : '',
    input.location ? `Location: ${input.location}` : '',
    input.currentCtc ? `Current CTC: ${input.currentCtc}` : '',
    input.expectedCtc ? `Expected CTC: ${input.expectedCtc}` : '',
    input.noticePeriod ? `Notice Period: ${input.noticePeriod}` : '',
    input.skills.length ? `Skills: ${input.skills.join(', ')}` : '',
    input.summary ? `Summary: ${input.summary}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

async function resolveAuthorizedCandidate(candidateId: string, req: AuthRequest, res: Response) {
  if (!isUuid(candidateId)) {
    res.status(400).json({ error: 'Invalid candidate ID' });
    return null;
  }
  const candidate = await prisma.candidate.findUnique({
    where: { id: candidateId },
    include: {
      applications: {
        where: { AND: [ACTIVE_RECORD_FILTER] },
        select: {
          deletedAt: true,
          assignedRecruiterId: true,
          job: { select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } } },
        },
      },
      job: { select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } } },
    },
  });
  if (!candidate || candidate.deletedAt) {
    res.status(404).json({ error: 'Candidate profile not found' });
    return null;
  }
  const callerOrg = req.user?.organizationId || 'org-tasknera';
  const candOrg = candidate.organizationId || 'org-tasknera';
  if (!isSuperAdminUser(req.user) && !isSameOrg(candOrg, callerOrg)) {
    res.status(403).json({ error: 'Forbidden: Candidate belongs to another organization.' });
    return null;
  }
  const scope = await resolveAccessScope(req.user);
  if (!canAccessCandidateRecord(scope, candidate)) {
    res.status(403).json({ error: 'Forbidden: This candidate profile is outside your assigned records or team scope.' });
    return null;
  }
  return candidate;
}

interface UpsertCandidateInput {
  dbOrgId: string;
  userId: string;
  actorName?: string | null;
  actorEmail?: string | null;
  actorRole?: string | null;
  name: string;
  emailRaw?: string;
  phoneRaw?: string;
  location?: string | null;
  currentTitle?: string | null;
  currentCompany?: string | null;
  totalExperience?: string | null;
  relevantExperience?: string | null;
  currentCtc?: string | null;
  expectedCtc?: string | null;
  noticePeriod?: string | null;
  noticePeriodDays?: number | null;
  source?: string;
  linkedinUrl?: string | null;
  summary?: string | null;
  skills?: string[];
  targetJobId?: string | null;
  requestedCode?: string | null;
  rawText?: string;
  initialNote?: string;
  duplicateMode?: 'UPDATE' | 'SKIP';
  recordPerCandidateLog?: boolean;
}

/**
 * Shared idempotent create-or-merge helper used by both manual single entry and Excel batch import.
 */
async function upsertManualOrImportedCandidateRecord(input: UpsertCandidateInput): Promise<{
  outcome: 'CREATED' | 'UPDATED' | 'SKIPPED';
  candidate: any;
  candidateCode: string | null;
}> {
  const { dbOrgId, userId, name } = input;
  const emailRaw = String(input.emailRaw || '').trim();
  const normEmail = normalizeEmailNullable(emailRaw);
  const phoneRaw = String(input.phoneRaw || '').trim();
  const normPhone = normalizePhoneNullable(phoneRaw);
  const skills = Array.isArray(input.skills) ? input.skills : [];
  const totalExperience = String(input.totalExperience || '').trim() || null;
  const relevantExperience = String(input.relevantExperience || totalExperience || '').trim() || null;
  const currentTitle = String(input.currentTitle || '').trim() || null;
  const currentCompany = String(input.currentCompany || '').trim() || null;
  const location = String(input.location || '').trim() || null;
  const currentCtc = String(input.currentCtc || '').trim() || null;
  const expectedCtc = String(input.expectedCtc || '').trim() || null;
  const noticePeriod = String(input.noticePeriod || '').trim() || null;
  const noticePeriodDays = input.noticePeriodDays ?? parseNoticePeriodDays(noticePeriod);
  const source = String(input.source || 'manual_entry').trim() || 'manual_entry';
  const summary = String(input.summary || '').trim() || null;
  const linkedinUrl = String(input.linkedinUrl || '').trim() || null;
  const targetJobId = input.targetJobId && isUuid(input.targetJobId) ? input.targetJobId : null;
  const requestedCode = String(input.requestedCode || '').trim() || null;
  const initialNote = String(input.initialNote || '').trim();
  const duplicateMode = input.duplicateMode || 'UPDATE';

  const lockKeys = [
    normEmail ? `org:${dbOrgId}:email:${normEmail}` : '',
    normPhone ? `org:${dbOrgId}:phone:${normPhone}` : '',
    isMultiWordValidName(name) ? `org:${dbOrgId}:name:${name.toLowerCase().replace(/\s+/g, ' ')}` : '',
  ];

  return withIdentityLock(lockKeys, async () => {
    const existingByIdentity = await findExistingCandidateByIdentity({
      organizationId: dbOrgId,
      email: normEmail,
      phone: phoneRaw || null,
      name,
    });

    const existingByCode = requestedCode
      ? await prisma.candidate
          .findFirst({
            where: {
              organizationId: buildOrgFilter(dbOrgId),
              candidateCode: requestedCode,
            },
            include: {
              applications: true,
              evaluations: { orderBy: { createdAt: 'desc' }, take: 5 },
              skills: true,
              experiences: true,
              education: true,
            },
          })
          .catch(() => null)
      : null;

    const isSameIntendedCandidate = (cand: any): boolean => {
      if (!cand) return false;
      const emailConflict = Boolean(normEmail && cand.normalizedEmail && cand.normalizedEmail !== normEmail);
      const phoneConflict = Boolean(normPhone && cand.normalizedPhone && cand.normalizedPhone !== normPhone);
      if (emailConflict || phoneConflict) return false;

      if (normEmail && cand.normalizedEmail && cand.normalizedEmail === normEmail) return true;
      if (normPhone && cand.normalizedPhone && cand.normalizedPhone === normPhone) return true;
      if (
        isMultiWordValidName(name) &&
        !cand.deletedAt &&
        !cand.normalizedEmail &&
        !cand.normalizedPhone &&
        String(cand.name || '').trim().toLowerCase() === name.toLowerCase()
      ) {
        return true;
      }
      if (requestedCode && cand.candidateCode === requestedCode && !cand.deletedAt) {
        return String(cand.name || '').trim().toLowerCase() === name.toLowerCase();
      }
      return false;
    };

    const matchedExisting =
      (existingByCode && isSameIntendedCandidate(existingByCode) ? existingByCode : null) ||
      (existingByIdentity && isSameIntendedCandidate(existingByIdentity) ? existingByIdentity : null);

    if (matchedExisting) {
      const preservedCode =
        matchedExisting.candidateCode ||
        (existingByCode ? await generateNextCandidateCode(dbOrgId) : requestedCode || (await generateNextCandidateCode(dbOrgId)));

      if (duplicateMode === 'SKIP') {
        return {
          outcome: 'SKIPPED',
          candidate: matchedExisting,
          candidateCode: preservedCode,
        };
      }

      const mergedEmail = matchedExisting.email || normEmail;
      const mergedPhone = matchedExisting.phone || (phoneRaw || null);
      const updatedCanonicalKey = buildCandidateCanonicalKey({
        id: matchedExisting.id,
        email: mergedEmail,
        phone: mergedPhone,
        fileHash: matchedExisting.file_hash || null,
      });

      await prisma.candidate.update({
        where: { id: matchedExisting.id },
        data: {
          ...(matchedExisting.deletedAt ? { deletedAt: null, deletedById: null, deleteReason: null } : {}),
          ...(!matchedExisting.candidateCode ? { candidateCode: preservedCode } : {}),
          ...(name && (!matchedExisting.name || matchedExisting.name === 'Unknown Candidate') ? { name } : {}),
          ...(mergedEmail && !matchedExisting.email ? { email: mergedEmail, normalizedEmail: normalizeEmailNullable(mergedEmail) } : {}),
          ...(mergedPhone && !matchedExisting.phone ? { phone: mergedPhone, normalizedPhone: normalizePhoneNullable(mergedPhone) } : {}),
          canonicalKey: updatedCanonicalKey,
          location: matchedExisting.location || location,
          total_experience: matchedExisting.total_experience || totalExperience,
          relevant_experience: matchedExisting.relevant_experience || relevantExperience,
          current_title: matchedExisting.current_title || currentTitle,
          current_company: matchedExisting.current_company || currentCompany,
          currentCtc: matchedExisting.currentCtc || currentCtc,
          expectedCtc: matchedExisting.expectedCtc || expectedCtc,
          noticePeriod: matchedExisting.noticePeriod || noticePeriod,
          noticePeriodDays: matchedExisting.noticePeriodDays ?? noticePeriodDays,
          linkedinUrl: matchedExisting.linkedinUrl || linkedinUrl,
          summary: matchedExisting.summary || summary,
        },
      });

      if (skills.length > 0) {
        const mergedSkills = Array.from(
          new Set([
            ...(Array.isArray(matchedExisting.skills)
              ? matchedExisting.skills.map((s: any) => String(s?.skill || '').trim()).filter(Boolean)
              : []),
            ...skills,
          ])
        );
        await syncCandidateChildRelations(matchedExisting.id, { skills: mergedSkills });
      }

      if (targetJobId) {
        const existingPair = await prisma.candidateApplication
          .findUnique({
            where: { job_id_candidate_id: { job_id: targetJobId, candidate_id: matchedExisting.id } },
            select: { id: true, applicationCode: true },
          })
          .catch(() => null);
        if (!existingPair) {
          const appCode = await generateNextApplicationCode(dbOrgId);
          const app = await prisma.candidateApplication.create({
            data: {
              applicationCode: appCode,
              organizationId: dbOrgId,
              job_id: targetJobId,
              candidate_id: matchedExisting.id,
              stage: 'SCREENING',
              currentStage: ApplicationStage.SCREENING,
              assignedRecruiterId: userId,
              source,
              status: 'active',
            },
          });
          await recordApplicationEvent({
            organizationId: dbOrgId,
            applicationId: app.id,
            candidateId: matchedExisting.id,
            jobId: targetJobId,
            eventType: 'APPLICATION_CREATED',
            toStage: ApplicationStage.SCREENING,
            title: 'Existing candidate updated and linked to requisition',
            actorId: userId,
            actorName: input.actorName || input.actorEmail || null,
            actorRole: input.actorRole || null,
            eventKey: `app_created:${app.id}`,
          });
        }
      }

      if (initialNote) {
        await prisma.candidateNote.create({
          data: {
            organizationId: dbOrgId,
            candidateId: matchedExisting.id,
            jobId: targetJobId,
            note: initialNote,
            category: 'GENERAL',
            authorId: userId,
            authorName: input.actorName || input.actorEmail || 'Recruiter',
            authorEmail: input.actorEmail || null,
          },
        });
      }

      const refreshedFull = await prisma.candidate.findUnique({
        where: { id: matchedExisting.id },
        include: {
          user: { select: { id: true, name: true, email: true } },
          skills: { select: { skill: true } },
          experiences: true,
          education: true,
          applications: { include: { job: { select: { id: true, position: true, client: true } } } },
          evaluations: true,
        },
      });

      return {
        outcome: 'UPDATED',
        candidate: refreshedFull || matchedExisting,
        candidateCode: preservedCode,
      };
    }

    const candidateId = crypto.randomUUID();
    const candidateCode =
      requestedCode && !existingByCode ? requestedCode : await generateNextCandidateCode(dbOrgId);
    const canonicalKey = buildCandidateCanonicalKey({
      id: candidateId,
      email: normEmail,
      phone: normPhone,
    });
    const rawText =
      String(input.rawText || '').trim() ||
      buildSyntheticRawText({
        name,
        currentTitle,
        currentCompany,
        totalExperience,
        location,
        skills,
        summary,
        currentCtc,
        expectedCtc,
        noticePeriod,
      });

    const created = await createCandidateWithUniqueCode({
      organizationId: dbOrgId,
      preferredCode: candidateCode,
      candidateData: {
        id: candidateId,
        organizationId: dbOrgId,
        job_id: targetJobId,
        name,
        email: normEmail,
        normalizedEmail: normEmail,
        phone: phoneRaw || null,
        normalizedPhone: normPhone,
        canonicalKey,
        location,
        total_experience: totalExperience,
        relevant_experience: relevantExperience,
        current_title: currentTitle,
        current_company: currentCompany,
        currentCtc,
        expectedCtc,
        noticePeriod,
        noticePeriodDays,
        linkedinUrl,
        summary,
        source,
        raw_text: rawText,
        parsing_status: ParsingStatus.PARSED,
        processing_stage: 'completed',
        created_by: userId,
      },
    });
    const finalCandidateCode = created.candidateCode || candidateCode;

    if (skills.length > 0) {
      await syncCandidateChildRelations(created.id, { skills });
    }

    if (targetJobId) {
      const appCode = await generateNextApplicationCode(dbOrgId);
      const app = await prisma.candidateApplication.create({
        data: {
          applicationCode: appCode,
          organizationId: dbOrgId,
          job_id: targetJobId,
          candidate_id: created.id,
          stage: 'SCREENING',
          currentStage: ApplicationStage.SCREENING,
          assignedRecruiterId: userId,
          source,
          status: 'active',
        },
      });
      await recordApplicationEvent({
        organizationId: dbOrgId,
        applicationId: app.id,
        candidateId: created.id,
        jobId: targetJobId,
        eventType: 'APPLICATION_CREATED',
        toStage: ApplicationStage.SCREENING,
        title: 'Candidate added and linked to requisition',
        actorId: userId,
        actorName: input.actorName || input.actorEmail || null,
        actorRole: input.actorRole || null,
        eventKey: `app_created:${app.id}`,
      });
    }

    if (initialNote) {
      await prisma.candidateNote.create({
        data: {
          organizationId: dbOrgId,
          candidateId: created.id,
          jobId: targetJobId,
          note: initialNote,
          category: 'GENERAL',
          authorId: userId,
          authorName: input.actorName || input.actorEmail || 'Recruiter',
          authorEmail: input.actorEmail || null,
        },
      });
    }

    if (input.recordPerCandidateLog !== false) {
      await recordActivityLog({
        organizationId: dbOrgId,
        actorId: userId,
        actorEmail: input.actorEmail || null,
        actorRole: input.actorRole || null,
        action: 'CANDIDATE_CREATED_MANUALLY',
        entityType: 'Candidate',
        entityId: created.id,
        summary: `Created candidate ${finalCandidateCode} (${name})`,
        previousValue: null,
        newValue: {
          candidateCode: finalCandidateCode,
          name,
          email: normEmail,
          phone: phoneRaw || null,
          location,
          source,
          targetJobId,
        },
        changes: { source, targetJobId, skillsCount: skills.length },
      });
    }

    const fullCandidate = await prisma.candidate.findUnique({
      where: { id: created.id },
      include: {
        user: { select: { id: true, name: true, email: true } },
        skills: { select: { skill: true } },
        experiences: true,
        education: true,
        applications: { include: { job: { select: { id: true, position: true, client: true } } } },
        evaluations: true,
      },
    });

    return {
      outcome: 'CREATED',
      candidate: fullCandidate || created,
      candidateCode: finalCandidateCode,
    };
  });
}

/**
 * POST /api/candidates
 * Manually creates a permanent candidate profile in Candidate Database, optionally linking & evaluating against a job.
 */
export const createCandidateManually = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const callerOrg = req.user?.organizationId || 'org-tasknera';
    const userId = req.user?.userId || req.user?.id || '';
    if (!isUuid(userId)) {
      res.status(401).json({ error: 'Authenticated user account required' });
      return;
    }

    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (name.length < 2) {
      res.status(400).json({ error: 'Candidate name is required (minimum 2 characters).' });
      return;
    }

    const emailRaw = String(body.email || '').trim();
    const normEmail = normalizeEmailNullable(emailRaw);
    if (emailRaw && !normEmail) {
      res.status(400).json({ error: 'Please provide a valid email address.' });
      return;
    }

    const phoneRaw = String(body.phone || '').trim();
    const normPhone = normalizePhoneNullable(phoneRaw);
    if (phoneRaw && !normPhone) {
      res.status(400).json({ error: 'Please provide a valid phone number (7–15 digits).' });
      return;
    }

    const dbOrgId = (await resolveAuditOrgId(prisma, callerOrg)) || callerOrg;
    const skills = normalizeSkillsInput(body.skills);
    const totalExperience = String(body.totalExperience || body.experience || '').trim() || null;
    const relevantExperience = String(body.relevantExperience || totalExperience || '').trim() || null;
    const currentTitle = String(body.currentTitle || '').trim() || null;
    const currentCompany = String(body.currentCompany || '').trim() || null;
    const location = String(body.location || '').trim() || null;
    const currentCtc = String(body.currentCtc || '').trim() || null;
    const expectedCtc = String(body.expectedCtc || '').trim() || null;
    const noticePeriod = String(body.noticePeriod || '').trim() || null;
    const noticePeriodDays = parseNoticePeriodDays(body.noticePeriodDays ?? noticePeriod);
    const source = String(body.source || 'manual_entry').trim() || 'manual_entry';
    const summary = String(body.summary || '').trim() || null;
    const linkedinUrl = String(body.linkedinUrl || '').trim() || null;
    const targetJobId = body.jobId && isUuid(String(body.jobId)) ? String(body.jobId) : null;
    const initialNote = String(body.initialNote || body.notes || '').trim();
    const requestedCode = String(body.candidateCode || body.orgCode || body.code || '').trim() || null;

    if (targetJobId) {
      const targetJob = await prisma.job.findUnique({ where: { id: targetJobId }, select: { id: true, organizationId: true } });
      if (!targetJob || (!isSuperAdminUser(req.user) && !isSameOrg(targetJob.organizationId, callerOrg))) {
        res.status(404).json({ error: 'Selected job requisition not found in your organization.' });
        return;
      }
    }

    const result = await upsertManualOrImportedCandidateRecord({
      dbOrgId,
      userId,
      actorName: (req.user as any)?.name || null,
      actorEmail: req.user?.email || null,
      actorRole: req.user?.role || null,
      name,
      emailRaw,
      phoneRaw,
      location,
      currentTitle,
      currentCompany,
      totalExperience,
      relevantExperience,
      currentCtc,
      expectedCtc,
      noticePeriod,
      noticePeriodDays,
      source,
      linkedinUrl,
      summary,
      skills,
      targetJobId,
      requestedCode,
      rawText: body.rawText,
      initialNote,
      duplicateMode: 'UPDATE',
      recordPerCandidateLog: true,
    });

    const mapped = mapDbCandidateToRecord(result.candidate, targetJobId || 'pool');

    if (result.outcome === 'UPDATED') {
      res.status(200).json({
        success: true,
        updatedExisting: true,
        message: `Updated existing candidate profile (${result.candidateCode}).`,
        candidate: mapped,
      });
      return;
    }

    // Run AI evaluation automatically if linked to a job and requested
    if (targetJobId && body.runEvaluation !== false && (result.candidate?.raw_text || '').length >= 25) {
      await evaluateAndEnrichCandidateRecord(mapped, targetJobId, req as any, userId).catch((err) => {
        console.warn('[Manual Candidate Eval Notice]:', err?.message || err);
      });
    }

    res.status(201).json({
      success: true,
      candidate: mapped,
    });
  } catch (err: any) {
    console.error('[Create Candidate Manually Error]:', err);
    if (isPrismaUniqueConstraintError(err, 'org_code') || isPrismaUniqueConstraintError(err, 'candidate_code')) {
      res.status(409).json({
        error: 'Duplicate candidate organization code detected. Please provide a unique candidateCode or leave it blank to auto-generate.',
        code: 'DUPLICATE_CANDIDATE_CODE',
        constraint: getPrismaUniqueConstraintTarget(err),
      });
      return;
    }
    if (isPrismaUniqueConstraintError(err)) {
      res.status(409).json({
        error: 'A candidate profile with the same identity (email, phone, or CV hash) already exists in this organization.',
        code: 'DUPLICATE_CANDIDATE_IDENTITY',
        constraint: getPrismaUniqueConstraintTarget(err),
      });
      return;
    }
    res.status(500).json({ error: err?.message || 'Failed to create candidate profile' });
  }
};

/**
 * GET /api/candidates/:candidateId/profile
 * Returns complete permanent candidate profile, documents, recruiter notes, and cross-job application history.
 */
export const getCandidateProfileFull = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const authorized = await resolveAuthorizedCandidate(candidateId, req, res);
    if (!authorized) return;

    const candFull: any = await prisma.candidate.findUnique({
      where: { id: candidateId },
      include: {
        user: { select: { id: true, name: true, email: true } },
        skills: { select: { id: true, skill: true } },
        experiences: true,
        education: true,
        certifications: true,
        languages: true,
        projects: true,
        applications: {
          orderBy: { updated_at: 'desc' },
          include: {
            job: { select: { id: true, jobCode: true, position: true, client: true, location: true, status: true, work_mode: true } },
            assignedRecruiter: { select: { id: true, name: true, email: true } },
            evaluations: { orderBy: { createdAt: 'desc' }, take: 3 },
            submissions: { orderBy: { submittedAt: 'desc' }, take: 1 },
            clientFeedbacks: { orderBy: { createdAt: 'desc' } },
            offerPlacement: true,
            events: { orderBy: { createdAt: 'desc' }, take: 30 },
          },
        },
        evaluations: {
          orderBy: { createdAt: 'desc' },
          include: {
            job: { select: { id: true, position: true, client: true } },
          },
        },
        documents: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            title: true,
            documentType: true,
            fileName: true,
            mimeType: true,
            fileSize: true,
            uploadedById: true,
            uploadedByName: true,
            createdAt: true,
          },
        },
        notes: {
          orderBy: [{ isPinned: 'desc' }, { createdAt: 'desc' }],
          include: {
            job: { select: { id: true, position: true, client: true } },
          },
        },
      },
    });

    const mapped = mapDbCandidateToRecord(candFull, candFull.job_id || 'pool');
    const orgId = candFull.organizationId || 'org-tasknera';

    const [resumeCheck, activityHistory, legacyDetailLogs] = await Promise.all([
      loadResumeBinary(candFull.id, candFull.file_hash, candFull.resume_file_url).catch(() => null),
      prisma.activityLog.findMany({
        where: {
          organizationId: buildOrgFilter(orgId),
          entityId: candFull.id,
        },
        orderBy: { createdAt: 'desc' },
        take: 40,
      }).catch(() => []),
      prisma.auditLog.findMany({
        where: {
          targetType: 'CANDIDATE_SUBMISSION_DETAILS',
          targetId: { startsWith: candFull.id },
        },
        select: { details: true },
      }).catch(() => []),
    ]);

    const legacyDetailFiles: any[] = [];
    for (const row of legacyDetailLogs) {
      const det: any = row.details || {};
      if (Array.isArray(det.files)) {
        for (const f of det.files) {
          legacyDetailFiles.push({
            id: f.id,
            detailId: det.id,
            title: f.fileName,
            documentType: 'SUBMISSION_ATTACHMENT',
            fileName: f.fileName,
            mimeType: f.mimeType || 'application/octet-stream',
            fileSize: f.fileSize || 0,
            uploadedByName: f.uploadedByName || 'Recruiter',
            createdAt: f.uploadedAt || det.updatedAt,
            isLegacyDetailFile: true,
          });
        }
      }
    }

    const canViewPii = await userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII');
    const sanitizedCandidate = sanitizeCandidateForCaller(
      {
        ...mapped,
        candidateCode: candFull.candidateCode || null,
        currentCtc: candFull.currentCtc || null,
        expectedCtc: candFull.expectedCtc || null,
        noticePeriod: candFull.noticePeriod || null,
        noticePeriodDays: candFull.noticePeriodDays ?? null,
        linkedinUrl: candFull.linkedinUrl || null,
        isBlacklisted: Boolean(candFull.isBlacklisted),
        hasOriginalCvBinary: Boolean(resumeCheck?.buffer),
        originalCvFileName: resumeCheck?.fileName || candFull.resume_file_url || null,
      },
      canViewPii
    );

    res.json({
      success: true,
      candidate: sanitizedCandidate,
      applications: (candFull.applications || []).filter((a: any) => !a.deletedAt),
      evaluations: candFull.evaluations || [],
      documents: [...(candFull.documents || []), ...legacyDetailFiles],
      notes: candFull.notes || [],
      activityHistory,
    });
  } catch (err: any) {
    console.error('[Get Candidate Profile Error]:', err);
    res.status(500).json({ error: 'Failed to load candidate profile' });
  }
};

/**
 * PATCH/PUT /api/candidates/:candidateId
 * Edits permanent candidate details while enforcing unique email/phone per organization.
 */
export const updateCandidateProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const existing = await resolveAuthorizedCandidate(candidateId, req, res);
    if (!existing) return;

    const body = req.body || {};
    const orgId = existing.organizationId || req.user?.organizationId || 'org-tasknera';
    const orgFilter = buildOrgFilter(orgId);

    const nextEmailRaw = body.email !== undefined ? String(body.email || '').trim() : existing.email;
    const normEmail = normalizeEmailNullable(nextEmailRaw);
    if (body.email !== undefined && nextEmailRaw && !normEmail) {
      res.status(400).json({ error: 'Invalid email address format.' });
      return;
    }

    const nextPhoneRaw = body.phone !== undefined ? String(body.phone || '').trim() : existing.phone;
    const normPhone = normalizePhoneNullable(nextPhoneRaw);
    if (body.phone !== undefined && nextPhoneRaw && !normPhone) {
      res.status(400).json({ error: 'Invalid phone number (7–15 digits required).' });
      return;
    }

    // Conflict check against OTHER candidates in the same organization
    if (normEmail) {
      const emailDup = await prisma.candidate.findFirst({
        where: { id: { not: candidateId }, organizationId: orgFilter, normalizedEmail: normEmail },
        select: { id: true, name: true, candidateCode: true },
      });
      if (emailDup) {
        res.status(409).json({
          error: `Email already belongs to another candidate (${emailDup.candidateCode || emailDup.name || emailDup.id}).`,
        });
        return;
      }
    }
    if (normPhone) {
      const phoneDup = await prisma.candidate.findFirst({
        where: { id: { not: candidateId }, organizationId: orgFilter, normalizedPhone: normPhone },
        select: { id: true, name: true, candidateCode: true },
      });
      if (phoneDup) {
        res.status(409).json({
          error: `Phone number already belongs to another candidate (${phoneDup.candidateCode || phoneDup.name || phoneDup.id}).`,
        });
        return;
      }
    }

    const nextName = body.name !== undefined ? String(body.name || '').trim() : existing.name;
    if (body.name !== undefined && (!nextName || nextName.length < 2)) {
      res.status(400).json({ error: 'Candidate name must be at least 2 characters.' });
      return;
    }

    const noticePeriod = body.noticePeriod !== undefined
      ? (String(body.noticePeriod || '').trim() || null)
      : existing.noticePeriod;
    const noticePeriodDays = body.noticePeriodDays !== undefined || body.noticePeriod !== undefined
      ? parseNoticePeriodDays(body.noticePeriodDays ?? noticePeriod)
      : existing.noticePeriodDays;

    const canonicalKey = buildCandidateCanonicalKey({
      id: candidateId,
      email: normEmail,
      phone: normPhone,
      fileHash: existing.file_hash,
    });

    const candidateCode = existing.candidateCode || await generateNextCandidateCode(orgId);

    const updated = await prisma.candidate.update({
      where: { id: candidateId },
      data: {
        candidateCode,
        name: nextName,
        email: normEmail,
        normalizedEmail: normEmail,
        phone: nextPhoneRaw || null,
        normalizedPhone: normPhone,
        canonicalKey,
        location: body.location !== undefined ? (String(body.location || '').trim() || null) : existing.location,
        total_experience: body.totalExperience !== undefined ? (String(body.totalExperience || '').trim() || null) : existing.total_experience,
        relevant_experience: body.relevantExperience !== undefined ? (String(body.relevantExperience || '').trim() || null) : existing.relevant_experience,
        current_title: body.currentTitle !== undefined ? (String(body.currentTitle || '').trim() || null) : existing.current_title,
        current_company: body.currentCompany !== undefined ? (String(body.currentCompany || '').trim() || null) : existing.current_company,
        currentCtc: body.currentCtc !== undefined ? (String(body.currentCtc || '').trim() || null) : existing.currentCtc,
        expectedCtc: body.expectedCtc !== undefined ? (String(body.expectedCtc || '').trim() || null) : existing.expectedCtc,
        noticePeriod,
        noticePeriodDays,
        source: body.source !== undefined ? (String(body.source || '').trim() || 'manual_entry') : existing.source,
        summary: body.summary !== undefined ? (String(body.summary || '').trim() || null) : existing.summary,
        linkedinUrl: body.linkedinUrl !== undefined ? (String(body.linkedinUrl || '').trim() || null) : existing.linkedinUrl,
        isBlacklisted: body.isBlacklisted !== undefined ? Boolean(body.isBlacklisted) : existing.isBlacklisted,
      },
    });

    if (body.skills !== undefined) {
      const cleanSkills = normalizeSkillsInput(body.skills);
      await prisma.candidateSkill.deleteMany({ where: { candidate_id: candidateId } }).catch(() => null);
      if (cleanSkills.length > 0) {
        await prisma.candidateSkill.createMany({
          data: cleanSkills.map((skill) => ({ candidate_id: candidateId, skill })),
        }).catch(() => null);
      }
    }

    const diff = computeRecordDiff(
      {
        name: existing.name,
        email: existing.email,
        phone: existing.phone,
        location: existing.location,
        total_experience: existing.total_experience,
        relevant_experience: existing.relevant_experience,
        current_title: existing.current_title,
        current_company: existing.current_company,
        currentCtc: existing.currentCtc,
        expectedCtc: existing.expectedCtc,
        noticePeriod: existing.noticePeriod,
        source: existing.source,
        linkedinUrl: existing.linkedinUrl,
        isBlacklisted: existing.isBlacklisted,
      },
      {
        name: updated.name,
        email: updated.email,
        phone: updated.phone,
        location: updated.location,
        total_experience: updated.total_experience,
        relevant_experience: updated.relevant_experience,
        current_title: updated.current_title,
        current_company: updated.current_company,
        currentCtc: updated.currentCtc,
        expectedCtc: updated.expectedCtc,
        noticePeriod: updated.noticePeriod,
        source: updated.source,
        linkedinUrl: updated.linkedinUrl,
        isBlacklisted: updated.isBlacklisted,
      }
    );

    await recordActivityLog({
      organizationId: (await resolveAuditOrgId(prisma, orgId)) || orgId,
      actorId: isUuid(req.user?.userId) ? req.user?.userId : null,
      actorEmail: req.user?.email || null,
      actorRole: req.user?.role || null,
      action: 'CANDIDATE_UPDATED',
      entityType: 'Candidate',
      entityId: candidateId,
      summary: `Updated candidate profile ${candidateCode} (${updated.name})`,
      previousValue: diff.previousValue,
      newValue: diff.newValue,
      changes: { updatedFields: Object.keys(body || {}) },
    });

    const refreshed = await prisma.candidate.findUnique({
      where: { id: candidateId },
      include: {
        user: { select: { id: true, name: true, email: true } },
        skills: { select: { skill: true } },
        experiences: true,
        education: true,
        applications: { include: { job: { select: { id: true, position: true, client: true } } } },
        evaluations: true,
      },
    });

    const canViewPii = await userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII');
    res.json({
      success: true,
      candidate: sanitizeCandidateForCaller(
        mapDbCandidateToRecord(refreshed || updated, updated.job_id || 'pool'),
        canViewPii
      ),
    });
  } catch (err: any) {
    console.error('[Update Candidate Profile Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to update candidate profile' });
  }
};

/**
 * POST /api/candidates/:candidateId/documents
 */
export const uploadCandidateDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const candidate = await resolveAuthorizedCandidate(candidateId, req, res);
    if (!candidate) return;

    const files = (Array.isArray(req.files) ? req.files : req.file ? [req.file] : []) as Express.Multer.File[];
    if (files.length === 0) {
      res.status(400).json({ error: 'Please select a document file to upload.' });
      return;
    }

    const orgId = candidate.organizationId || req.user?.organizationId || 'org-tasknera';
    const validOrgId = (await resolveAuditOrgId(prisma, orgId)) || orgId;
    const uploaderId = isUuid(req.user?.userId) ? req.user?.userId : null;
    const uploaderName = (req.user as any)?.name || req.user?.email || 'Recruiter';
    const documentType = String(req.body?.documentType || 'OTHER').toUpperCase().trim();
    const customTitle = String(req.body?.title || '').trim();

    const createdDocs: any[] = [];
    for (const f of files) {
      const fileHash = crypto.createHash('sha256').update(f.buffer).digest('hex');
      const doc = await prisma.candidateDocument.create({
        data: {
          organizationId: validOrgId,
          candidateId,
          title: customTitle || f.originalname || 'Candidate Document',
          documentType,
          fileName: f.originalname || 'document.pdf',
          mimeType: f.mimetype || 'application/octet-stream',
          fileSize: f.size || f.buffer.length,
          fileHash,
          dataBase64: f.buffer.toString('base64'),
          uploadedById: uploaderId,
          uploadedByName: uploaderName,
        },
        select: {
          id: true,
          title: true,
          documentType: true,
          fileName: true,
          mimeType: true,
          fileSize: true,
          uploadedById: true,
          uploadedByName: true,
          createdAt: true,
        },
      });
      createdDocs.push(doc);
    }

    await recordActivityLog({
      organizationId: validOrgId,
      actorId: uploaderId,
      actorEmail: req.user?.email || null,
      actorRole: req.user?.role || null,
      action: 'CANDIDATE_DOCUMENT_UPLOADED',
      entityType: 'CANDIDATE',
      entityId: candidateId,
      summary: `Uploaded ${createdDocs.length} document(s) for ${candidate.name || candidateId}`,
      changes: { documentIds: createdDocs.map((d) => d.id), documentType },
    });

    res.status(201).json({ success: true, documents: createdDocs });
  } catch (err: any) {
    console.error('[Upload Candidate Document Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to upload candidate document' });
  }
};

/**
 * GET /api/candidates/:candidateId/documents/:docId
 */
export const downloadCandidateDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const docId = String(req.params.docId || '');
    const candidate = await resolveAuthorizedCandidate(candidateId, req, res);
    if (!candidate) return;

    const doc = await prisma.candidateDocument.findFirst({
      where: { id: docId, candidateId },
    });
    if (!doc || !doc.dataBase64) {
      res.status(404).json({ error: 'Candidate document not found' });
      return;
    }

    const buf = Buffer.from(doc.dataBase64, 'base64');
    const safeName = String(doc.fileName || 'document').replace(/["\r\n]/g, '_');
    const disposition = req.query.download === '1' ? 'attachment' : 'inline';

    res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
    res.status(200).send(buf);
  } catch (err: any) {
    console.error('[Download Candidate Document Error]:', err);
    res.status(500).json({ error: 'Failed to retrieve candidate document' });
  }
};

/**
 * DELETE /api/candidates/:candidateId/documents/:docId
 */
export const deleteCandidateDocument = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const docId = String(req.params.docId || '');
    const candidate = await resolveAuthorizedCandidate(candidateId, req, res);
    if (!candidate) return;

    const doc = await prisma.candidateDocument.findFirst({
      where: { id: docId, candidateId },
      select: { id: true, fileName: true, organizationId: true },
    });
    if (!doc) {
      res.status(404).json({ error: 'Candidate document not found' });
      return;
    }

    await prisma.candidateDocument.delete({ where: { id: docId } });
    await recordActivityLog({
      organizationId: doc.organizationId,
      actorId: isUuid(req.user?.userId) ? req.user?.userId : null,
      actorEmail: req.user?.email || null,
      actorRole: req.user?.role || null,
      action: 'CANDIDATE_DOCUMENT_DELETED',
      entityType: 'CANDIDATE',
      entityId: candidateId,
      summary: `Deleted document ${doc.fileName}`,
    });

    res.json({ success: true, deletedDocumentId: docId });
  } catch (err: any) {
    console.error('[Delete Candidate Document Error]:', err);
    res.status(500).json({ error: 'Failed to delete candidate document' });
  }
};

/**
 * POST /api/candidates/:candidateId/notes
 */
export const createCandidateNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const candidate = await resolveAuthorizedCandidate(candidateId, req, res);
    if (!candidate) return;

    const noteText = String(req.body?.note || '').trim();
    if (!noteText) {
      res.status(400).json({ error: 'Note text is required.' });
      return;
    }

    const orgId = candidate.organizationId || req.user?.organizationId || 'org-tasknera';
    const validOrgId = (await resolveAuditOrgId(prisma, orgId)) || orgId;
    const authorId = isUuid(req.user?.userId) ? req.user?.userId : null;
    const applicationId = req.body?.applicationId && isUuid(String(req.body.applicationId)) ? String(req.body.applicationId) : null;
    const jobId = req.body?.jobId && isUuid(String(req.body.jobId)) ? String(req.body.jobId) : null;
    const category = String(req.body?.category || 'GENERAL').toUpperCase().trim();
    const isPinned = Boolean(req.body?.isPinned);

    const created = await prisma.candidateNote.create({
      data: {
        organizationId: validOrgId,
        candidateId,
        applicationId,
        jobId,
        note: noteText,
        category,
        isPinned,
        authorId,
        authorName: (req.user as any)?.name || req.user?.email || 'Recruiter',
        authorEmail: req.user?.email || null,
      },
      include: {
        job: { select: { id: true, position: true, client: true } },
      },
    });

    if (applicationId && jobId) {
      await recordApplicationEvent({
        organizationId: validOrgId,
        applicationId,
        candidateId,
        jobId,
        eventType: 'NOTE_ADDED',
        title: `Recruiter note added (${category})`,
        description: noteText.slice(0, 300),
        actorId: authorId,
        actorName: created.authorName,
        actorRole: req.user?.role || null,
      });
    }

    await recordActivityLog({
      organizationId: validOrgId,
      actorId: authorId,
      actorEmail: req.user?.email || null,
      actorRole: req.user?.role || null,
      action: 'CANDIDATE_NOTE_ADDED',
      entityType: 'CANDIDATE',
      entityId: candidateId,
      summary: `Added ${category} note for ${candidate.name || candidateId}`,
    });

    res.status(201).json({ success: true, note: created });
  } catch (err: any) {
    console.error('[Create Candidate Note Error]:', err);
    res.status(500).json({ error: 'Failed to save recruiter note' });
  }
};

/**
 * PATCH /api/candidates/:candidateId/notes/:noteId
 */
export const updateCandidateNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const noteId = String(req.params.noteId || '');
    const candidate = await resolveAuthorizedCandidate(candidateId, req, res);
    if (!candidate) return;

    const existingNote = await prisma.candidateNote.findFirst({ where: { id: noteId, candidateId } });
    if (!existingNote) {
      res.status(404).json({ error: 'Recruiter note not found' });
      return;
    }

    const nextText = req.body?.note !== undefined ? String(req.body.note || '').trim() : existingNote.note;
    if (!nextText) {
      res.status(400).json({ error: 'Note text cannot be empty' });
      return;
    }

    const updated = await prisma.candidateNote.update({
      where: { id: noteId },
      data: {
        note: nextText,
        category: req.body?.category ? String(req.body.category).toUpperCase().trim() : existingNote.category,
        isPinned: req.body?.isPinned !== undefined ? Boolean(req.body.isPinned) : existingNote.isPinned,
      },
      include: {
        job: { select: { id: true, position: true, client: true } },
      },
    });

    res.json({ success: true, note: updated });
  } catch (err: any) {
    console.error('[Update Candidate Note Error]:', err);
    res.status(500).json({ error: 'Failed to update recruiter note' });
  }
};

/**
 * DELETE /api/candidates/:candidateId/notes/:noteId
 */
export const deleteCandidateNote = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const noteId = String(req.params.noteId || '');
    const candidate = await resolveAuthorizedCandidate(candidateId, req, res);
    if (!candidate) return;

    const deleted = await prisma.candidateNote.deleteMany({ where: { id: noteId, candidateId } });
    if (deleted.count === 0) {
      res.status(404).json({ error: 'Recruiter note not found' });
      return;
    }

    res.json({ success: true, deletedNoteId: noteId });
  } catch (err: any) {
    console.error('[Delete Candidate Note Error]:', err);
    res.status(500).json({ error: 'Failed to delete recruiter note' });
  }
};

// ── Excel / CSV Direct Import Matching Candidate Form Fields ────────────────────

const EXCEL_HEADER_ALIASES: Record<string, string[]> = {
  name: ['full name', 'fullname', 'candidate name', 'name', 'applicant name', 'candidate'],
  email: ['email address', 'email', 'email id', 'emailid', 'e mail', 'mail'],
  phone: ['phone number', 'phone', 'mobile', 'mobile number', 'contact', 'contact number', 'whatsapp'],
  location: ['location', 'city', 'current location', 'preferred location', 'address'],
  currentTitle: ['current title role', 'current title', 'title', 'role', 'current role', 'designation', 'position applied'],
  currentCompany: ['current company', 'company', 'organization', 'current employer', 'employer'],
  totalExperience: ['total experience', 'total exp', 'experience', 'exp', 'years of experience'],
  relevantExperience: ['relevant experience', 'relevant exp', 'rel exp'],
  currentCtc: ['current ctc', 'ctc', 'present ctc', 'current salary', 'cctc'],
  expectedCtc: ['expected ctc', 'ectc', 'expected salary'],
  noticePeriod: ['notice period', 'notice', 'np', 'availability'],
  source: ['source', 'candidate source', 'channel'],
  skills: ['skills comma separated', 'skills', 'key skills', 'technical skills', 'primary skills'],
  linkedinUrl: ['linkedin url', 'linkedin', 'linkedin profile', 'profile url'],
  jobRef: ['link to job requisition optional', 'job code optional', 'job code', 'job id', 'requisition', 'job title'],
  candidateCode: ['candidate code', 'candidate id', 'code'],
};

function normalizeExcelHeader(header: string): string {
  return String(header || '')
    .toLowerCase()
    .replace(/[*():_/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildHeaderLookupMap(headers: string[]): Record<string, string> {
  const fieldToCol: Record<string, string> = {};
  for (const col of headers) {
    const norm = normalizeExcelHeader(col);
    if (!norm) continue;
    for (const [field, aliases] of Object.entries(EXCEL_HEADER_ALIASES)) {
      if (fieldToCol[field]) continue;
      if (aliases.includes(norm) || aliases.some((a) => norm === a)) {
        fieldToCol[field] = col;
      }
    }
  }
  return fieldToCol;
}

function mapSpreadsheetSource(rawSource: string, fallbackSource: string): string {
  const s = String(rawSource || '').trim().toLowerCase();
  if (!s) return fallbackSource || 'excel_import';
  if (s.includes('naukri')) return 'naukri';
  if (s.includes('linkedin')) return 'linkedin';
  if (s.includes('referral')) return 'referral';
  if (s.includes('job board') || s.includes('indeed') || s.includes('foundit')) return 'job_board';
  if (s.includes('career') || s.includes('portal')) return 'career_portal';
  if (s.includes('vendor') || s.includes('agency')) return 'vendor';
  if (s.includes('resume')) return 'resume_upload';
  if (s.includes('manual')) return 'manual_entry';
  return s.replace(/\s+/g, '_');
}

/**
 * GET /api/candidates/import-excel/template
 * Downloads a ready-to-use .xlsx template containing all form fields from the Add Candidate modal.
 */
export const downloadCandidateImportTemplate = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const sampleRows = [
      {
        'Full Name *': 'Ananya Sharma',
        'Email Address': 'ananya.sharma@example.com',
        'Phone Number': '+91 9876543210',
        'Location': 'Bengaluru',
        'Current Title / Role': 'Senior Java Developer',
        'Current Company': 'Acme Corp',
        'Total Experience': '4.5 years',
        'Relevant Experience': '3 years',
        'Current CTC': '8.5 LPA',
        'Expected CTC': '12 LPA',
        'Notice Period': '30 days',
        'Source': 'Manual Entry',
        'Skills (comma-separated)': 'Java, Spring Boot, Microservices, MongoDB, AWS',
        'LinkedIn URL': 'https://linkedin.com/in/ananya-sharma',
        'Job Code (Optional)': '',
      },
    ];

    const worksheet = XLSX.utils.json_to_sheet(sampleRows);
    worksheet['!cols'] = [
      { wch: 22 }, // Full Name
      { wch: 28 }, // Email
      { wch: 18 }, // Phone
      { wch: 18 }, // Location
      { wch: 24 }, // Current Title
      { wch: 20 }, // Current Company
      { wch: 16 }, // Total Experience
      { wch: 18 }, // Relevant Experience
      { wch: 14 }, // Current CTC
      { wch: 14 }, // Expected CTC
      { wch: 16 }, // Notice Period
      { wch: 15 }, // Source
      { wch: 36 }, // Skills
      { wch: 32 }, // LinkedIn URL
      { wch: 18 }, // Job Code
    ];

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Candidates');
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="candidate_import_template.xlsx"');
    res.setHeader('Content-Length', String(buffer.length));
    res.status(200).send(buffer);
  } catch (err: any) {
    console.error('[Candidate Import Template Error]:', err);
    res.status(500).json({ error: 'Failed to generate Excel import template' });
  }
};

/**
 * POST /api/candidates/import-excel
 * Directly parses an uploaded Excel/CSV sheet matching the Add Candidate form fields,
 * previews validation/duplicates (`dryRun=true`), or imports all valid candidates (`dryRun=false`).
 */
export const importCandidatesFromExcel = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const callerOrg = req.user?.organizationId || 'org-tasknera';
    const userId = req.user?.userId || req.user?.id || '';
    if (!isUuid(userId)) {
      res.status(401).json({ error: 'Authenticated user account required' });
      return;
    }

    const dbOrgId = (await resolveAuditOrgId(prisma, callerOrg)) || callerOrg;
    const isDryRun = ['true', '1', 'yes'].includes(
      String(req.body?.dryRun ?? req.query?.dryRun ?? '').trim().toLowerCase()
    );
    const defaultJobId =
      req.body?.defaultJobId && isUuid(String(req.body.defaultJobId))
        ? String(req.body.defaultJobId)
        : null;
    const defaultSource = String(req.body?.defaultSource || 'excel_import').trim() || 'excel_import';
    const duplicateMode: 'UPDATE' | 'SKIP' =
      String(req.body?.duplicateMode || 'UPDATE').trim().toUpperCase() === 'SKIP' ? 'SKIP' : 'UPDATE';

    let rawRecords: Record<string, any>[] = [];
    let fileName = 'candidate_import.xlsx';

    if (req.file?.buffer) {
      fileName = req.file.originalname || fileName;
      const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
      const firstSheetName = workbook.SheetNames?.[0];
      if (!firstSheetName) {
        res.status(400).json({ error: 'The uploaded Excel file has no sheets.' });
        return;
      }
      const sheet = workbook.Sheets[firstSheetName];
      rawRecords = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, {
        defval: '',
        raw: false,
      });
    } else if (Array.isArray(req.body?.rows)) {
      rawRecords = req.body.rows;
    } else {
      res.status(400).json({ error: 'Please upload an Excel (.xlsx, .xls) or CSV (.csv) file.' });
      return;
    }

    const nonEmptyRows = rawRecords.filter((row) =>
      Object.values(row || {}).some((v) => String(v ?? '').trim() !== '')
    );
    if (nonEmptyRows.length === 0) {
      res.status(400).json({ error: 'No candidate rows found in the uploaded sheet.' });
      return;
    }
    if (nonEmptyRows.length > 1000) {
      res.status(400).json({ error: 'Maximum 1,000 candidate rows per Excel import batch.' });
      return;
    }

    const detectedHeaders = Array.from(
      new Set(nonEmptyRows.flatMap((r) => Object.keys(r || {})))
    );
    const headerMap = buildHeaderLookupMap(detectedHeaders);

    // Preload org jobs to resolve Job Code / Job Title / Job ID column cleanly
    const orgJobs = await prisma.job
      .findMany({
        where: {
          organizationId: buildOrgFilter(dbOrgId),
          AND: [ACTIVE_RECORD_FILTER],
        },
        select: { id: true, jobCode: true, position: true, client: true },
      })
      .catch(() => []);

    const jobById = new Map<string, any>();
    const jobByCode = new Map<string, any>();
    const jobByTitle = new Map<string, any>();
    for (const j of orgJobs) {
      jobById.set(j.id, j);
      if (j.jobCode) jobByCode.set(String(j.jobCode).trim().toLowerCase(), j);
      if (j.position) jobByTitle.set(String(j.position).trim().toLowerCase(), j);
    }

    if (defaultJobId && !jobById.has(defaultJobId) && !isSuperAdminUser(req.user)) {
      res.status(404).json({ error: 'Selected default job requisition not found in your organization.' });
      return;
    }

    const getCell = (row: Record<string, any>, field: string): string => {
      const col = headerMap[field];
      if (col && row[col] !== undefined && row[col] !== null) {
        return String(row[col]).trim();
      }
      if (row[field] !== undefined && row[field] !== null) {
        return String(row[field]).trim();
      }
      return '';
    };

    const parsedRows = nonEmptyRows.map((row, idx) => {
      const rowNumber = idx + 2; // 1-based Excel row with header at row 1
      const name = getCell(row, 'name');
      const emailRaw = getCell(row, 'email');
      const phoneRaw = getCell(row, 'phone');
      const normEmail = normalizeEmailNullable(emailRaw);
      const normPhone = normalizePhoneNullable(phoneRaw);
      const jobRef = getCell(row, 'jobRef');

      let resolvedJobId: string | null = defaultJobId;
      let resolvedJobLabel: string | null = defaultJobId ? jobById.get(defaultJobId)?.position || null : null;
      if (jobRef) {
        const lowerRef = jobRef.toLowerCase();
        const foundJob =
          (isUuid(jobRef) ? jobById.get(jobRef) : null) ||
          jobByCode.get(lowerRef) ||
          jobByTitle.get(lowerRef);
        if (foundJob) {
          resolvedJobId = foundJob.id;
          resolvedJobLabel = foundJob.jobCode ? `[${foundJob.jobCode}] ${foundJob.position}` : foundJob.position;
        }
      }

      const errors: string[] = [];
      if (name.length < 2) errors.push('Missing Full Name');
      if (emailRaw && !normEmail) errors.push(`Invalid email "${emailRaw}"`);
      if (phoneRaw && !normPhone) errors.push(`Invalid phone "${phoneRaw}"`);

      return {
        rowNumber,
        name,
        emailRaw,
        normEmail,
        phoneRaw,
        normPhone,
        location: getCell(row, 'location') || null,
        currentTitle: getCell(row, 'currentTitle') || null,
        currentCompany: getCell(row, 'currentCompany') || null,
        totalExperience: getCell(row, 'totalExperience') || null,
        relevantExperience: getCell(row, 'relevantExperience') || null,
        currentCtc: getCell(row, 'currentCtc') || null,
        expectedCtc: getCell(row, 'expectedCtc') || null,
        noticePeriod: getCell(row, 'noticePeriod') || null,
        source: mapSpreadsheetSource(getCell(row, 'source'), defaultSource),
        skills: normalizeSkillsInput(getCell(row, 'skills')),
        linkedinUrl: getCell(row, 'linkedinUrl') || null,
        requestedCode: getCell(row, 'candidateCode') || null,
        targetJobId: resolvedJobId,
        targetJobLabel: resolvedJobLabel,
        errors,
      };
    });

    if (isDryRun) {
      const seenSheetKeys = new Set<string>();
      const previewRows: any[] = [];
      let readyToCreate = 0;
      let existingMatches = 0;
      let invalidRows = 0;

      for (const r of parsedRows) {
        let status: 'READY' | 'EXISTING_MATCH' | 'SHEET_DUPLICATE' | 'INVALID' = 'READY';
        let matchedCandidateCode: string | null = null;
        let note = '';

        if (r.errors.length > 0) {
          status = 'INVALID';
          invalidRows += 1;
          note = r.errors.join('; ');
        } else {
          const sheetKey = r.normEmail
            ? `em:${r.normEmail}`
            : r.normPhone
            ? `ph:${r.normPhone}`
            : '';
          if (sheetKey && seenSheetKeys.has(sheetKey)) {
            status = 'SHEET_DUPLICATE';
            existingMatches += 1;
            note = 'Duplicate within uploaded sheet';
          } else {
            if (sheetKey) seenSheetKeys.add(sheetKey);
            const existing = await findExistingCandidateByIdentity({
              organizationId: dbOrgId,
              email: r.normEmail,
              phone: r.phoneRaw || null,
              name: r.name,
            });
            if (existing) {
              status = 'EXISTING_MATCH';
              existingMatches += 1;
              matchedCandidateCode = existing.candidateCode || null;
              note =
                duplicateMode === 'SKIP'
                  ? `Matches ${matchedCandidateCode || existing.name} — will skip`
                  : `Matches ${matchedCandidateCode || existing.name} — will update/link`;
            } else {
              readyToCreate += 1;
            }
          }
        }

        previewRows.push({
          rowNumber: r.rowNumber,
          name: r.name,
          email: r.normEmail || r.emailRaw || null,
          phone: r.phoneRaw || null,
          location: r.location,
          currentTitle: r.currentTitle,
          currentCompany: r.currentCompany,
          totalExperience: r.totalExperience,
          relevantExperience: r.relevantExperience || r.totalExperience,
          currentCtc: r.currentCtc,
          expectedCtc: r.expectedCtc,
          noticePeriod: r.noticePeriod,
          source: r.source,
          skills: r.skills,
          linkedinUrl: r.linkedinUrl,
          targetJobLabel: r.targetJobLabel,
          status,
          matchedCandidateCode,
          note,
        });
      }

      res.status(200).json({
        success: true,
        dryRun: true,
        fileName,
        detectedHeaders,
        mappedFields: Object.keys(headerMap),
        summary: {
          totalRows: parsedRows.length,
          readyToCreate,
          existingMatches,
          invalidRows,
        },
        rows: previewRows,
      });
      return;
    }

    // Live import
    const results: any[] = [];
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;

    for (const r of parsedRows) {
      if (r.errors.length > 0) {
        errorCount += 1;
        results.push({
          rowNumber: r.rowNumber,
          name: r.name || `Row ${r.rowNumber}`,
          status: 'ERROR',
          error: r.errors.join('; '),
        });
        continue;
      }

      try {
        const upserted = await upsertManualOrImportedCandidateRecord({
          dbOrgId,
          userId,
          actorName: (req.user as any)?.name || null,
          actorEmail: req.user?.email || null,
          actorRole: req.user?.role || null,
          name: r.name,
          emailRaw: r.emailRaw,
          phoneRaw: r.phoneRaw,
          location: r.location,
          currentTitle: r.currentTitle,
          currentCompany: r.currentCompany,
          totalExperience: r.totalExperience,
          relevantExperience: r.relevantExperience,
          currentCtc: r.currentCtc,
          expectedCtc: r.expectedCtc,
          noticePeriod: r.noticePeriod,
          source: r.source,
          linkedinUrl: r.linkedinUrl,
          skills: r.skills,
          targetJobId: r.targetJobId,
          requestedCode: r.requestedCode,
          duplicateMode,
          recordPerCandidateLog: false,
        });

        if (upserted.outcome === 'CREATED') createdCount += 1;
        else if (upserted.outcome === 'UPDATED') updatedCount += 1;
        else skippedCount += 1;

        results.push({
          rowNumber: r.rowNumber,
          name: r.name,
          status: upserted.outcome,
          candidateId: upserted.candidate?.id,
          candidateCode: upserted.candidateCode,
        });
      } catch (rowErr: any) {
        errorCount += 1;
        results.push({
          rowNumber: r.rowNumber,
          name: r.name || `Row ${r.rowNumber}`,
          status: 'ERROR',
          error: rowErr?.message || 'Failed to import row',
        });
      }
    }

    await recordActivityLog({
      organizationId: dbOrgId,
      actorId: userId,
      actorEmail: req.user?.email || null,
      actorRole: req.user?.role || null,
      action: 'CANDIDATES_EXCEL_IMPORTED',
      entityType: 'Candidate',
      entityId: null,
      summary: `Imported ${createdCount} new, ${updatedCount} updated, ${skippedCount} skipped from ${fileName}`,
      newValue: { fileName, totalRows: parsedRows.length, createdCount, updatedCount, skippedCount, errorCount },
    }).catch(() => null);

    res.status(200).json({
      success: true,
      dryRun: false,
      fileName,
      summary: {
        totalRows: parsedRows.length,
        createdCount,
        updatedCount,
        skippedCount,
        errorCount,
      },
      results,
    });
  } catch (err: any) {
    console.error('[Import Candidates Excel Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to import candidates from Excel' });
  }
};
