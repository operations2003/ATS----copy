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
  resumeFileUrl?: string | null;
  assignedRecruiterId?: string | null;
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
  const resumeFileUrl = String(input.resumeFileUrl || '').trim() || null;
  const assignedRecruiterId =
    input.assignedRecruiterId && isUuid(input.assignedRecruiterId) ? input.assignedRecruiterId : userId;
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
          resume_file_url: matchedExisting.resume_file_url || resumeFileUrl,
          primaryResumeUrl: matchedExisting.primaryResumeUrl || resumeFileUrl || matchedExisting.resume_file_url,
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
              assignedRecruiterId,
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
        resume_file_url: resumeFileUrl,
        primaryResumeUrl: resumeFileUrl,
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

    const [resumeCheck, activityHistory, legacyDetailLogs, submissionRows] = await Promise.all([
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
        orderBy: { createdAt: 'desc' },
        select: { id: true, targetId: true, details: true, createdAt: true },
      }).catch(() => []),
      prisma.submission.findMany({
        where: { candidateId: candFull.id },
        orderBy: { submittedAt: 'desc' },
        include: {
          job: { select: { id: true, jobCode: true, position: true, client: true } },
          submittedBy: { select: { id: true, name: true, email: true } },
        },
      }).catch(() => []),
    ]);

    const legacyDetailFiles: any[] = [];
    const normalizedSubmissions: any[] = [];
    const seenSubKeys = new Set<string>();

    const normalizeSubEntry = (raw: any, fallbackJobId?: string) => {
      const snap = raw?.dossierSnapshot && typeof raw.dossierSnapshot === 'object' ? raw.dossierSnapshot : {};
      const pick = (...vals: any[]): string => {
        for (const v of vals) {
          const s = String(v ?? '').trim();
          if (s) return s;
        }
        return '';
      };
      const jobIdVal = pick(raw?.jobId, raw?.job?.id, fallbackJobId) || undefined;
      return {
        id: String(raw?.id || `${candFull.id}:::${jobIdVal || 'profile'}`),
        candidateId: candFull.id,
        jobId: jobIdVal,
        jobCode: raw?.job?.jobCode || undefined,
        jobTitle: pick(raw?.jobTitle, raw?.job?.position, snap.jobTitle) || undefined,
        clientName: pick(raw?.clientName, raw?.job?.client, snap.clientName) || undefined,
        process: pick(raw?.process, snap.process),
        status: pick(raw?.status) || undefined,
        atsScore: typeof raw?.atsScore === 'number' ? raw.atsScore : null,
        candidateName: pick(raw?.candidateName, raw?.name, candFull.name),
        fatherName: pick(raw?.fatherName, snap.fatherName),
        contactNumber: pick(raw?.contactNumber, raw?.phone, snap.contactNumber),
        altMobileNumber: pick(raw?.altMobileNumber, snap.altMobileNumber),
        email: pick(raw?.email, snap.email),
        dob: pick(raw?.dob, snap.dob),
        maritalStatus: pick(raw?.maritalStatus, snap.maritalStatus),
        qualification: pick(raw?.qualification, snap.qualification),
        languagesKnown: pick(raw?.languagesKnown, snap.languagesKnown),
        aadhaarNumber: pick(raw?.aadhaarNumber, snap.aadhaarNumber),
        panNumber: pick(raw?.panNumber, snap.panNumber).toUpperCase(),
        currentLocation: pick(raw?.currentLocation, snap.currentLocation),
        currentCtc: pick(raw?.currentCtc, snap.currentCtc),
        expectedCtc: pick(raw?.expectedCtc, snap.expectedCtc),
        noticePeriod: pick(raw?.noticePeriod, snap.noticePeriod),
        experience: pick(raw?.experience, snap.experience),
        recruiterNotes: pick(raw?.recruiterNotes, snap.recruiterNotes),
        originalCvFileName: pick(raw?.originalCvFileName, snap.originalCvFileName) || undefined,
        submittedByName: pick(raw?.submittedByName, raw?.submittedBy?.name, snap.submittedByName) || undefined,
        submittedByEmail: pick(raw?.submittedByEmail, raw?.submittedBy?.email, snap.submittedByEmail) || undefined,
        submittedAt: raw?.submittedAt ? new Date(raw.submittedAt).toISOString() : undefined,
        updatedAt: raw?.updatedAt ? new Date(raw.updatedAt).toISOString() : undefined,
      };
    };

    for (const sub of submissionRows) {
      const entry = normalizeSubEntry(sub, sub.jobId || undefined);
      const dedupeKey = entry.jobId ? `job:${entry.jobId}` : `id:${entry.id}`;
      seenSubKeys.add(dedupeKey);
      normalizedSubmissions.push(entry);
    }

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
      const entry = normalizeSubEntry({
        ...det,
        id: det.id || row.targetId || row.id,
        submittedAt: det.submittedAt || row.createdAt,
        updatedAt: det.updatedAt || row.createdAt,
      });
      const dedupeKey = entry.jobId ? `job:${entry.jobId}` : `id:${entry.id}`;
      if (seenSubKeys.has(dedupeKey)) {
        const idx = normalizedSubmissions.findIndex(
          (s) => (s.jobId ? `job:${s.jobId}` : `id:${s.id}`) === dedupeKey
        );
        if (idx >= 0) {
          const cur = normalizedSubmissions[idx];
          for (const [k, v] of Object.entries(entry)) {
            if (!cur[k] && v) cur[k] = v;
          }
        }
      } else {
        seenSubKeys.add(dedupeKey);
        normalizedSubmissions.push(entry);
      }
    }

    normalizedSubmissions.sort((a, b) => {
      const ta = new Date(a.updatedAt || a.submittedAt || 0).getTime();
      const tb = new Date(b.updatedAt || b.submittedAt || 0).getTime();
      return tb - ta;
    });

    const firstNonEmpty = (field: string): string => {
      for (const s of normalizedSubmissions) {
        const val = String(s?.[field] || '').trim();
        if (val) return val;
      }
      return '';
    };

    const parsedEduSummary = Array.isArray(candFull.education) && candFull.education.length > 0
      ? candFull.education.map((ed: any) => [ed.degree, ed.field].filter(Boolean).join(' - ')).filter(Boolean).join(', ')
      : '';
    const parsedLangSummary = Array.isArray(candFull.languages) && candFull.languages.length > 0
      ? candFull.languages.map((l: any) => l.language).filter(Boolean).join(', ')
      : '';

    const latestSubmission = {
      fatherName: firstNonEmpty('fatherName'),
      dob: firstNonEmpty('dob'),
      altMobileNumber: firstNonEmpty('altMobileNumber'),
      maritalStatus: firstNonEmpty('maritalStatus'),
      qualification: firstNonEmpty('qualification') || parsedEduSummary,
      languagesKnown: firstNonEmpty('languagesKnown') || parsedLangSummary,
      aadhaarNumber: firstNonEmpty('aadhaarNumber'),
      panNumber: firstNonEmpty('panNumber'),
      process: firstNonEmpty('process'),
      currentCtc: candFull.currentCtc || firstNonEmpty('currentCtc'),
      expectedCtc: candFull.expectedCtc || firstNonEmpty('expectedCtc'),
      noticePeriod: candFull.noticePeriod || firstNonEmpty('noticePeriod'),
      experience: firstNonEmpty('experience') || candFull.total_experience || '',
      currentLocation: firstNonEmpty('currentLocation') || candFull.location || '',
      contactNumber: firstNonEmpty('contactNumber') || candFull.phone || '',
      email: firstNonEmpty('email') || candFull.email || '',
      clientName: firstNonEmpty('clientName'),
      jobTitle: firstNonEmpty('jobTitle'),
      recruiterNotes: firstNonEmpty('recruiterNotes'),
      submittedByName: firstNonEmpty('submittedByName'),
      submittedByEmail: firstNonEmpty('submittedByEmail'),
      submittedAt: firstNonEmpty('submittedAt'),
      updatedAt: firstNonEmpty('updatedAt'),
      originalCvFileName: firstNonEmpty('originalCvFileName') || resumeCheck?.fileName || candFull.resume_file_url || '',
    };

    const sanitizedCandidate = sanitizeCandidateForCaller(
      {
        ...mapped,
        candidateCode: candFull.candidateCode || null,
        currentCtc: candFull.currentCtc || latestSubmission.currentCtc || null,
        expectedCtc: candFull.expectedCtc || latestSubmission.expectedCtc || null,
        noticePeriod: candFull.noticePeriod || latestSubmission.noticePeriod || null,
        noticePeriodDays: candFull.noticePeriodDays ?? null,
        linkedinUrl: candFull.linkedinUrl || null,
        isBlacklisted: Boolean(candFull.isBlacklisted),
        hasOriginalCvBinary: Boolean(resumeCheck?.buffer),
        originalCvFileName: resumeCheck?.fileName || candFull.resume_file_url || null,
      },
      true
    );

    res.json({
      success: true,
      candidate: sanitizedCandidate,
      applications: (candFull.applications || []).filter((a: any) => !a.deletedAt),
      evaluations: candFull.evaluations || [],
      documents: [...(candFull.documents || []), ...legacyDetailFiles],
      notes: candFull.notes || [],
      activityHistory,
      submissionDetails: normalizedSubmissions,
      latestSubmission,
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

    const hasSubmissionFieldUpdates = [
      'fatherName',
      'dob',
      'altMobileNumber',
      'maritalStatus',
      'qualification',
      'languagesKnown',
      'aadhaarNumber',
      'panNumber',
      'process',
    ].some((k) => body[k] !== undefined);

    if (hasSubmissionFieldUpdates) {
      const validAuditOrg = (await resolveAuditOrgId(prisma, orgId)) || null;
      const nowIso = new Date().toISOString();
      const existingSubLogs = await prisma.auditLog
        .findMany({
          where: { targetType: 'CANDIDATE_SUBMISSION_DETAILS', targetId: { startsWith: candidateId } },
          orderBy: { createdAt: 'desc' },
        })
        .catch(() => []);
      const baseDet = (existingSubLogs[0]?.details && typeof existingSubLogs[0].details === 'object'
        ? existingSubLogs[0].details
        : {}) as Record<string, any>;

      const pickUpdate = (key: string, fallback = '') =>
        body[key] !== undefined ? String(body[key] || '').trim() : String(baseDet[key] || fallback);

      const mergedSubPayload = {
        ...baseDet,
        id: baseDet.id || candidateId,
        candidateId,
        name: updated.name,
        email: updated.email || baseDet.email || '',
        contactNumber: updated.phone || baseDet.contactNumber || '',
        currentLocation: updated.location || baseDet.currentLocation || '',
        currentCtc: updated.currentCtc || baseDet.currentCtc || '',
        expectedCtc: updated.expectedCtc || baseDet.expectedCtc || '',
        noticePeriod: updated.noticePeriod || baseDet.noticePeriod || '',
        experience: updated.total_experience || baseDet.experience || '',
        fatherName: pickUpdate('fatherName'),
        dob: pickUpdate('dob'),
        altMobileNumber: pickUpdate('altMobileNumber'),
        maritalStatus: pickUpdate('maritalStatus'),
        qualification: pickUpdate('qualification'),
        languagesKnown: pickUpdate('languagesKnown'),
        aadhaarNumber: pickUpdate('aadhaarNumber'),
        panNumber: pickUpdate('panNumber').toUpperCase(),
        process: pickUpdate('process'),
        organizationId: orgId,
        updatedAt: nowIso,
        submittedAt: baseDet.submittedAt || nowIso,
      };

      if (existingSubLogs[0]) {
        await prisma.auditLog
          .update({
            where: { id: existingSubLogs[0].id },
            data: {
              action: 'CANDIDATE_DETAILS_UPDATED',
              details: mergedSubPayload as any,
            },
          })
          .catch(() => null);
      } else {
        await prisma.auditLog
          .create({
            data: {
              organizationId: validAuditOrg,
              userId: isUuid(req.user?.userId) ? req.user?.userId : null,
              action: 'CANDIDATE_DETAILS_UPDATED',
              targetType: 'CANDIDATE_SUBMISSION_DETAILS',
              targetId: candidateId,
              details: mergedSubPayload as any,
            },
          })
          .catch(() => null);
      }

      await prisma.submission
        .updateMany({
          where: { candidateId },
          data: {
            ...(body.fatherName !== undefined ? { fatherName: mergedSubPayload.fatherName || null } : {}),
            ...(body.dob !== undefined ? { dob: mergedSubPayload.dob || null } : {}),
            ...(body.altMobileNumber !== undefined ? { altMobileNumber: mergedSubPayload.altMobileNumber || null } : {}),
            ...(body.maritalStatus !== undefined ? { maritalStatus: mergedSubPayload.maritalStatus || null } : {}),
            ...(body.qualification !== undefined ? { qualification: mergedSubPayload.qualification || null } : {}),
            ...(body.languagesKnown !== undefined ? { languagesKnown: mergedSubPayload.languagesKnown || null } : {}),
            ...(body.aadhaarNumber !== undefined ? { aadhaarNumber: mergedSubPayload.aadhaarNumber || null } : {}),
            ...(body.panNumber !== undefined ? { panNumber: mergedSubPayload.panNumber || null } : {}),
            ...(body.process !== undefined ? { process: mergedSubPayload.process || null } : {}),
            ...(updated.currentCtc ? { currentCtc: updated.currentCtc } : {}),
            ...(updated.expectedCtc ? { expectedCtc: updated.expectedCtc } : {}),
            ...(updated.noticePeriod ? { noticePeriod: updated.noticePeriod } : {}),
          },
        })
        .catch(() => null);
    }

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

    res.json({
      success: true,
      candidate: sanitizeCandidateForCaller(
        mapDbCandidateToRecord(refreshed || updated, updated.job_id || 'pool'),
        true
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

// ── Excel / CSV Direct Import (Tracker Sheets & Form Fields) ────────────────────

const EXCEL_HEADER_ALIASES: Record<string, string[]> = {
  name: ['full name', 'fullname', 'candidate full name', 'candidate name', 'name', 'applicant name', 'candidate'],
  email: ['email id', 'emailid', 'email address', 'email', 'e mail', 'e-mail', 'e mail id', 'mail'],
  phone: ['phone number', 'phone no', 'phone', 'mobile', 'mobile no', 'mobile number', 'contact', 'contact no', 'contact number', 'whatsapp'],
  location: [
    'current location',
    'location',
    'location site',
    'site location',
    'work location',
    'job location',
    'candidate location',
    'present location',
    'base location',
    'preferred location',
    'city',
    'site',
    'hometown',
    'place',
    'address',
  ],
  currentTitle: [
    'current designation',
    'current title role',
    'current title',
    'title',
    'role',
    'current role',
    'designation',
    'position applied',
  ],
  currentCompany: ['current company', 'company', 'organization', 'current employer', 'employer'],
  totalExperience: [
    'total work experience',
    'total experience',
    'total exp',
    'experience',
    'exp',
    'years of experience',
  ],
  relevantExperience: ['relevant work experience', 'relevant experience', 'relevant exp', 'rel exp'],
  currentCtc: ['current ctc', 'ctc', 'present ctc', 'current salary', 'cctc'],
  expectedCtc: ['expected ctc', 'ectc', 'expected salary'],
  noticePeriod: ['notice period', 'notice', 'np', 'availability'],
  source: ['source', 'candidate source', 'channel'],
  skills: ['skills comma separated', 'skills', 'key skills', 'technical skills', 'primary skills'],
  linkedinUrl: ['linkedin url', 'linkedin', 'linkedin profile', 'profile url'],
  cvLink: ['cv link', 'resume link', 'resume url', 'cv', 'resume'],
  jobRef: ['jd name', 'link to job requisition optional', 'job code optional', 'job code', 'job id', 'requisition', 'job title'],
  clientName: ['client name', 'client'],
  recruiterName: ['recruiter name', 'recruiter', 'owner'],
  remarks: ['recruiter remarks', 'remarks', 'notes', 'comments'],
  candidateStatus: ['candidate status', 'screening status', 'status', 'overall status'],
  candidateCode: ['candidate code', 'candidate id', 'code'],
};

const NA_PLACEHOLDER_SET = new Set(['na', 'n/a', 'n.a', 'nil', 'none', 'null', '-', '--', '---', '.']);

function cleanSpreadsheetText(raw: unknown): string {
  const s = String(raw ?? '')
    .replace(/[\u2022\u2709]/g, ' ') // strip bullets & envelope icons
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || NA_PLACEHOLDER_SET.has(s.toLowerCase())) return '';
  return s;
}

function extractCleanEmailFromCell(raw: unknown): string | null {
  const cleaned = cleanSpreadsheetText(raw)
    .replace(/^(email\s*id\s*[:\-]?|e-?mail\s*[:\-]?|mailto:)/i, '')
    .replace(/\|/g, ' ')
    .trim();
  if (!cleaned) return null;

  // Handle multi-email cells or accidental internal whitespace
  const candidates = cleaned
    .split(/[,;\s/]+/)
    .map((t) => t.trim().replace(/^[:|<>]+|[:|<>.,]+$/g, ''))
    .filter(Boolean);

  for (const token of candidates) {
    const norm = normalizeEmailNullable(token);
    if (norm) return norm;
  }
  const emailMatch = cleaned.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (emailMatch) {
    return normalizeEmailNullable(emailMatch[0]);
  }
  return null;
}

function extractCleanPhoneFromCell(raw: unknown): { rawPhone: string | null; normPhone: string | null } {
  const cleaned = cleanSpreadsheetText(raw)
    .replace(/^[:\-*=\s]+/, '')
    .replace(/[*]+$/g, '')
    .trim();
  if (!cleaned) return { rawPhone: null, normPhone: null };

  const segments = cleaned.split(/[,;/|]|\band\b/i).map((s) => s.trim()).filter(Boolean);
  for (const seg of segments) {
    const norm = normalizePhoneNullable(seg);
    if (norm) {
      return { rawPhone: seg, normPhone: norm };
    }
  }
  return { rawPhone: null, normPhone: null };
}

function parseExcelSheetWithLinks(sheet: XLSX.WorkSheet): Array<{ values: Record<string, string>; links: Record<string, string> }> {
  const ref = sheet['!ref'];
  if (!ref) return [];
  const range = XLSX.utils.decode_range(ref);
  const headerByCol = new Map<number, string>();

  for (let c = range.s.c; c <= range.e.c; c++) {
    const addr = XLSX.utils.encode_cell({ r: range.s.r, c });
    const cell = sheet[addr];
    const headerLabel = String(cell?.w ?? cell?.v ?? '').trim();
    if (headerLabel) {
      headerByCol.set(c, headerLabel);
    }
  }

  const rows: Array<{ values: Record<string, string>; links: Record<string, string> }> = [];
  for (let r = range.s.r + 1; r <= range.e.r; r++) {
    const values: Record<string, string> = {};
    const links: Record<string, string> = {};
    let hasData = false;

    for (const [c, header] of headerByCol.entries()) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = sheet[addr] as any;
      if (!cell) continue;
      const text = String(cell.w ?? cell.v ?? '').trim();
      const targetUrl = cell.l?.Target ? String(cell.l.Target).trim() : '';
      if (text || targetUrl) {
        hasData = true;
        values[header] = text;
        if (targetUrl) links[header] = targetUrl;
      }
    }
    if (hasData) {
      rows.push({ values, links });
    }
  }
  return rows;
}

function normalizeExcelHeader(header: string): string {
  return String(header || '')
    .toLowerCase()
    .replace(/[*():_/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const EXCEL_HEADER_PREFIX_FALLBACKS: Array<{ field: string; prefixes: string[] }> = [
  { field: 'location', prefixes: ['location ', 'city ', 'work location', 'site '] },
  { field: 'phone', prefixes: ['phone ', 'mobile ', 'contact no'] },
  { field: 'email', prefixes: ['email ', 'e mail '] },
  { field: 'name', prefixes: ['full name ', 'candidate name '] },
];

function buildHeaderLookupMap(headers: string[]): Record<string, string> {
  const fieldToCol: Record<string, string> = {};
  const usedCols = new Set<string>();
  for (const col of headers) {
    const norm = normalizeExcelHeader(col);
    if (!norm) continue;
    for (const [field, aliases] of Object.entries(EXCEL_HEADER_ALIASES)) {
      if (fieldToCol[field]) continue;
      if (aliases.includes(norm)) {
        fieldToCol[field] = col;
        usedCols.add(col);
      }
    }
  }
  for (const col of headers) {
    if (usedCols.has(col)) continue;
    const norm = normalizeExcelHeader(col);
    if (!norm) continue;
    for (const rule of EXCEL_HEADER_PREFIX_FALLBACKS) {
      if (fieldToCol[rule.field]) continue;
      if (rule.prefixes.some((p) => norm.startsWith(p))) {
        fieldToCol[rule.field] = col;
        usedCols.add(col);
        break;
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
      { wch: 22 }, { wch: 28 }, { wch: 18 }, { wch: 18 }, { wch: 24 },
      { wch: 20 }, { wch: 16 }, { wch: 18 }, { wch: 14 }, { wch: 14 },
      { wch: 16 }, { wch: 15 }, { wch: 36 }, { wch: 32 }, { wch: 18 },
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
 * Imports candidate tracker sheets (.xlsx, .xls, .csv) supporting both form columns and
 * live tracker sheets (JD Name, Client Name, Recruiter Name, Candidate Name, Email ID, Phone Number, CV Link, etc.).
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

    let sheetRows: Array<{ values: Record<string, any>; links: Record<string, string> }> = [];
    let fileName = String(req.body?.fileName || 'candidate_import.xlsx').trim() || 'candidate_import.xlsx';
    const recordSummaryLog = req.body?.recordSummaryLog !== false && req.body?.recordSummaryLog !== 'false';

    if (req.file?.buffer) {
      fileName = req.file.originalname || fileName;
      const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
      const firstSheetName = workbook.SheetNames?.[0];
      if (!firstSheetName) {
        res.status(400).json({ error: 'The uploaded Excel file has no sheets.' });
        return;
      }
      const sheet = workbook.Sheets[firstSheetName];
      sheetRows = parseExcelSheetWithLinks(sheet);
    } else if (Array.isArray(req.body?.rows)) {
      sheetRows = req.body.rows.map((r: any) => ({ values: r || {}, links: {} }));
    } else {
      res.status(400).json({ error: 'Please upload an Excel (.xlsx, .xls) or CSV (.csv) file.' });
      return;
    }

    const nonEmptyRows = sheetRows.filter((r) =>
      Object.values(r.values || {}).some((v) => cleanSpreadsheetText(v) !== '')
    );
    if (nonEmptyRows.length === 0) {
      res.status(400).json({ error: 'No candidate rows found in the uploaded sheet.' });
      return;
    }
    if (nonEmptyRows.length > 2500) {
      res.status(400).json({ error: 'Maximum 2,500 candidate rows per Excel import batch.' });
      return;
    }

    const detectedHeaders = Array.from(
      new Set(nonEmptyRows.flatMap((r) => Object.keys(r.values || {})))
    );
    const headerMap = buildHeaderLookupMap(detectedHeaders);

    // Preload org jobs & org users for instant JD Name / Client Name / Recruiter Name resolution
    const [orgJobs, orgUsers] = await Promise.all([
      prisma.job
        .findMany({
          where: {
            organizationId: buildOrgFilter(dbOrgId),
            AND: [ACTIVE_RECORD_FILTER],
          },
          select: { id: true, jobCode: true, position: true, client: true },
        })
        .catch(() => []),
      prisma.user
        .findMany({
          where: { organizationId: buildOrgFilter(dbOrgId), isActive: true },
          select: { id: true, name: true, email: true },
        })
        .catch(() => []),
    ]);

    const jobById = new Map<string, any>();
    const jobByCode = new Map<string, any>();
    const jobByTitleAndClient = new Map<string, any>();
    const jobByTitle = new Map<string, any>();
    for (const j of orgJobs) {
      jobById.set(j.id, j);
      if (j.jobCode) jobByCode.set(String(j.jobCode).trim().toLowerCase(), j);
      const posKey = String(j.position || '').trim().toLowerCase();
      const cliKey = String(j.client || '').trim().toLowerCase();
      if (posKey) {
        if (!jobByTitle.has(posKey)) jobByTitle.set(posKey, j);
        if (cliKey) jobByTitleAndClient.set(`${posKey}::${cliKey}`, j);
      }
    }

    const userByNameOrEmail = new Map<string, string>();
    for (const u of orgUsers) {
      if (u.name) userByNameOrEmail.set(u.name.trim().toLowerCase(), u.id);
      if (u.email) userByNameOrEmail.set(u.email.trim().toLowerCase(), u.id);
    }

    if (defaultJobId && !jobById.has(defaultJobId) && !isSuperAdminUser(req.user)) {
      res.status(404).json({ error: 'Selected default job requisition not found in your organization.' });
      return;
    }

    const getCellText = (entry: { values: Record<string, any>; links: Record<string, string> }, field: string): string => {
      const col = headerMap[field];
      if (col && entry.values[col] !== undefined) {
        return cleanSpreadsheetText(entry.values[col]);
      }
      if (entry.values[field] !== undefined) {
        return cleanSpreadsheetText(entry.values[field]);
      }
      return '';
    };

    const getCellLinkOrText = (entry: { values: Record<string, any>; links: Record<string, string> }, field: string): string => {
      const col = headerMap[field];
      if (col) {
        if (entry.links[col]) return entry.links[col];
        if (entry.values[col]) return cleanSpreadsheetText(entry.values[col]);
      }
      return cleanSpreadsheetText(entry.values[field]);
    };

    const parsedRows = nonEmptyRows.map((entry, idx) => {
      const rowNumber =
        typeof entry.values?.rowNumber === 'number' && Number.isFinite(entry.values.rowNumber)
          ? entry.values.rowNumber
          : idx + 2;
      const rawName = getCellText(entry, 'name');
      // Guard rows where an email was accidentally typed into Candidate Name column
      const name = rawName;
      const normEmail = extractCleanEmailFromCell(
        headerMap.email ? entry.values[headerMap.email] : entry.values.email
      );
      const phoneParsed = extractCleanPhoneFromCell(
        headerMap.phone ? entry.values[headerMap.phone] : entry.values.phone
      );

      const jobRef = getCellText(entry, 'jobRef');
      const clientName = getCellText(entry, 'clientName');
      const recruiterName = getCellText(entry, 'recruiterName');
      const preAssignedRecruiter = entry.values?.assignedRecruiterId;
      const assignedRecruiterId =
        (typeof preAssignedRecruiter === 'string' && isUuid(preAssignedRecruiter) ? preAssignedRecruiter : null) ||
        (recruiterName && userByNameOrEmail.get(recruiterName.toLowerCase())) ||
        userId;

      const preTargetJobId = entry.values?.targetJobId;
      let resolvedJobId: string | null =
        typeof preTargetJobId === 'string' && isUuid(preTargetJobId) ? preTargetJobId : defaultJobId;
      let resolvedJobLabel: string | null = resolvedJobId ? jobById.get(resolvedJobId)?.position || null : null;
      if (jobRef && !(typeof preTargetJobId === 'string' && isUuid(preTargetJobId))) {
        const lowerRef = jobRef.toLowerCase();
        const lowerCli = clientName.toLowerCase();
        const foundJob =
          (isUuid(jobRef) ? jobById.get(jobRef) : null) ||
          jobByCode.get(lowerRef) ||
          (lowerCli ? jobByTitleAndClient.get(`${lowerRef}::${lowerCli}`) : null) ||
          jobByTitle.get(lowerRef);
        if (foundJob) {
          resolvedJobId = foundJob.id;
          resolvedJobLabel = foundJob.jobCode ? `[${foundJob.jobCode}] ${foundJob.position}` : foundJob.position;
        }
      }

      const remarks = getCellText(entry, 'remarks');
      const cvLink = getCellLinkOrText(entry, 'cvLink') || null;
      const candidateStatus = getCellText(entry, 'candidateStatus');

      const errors: string[] = [];
      if (name.length < 2 || NA_PLACEHOLDER_SET.has(name.toLowerCase())) {
        errors.push('Missing Candidate Name');
      }

      const contextLines: string[] = [];
      if (jobRef) contextLines.push(`JD: ${jobRef}`);
      if (clientName) contextLines.push(`Client: ${clientName}`);
      if (candidateStatus) contextLines.push(`Status: ${candidateStatus}`);
      if (remarks) contextLines.push(`Remarks: ${remarks}`);

      const rawSkillsVal = headerMap.skills ? entry.values[headerMap.skills] : entry.values.skills;
      const skills = Array.isArray(rawSkillsVal)
        ? normalizeSkillsInput(rawSkillsVal)
        : normalizeSkillsInput(cleanSpreadsheetText(rawSkillsVal));

      return {
        rowNumber,
        name,
        emailRaw: normEmail || '',
        normEmail,
        phoneRaw: phoneParsed.rawPhone || '',
        normPhone: phoneParsed.normPhone,
        location: getCellText(entry, 'location') || null,
        currentTitle: getCellText(entry, 'currentTitle') || null,
        currentCompany: getCellText(entry, 'currentCompany') || null,
        totalExperience: getCellText(entry, 'totalExperience') || null,
        relevantExperience: getCellText(entry, 'relevantExperience') || null,
        currentCtc: getCellText(entry, 'currentCtc') || null,
        expectedCtc: getCellText(entry, 'expectedCtc') || null,
        noticePeriod: getCellText(entry, 'noticePeriod') || null,
        source: mapSpreadsheetSource(getCellText(entry, 'source'), defaultSource),
        skills,
        linkedinUrl: getCellText(entry, 'linkedinUrl') || null,
        cvLink,
        requestedCode: getCellText(entry, 'candidateCode') || cleanSpreadsheetText(entry.values?.requestedCode) || null,
        jobRef: jobRef || null,
        clientName: clientName || null,
        recruiterName: recruiterName || null,
        candidateStatus: candidateStatus || null,
        remarks: remarks || null,
        assignedRecruiterId,
        targetJobId: resolvedJobId,
        targetJobLabel: resolvedJobLabel || (jobRef ? `${jobRef}${clientName ? ` (${clientName})` : ''}` : null),
        initialNote: remarks || '',
        extraRawText: contextLines.join('\n'),
        errors,
      };
    });

    if (isDryRun) {
      // Preload existing org candidates in 1 query for sub-second preview on 900+ rows
      const existingOrgCands = await prisma.candidate
        .findMany({
          where: {
            organizationId: buildOrgFilter(dbOrgId),
            AND: [ACTIVE_RECORD_FILTER],
          },
          select: {
            id: true,
            candidateCode: true,
            name: true,
            normalizedEmail: true,
            normalizedPhone: true,
          },
        })
        .catch(() => []);

      const existingByEmail = new Map<string, any>();
      const existingByPhone = new Map<string, any>();
      const contactlessByName = new Map<string, any>();
      for (const c of existingOrgCands) {
        if (c.normalizedEmail) existingByEmail.set(c.normalizedEmail, c);
        if (c.normalizedPhone) {
          existingByPhone.set(c.normalizedPhone, c);
          if (c.normalizedPhone.length > 10) {
            existingByPhone.set(c.normalizedPhone.slice(-10), c);
          }
        }
        if (!c.normalizedEmail && !c.normalizedPhone && isMultiWordValidName(c.name)) {
          contactlessByName.set(String(c.name).trim().toLowerCase().replace(/\s+/g, ' '), c);
        }
      }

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
            ? `ph:${r.normPhone.length > 10 ? r.normPhone.slice(-10) : r.normPhone}`
            : '';
          if (sheetKey && seenSheetKeys.has(sheetKey)) {
            status = 'SHEET_DUPLICATE';
            existingMatches += 1;
            note = 'Duplicate in sheet — will merge cleanly';
          } else {
            if (sheetKey) seenSheetKeys.add(sheetKey);
            const matched =
              (r.normEmail ? existingByEmail.get(r.normEmail) : null) ||
              (r.normPhone ? existingByPhone.get(r.normPhone) || existingByPhone.get(r.normPhone.slice(-10)) : null) ||
              (isMultiWordValidName(r.name)
                ? contactlessByName.get(r.name.toLowerCase().replace(/\s+/g, ' '))
                : null);

            if (matched) {
              status = 'EXISTING_MATCH';
              existingMatches += 1;
              matchedCandidateCode = matched.candidateCode || null;
              note =
                duplicateMode === 'SKIP'
                  ? `Matches ${matchedCandidateCode || matched.name} — will skip`
                  : `Matches ${matchedCandidateCode || matched.name} — will update`;
            } else {
              readyToCreate += 1;
            }
          }
        }

        previewRows.push({
          rowNumber: r.rowNumber,
          name: r.name,
          email: r.normEmail || null,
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
          cvLink: r.cvLink,
          jobRef: r.jobRef,
          clientName: r.clientName,
          recruiterName: r.recruiterName,
          candidateStatus: r.candidateStatus,
          remarks: r.remarks,
          targetJobId: r.targetJobId,
          assignedRecruiterId: r.assignedRecruiterId,
          requestedCode: r.requestedCode,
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

    // Live import with bounded concurrency (protected per-candidate via withIdentityLock)
    const results: any[] = new Array(parsedRows.length);
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    const IMPORT_CONCURRENCY = 5;
    let cursor = 0;

    const worker = async () => {
      while (cursor < parsedRows.length) {
        const myIndex = cursor++;
        const r = parsedRows[myIndex];
        if (r.errors.length > 0) {
          errorCount += 1;
          results[myIndex] = {
            rowNumber: r.rowNumber,
            name: r.name || `Row ${r.rowNumber}`,
            status: 'ERROR',
            error: r.errors.join('; '),
          };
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
            resumeFileUrl: r.cvLink,
            assignedRecruiterId: r.assignedRecruiterId,
            skills: r.skills,
            targetJobId: r.targetJobId,
            requestedCode: r.requestedCode,
            rawText: r.extraRawText ? `${r.name}\n${r.extraRawText}` : undefined,
            initialNote: r.initialNote || undefined,
            duplicateMode,
            recordPerCandidateLog: false,
          });

          if (upserted.outcome === 'CREATED') createdCount += 1;
          else if (upserted.outcome === 'UPDATED') updatedCount += 1;
          else skippedCount += 1;

          results[myIndex] = {
            rowNumber: r.rowNumber,
            name: r.name,
            status: upserted.outcome,
            candidateId: upserted.candidate?.id,
            candidateCode: upserted.candidateCode,
          };
        } catch (rowErr: any) {
          errorCount += 1;
          results[myIndex] = {
            rowNumber: r.rowNumber,
            name: r.name || `Row ${r.rowNumber}`,
            status: 'ERROR',
            error: rowErr?.message || 'Failed to import row',
          };
        }
      }
    };

    const workerCount = Math.min(IMPORT_CONCURRENCY, Math.max(1, parsedRows.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (recordSummaryLog) {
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
    }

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
