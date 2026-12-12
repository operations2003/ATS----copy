import { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import { buildSimplePdfBuffer } from '../utils/pdfFallback';
import prisma from '../config/prisma';
import { extractDocumentTextViaPython, extractDocumentTextLocally, PythonDocumentResponse } from '../services/pythonDocumentClient';
import { extractCvWithGemini, extractCvFromPdfWithGemini } from '../services/geminiCvService';
import { AuthRequest } from '../middleware/authMiddleware';
import {
  extractStructuredCandidateFromText,
  extractCandidateName,
  isInvalidCandidateName,
  cleanFileNameForDisplay,
  CandidateParsedProfile,
  validateCvTextQuality,
  calculateCareerGaps,
  calculateNonOverlappingExperienceMonths,
  formatNumericExperience,
  parseTenureStringToMonthsAndYears
} from '../services/cvParsingService';
import { evaluateCandidateAgainstRequirements, AiScoringFailedError } from '../services/evaluationService';
import { calculateCentralizedATSScore } from '../services/centralizedATSScoringService';
import {
  ProcessingStage,
  decodeUploadedFileName,
  normalizeEmail,
  normalizePhone,
  normalizeResumeFilename,
  withIdentityLock,
  getIdempotentUploadResult,
  saveIdempotentUploadResult,
  persistResumeBinary,
  loadResumeBinary,
  resolveMimeTypeFromFileName,
  updateCandidateProcessingStage,
  resolveOrCreateCandidateInDb,
  syncCandidateChildRelations,
  scanAndCleanupDuplicateCandidates,
  mergeDuplicateCandidateGroupInDb,
} from '../services/candidateLifecycleService';
import { getStandardRequirementsForPosition, EVALUATION_CACHE } from './evaluationController';
import { saveEvaluationWithVersion } from '../services/evaluationHistoryService';
import { getJobFromStoreOrDb, GLOBAL_JOB_STORE } from './jobController';
import { getEffectiveSkills, deduplicateRequirements } from '../utils/requirementUtils';
import { isSameOrg, buildOrgFilter, isUuid } from '../utils/orgUtils';
import { syncCandidateToPipeline } from './workspacePersistenceController';
import {
  getConsumedJdCount,
  isJdAlreadyEvaluated,
  markJdAsConsumed,
} from '../services/organizationService';
import {
  extractCompensationAndNoticeFromText,
  generateNextCandidateCode,
  parseNoticePeriodDays,
} from './candidateDatabaseController';
import {
  getPrismaUniqueConstraintTarget,
  invalidateSequenceCache,
  isPrismaUniqueConstraintError,
} from '../utils/codeGenerator';
import { recordActivityLog } from '../services/activityHistoryService';
import {
  ACTIVE_RECORD_FILTER,
  buildCandidateScopeWhere,
  canAccessCandidateRecord,
  canAccessJobRecord,
  resolveAccessScope,
  sanitizeCandidateForCaller,
  userHasPermission,
} from '../services/rbacService';

export interface CandidateRecord extends CandidateParsedProfile {
  id: string;
  candidateCode?: string;
  jobId: string;
  organizationId?: string;
  fileName: string;
  fileSize: number;
  fileHash?: string;
  uploadedAt: string;
  uploadedBy?: string;
  createdBy?: string;
  recruiterName?: string;
  uploadedByName?: string;
  isDuplicate?: boolean;
  source?: string;
  currentCtc?: string;
  expectedCtc?: string;
  noticePeriod?: string;
  noticePeriodDays?: number | null;
  linkedinUrl?: string;
  isBlacklisted?: boolean;
  applicationsCount?: number;
  applicationsSummary?: Array<{
    applicationId?: string;
    jobId: string;
    jobTitle?: string;
    clientName?: string;
    stage: string;
    currentStage?: string;
    matchScore?: number | null;
  }>;
  matchScore?: number;
  atsScore?: number;
  processingStage?: ProcessingStage;
  evaluationStatus?: 'completed' | 'failed';
  scoringError?: string;
  decision?: string;
  recommendation?: string;
  matchLevel?: string;
  mandatoryCompliance?: string;
  evaluation?: any;
}

// In-memory store for fast state sync and test resilience
export const CANDIDATE_STORE: Map<string, CandidateRecord[]> = new Map();
export const GLOBAL_CANDIDATES: Map<string, CandidateRecord> = new Map(); // Keyed by fileHash or id

// Initial default candidates (empty so only user uploaded CVs are present)
const DEFAULT_INITIAL_CANDIDATES: Record<string, CandidateRecord[]> = {};

// Initialize global store with defaults
for (const [jobId, list] of Object.entries(DEFAULT_INITIAL_CANDIDATES)) {
  CANDIDATE_STORE.set(jobId, [...list]);
  for (const c of list) {
    if (c.fileHash) GLOBAL_CANDIDATES.set(c.fileHash, c);
    GLOBAL_CANDIDATES.set(c.id, c);
  }
}

export const getPoolStorageFile = (): string => {
  const potentialPaths = [
    path.resolve(process.cwd(), 'data', 'candidates_pool.json'),
    path.resolve(process.cwd(), 'backend', 'data', 'candidates_pool.json'),
    path.resolve(__dirname, '..', '..', 'data', 'candidates_pool.json'),
    path.resolve(__dirname, '..', 'data', 'candidates_pool.json'),
  ];
  for (const p of potentialPaths) {
    if (fs.existsSync(p)) return p;
  }
  return path.resolve(process.cwd(), 'data', 'candidates_pool.json');
};

const POOL_STORAGE_FILE = getPoolStorageFile();
const POOL_STORAGE_DIR = path.dirname(POOL_STORAGE_FILE);

export const saveCandidateToPersistentPool = (candidate: CandidateRecord): void => {
  try {
    const targetFile = getPoolStorageFile();
    const targetDir = path.dirname(targetFile);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    let existingList: CandidateRecord[] = [];
    if (fs.existsSync(targetFile)) {
      try {
        const fileContent = fs.readFileSync(targetFile, 'utf-8');
        existingList = JSON.parse(fileContent);
      } catch { }
    }
    const idx = existingList.findIndex(c =>
      c.id === candidate.id ||
      (candidate.fileHash && c.fileHash === candidate.fileHash) ||
      (candidate.email && c.email && candidate.email.includes('@') && c.email.toLowerCase() === candidate.email.toLowerCase() && (c.organizationId || 'org-tasknera') === (candidate.organizationId || 'org-tasknera'))
    );
    if (idx >= 0) {
      existingList[idx] = { ...existingList[idx], ...candidate };
    } else {
      existingList.unshift(candidate);
    }
    fs.writeFileSync(targetFile, JSON.stringify(existingList, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[Pool Persistent File Warning]:', err);
  }
};

export const loadPersistentPool = (targetOrgId?: string): CandidateRecord[] => {
  try {
    const targetFile = getPoolStorageFile();
    if (fs.existsSync(targetFile)) {
      const data = JSON.parse(fs.readFileSync(targetFile, 'utf-8'));
      if (Array.isArray(data)) {
        if (targetOrgId) {
          return data.filter(c => (c.organizationId || 'org-tasknera') === targetOrgId);
        }
        return data;
      }
    }
  } catch (err) {
    console.warn('[Pool Load File Warning]:', err);
  }
  return [];
};

export const deleteCandidateFromPersistentPool = (
  candidateId: string,
  fileHash?: string,
  email?: string,
  fileName?: string,
  additionalIds: string[] = []
): void => {
  try {
    const targetFile = getPoolStorageFile();
    if (fs.existsSync(targetFile)) {
      const existingList: CandidateRecord[] = JSON.parse(fs.readFileSync(targetFile, 'utf-8'));
      const cleanEmail = email && email.includes('@') ? email.toLowerCase().trim() : '';
      const cleanFileName = fileName ? fileName.toLowerCase().trim() : '';
      const filtered = existingList.filter(c => {
        if (c.id === candidateId) return false;
        if (additionalIds && additionalIds.includes(c.id)) return false;
        if (fileHash && c.fileHash && c.fileHash === fileHash) return false;
        if (cleanEmail && c.email && c.email.toLowerCase().trim() === cleanEmail) return false;
        if (cleanFileName && c.fileName && c.fileName.toLowerCase().trim() === cleanFileName) return false;
        return true;
      });
      fs.writeFileSync(targetFile, JSON.stringify(filtered, null, 2), 'utf-8');
    }
  } catch (err) {
    console.warn('[Pool Delete File Warning]:', err);
  }
};

// Initialize pool from persistent storage on startup
try {
  const loadedPool = loadPersistentPool();
  if (loadedPool.length > 0) {
    const poolList = CANDIDATE_STORE.get('pool') || [];
    for (const c of loadedPool) {
      if (!poolList.some(p => p.id === c.id || (p.fileHash && p.fileHash === c.fileHash))) {
        poolList.push(c);
      }
      if (c.fileHash) GLOBAL_CANDIDATES.set(c.fileHash, c);
      GLOBAL_CANDIDATES.set(c.id, c);
    }
    CANDIDATE_STORE.set('pool', poolList);
    console.log(`[Talent Pool] Hydrated ${loadedPool.length} candidate(s) from persistent storage.`);
  }
} catch (hydrateErr) {
  console.warn('[Talent Pool Hydration Warning]:', hydrateErr);
}

export { isInvalidCandidateName, cleanFileNameForDisplay };

const isSameOrgOrInternalTasknera = (orgA?: string | null, orgB?: string | null): boolean => {
  const a = orgA || 'org-tasknera';
  const b = orgB || 'org-tasknera';
  if (a === b) return true;
  const internalSet = new Set(['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c']);
  return internalSet.has(a) && internalSet.has(b);
};

const ensureInitialHiringActivity = async (
  jobId: string,
  candidateId: string,
  organizationId: string,
  user?: AuthRequest['user']
): Promise<void> => {
  const isUuid = (v?: string | null) => Boolean(v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v));
  if (!isUuid(jobId) || !isUuid(candidateId)) return;
  try {
    const existing = await prisma.candidateHiringActivity.findFirst({
      where: { jobId, candidateId },
      select: { id: true }
    });
    if (existing) return;

    const roleStr = String(user?.role || '').toUpperCase();
    const isAdmin = ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN'].includes(roleStr);
    let actorName = user?.email || 'Recruiter';
    if (user?.userId && isUuid(user.userId)) {
      const dbU = await prisma.user.findUnique({ where: { id: user.userId }, select: { name: true, email: true } }).catch(() => null);
      if (dbU?.name || dbU?.email) actorName = dbU.name || dbU.email;
    }

    await prisma.candidateHiringActivity.create({
      data: {
        organizationId: organizationId || 'org-tasknera',
        jobId,
        candidateId,
        status: 'PENDING_REVIEW',
        previousStatus: null,
        feedback: 'CV uploaded for JD matching — awaiting Admin review.',
        updatedBy: actorName,
        updatedByRole: isAdmin ? 'ADMIN' : 'RECRUITER',
      }
    });
  } catch (err) {
    console.warn('[ensureInitialHiringActivity Notice]:', err);
  }
};

/**
 * Helper to convert Prisma Candidate DB entity to CandidateRecord,
 * automatically extracting skills, experience, and education from raw_text
 * if the relational child tables are empty or incomplete.
 */
export function mapDbCandidateToRecord(c: any, defaultJobId?: string): CandidateRecord {
  const associatedJobId = c.job_id || c.applications?.[0]?.job_id || defaultJobId || 'jd-1';
  let skills: string[] = Array.isArray(c.skills) ? c.skills.map((s: any) => s.skill).filter(Boolean) : [];
  let experience: any[] = Array.isArray(c.experiences) ? c.experiences.map((ex: any) => ({
    title: ex.title || '',
    company: ex.company || '',
    startDate: ex.start_date || '',
    endDate: ex.end_date || '',
    duration: ex.duration || '',
    description: ex.description || '',
  })) : [];
  let education: any[] = Array.isArray(c.education) ? c.education.map((e: any) => ({
    degree: e.degree || '',
    institution: e.institution || '',
    field: e.field || '',
    year: e.start_year ? `${e.start_year}` : undefined,
  })) : [];

  let totalExp = c.total_experience;
  let title = c.current_title;
  let company = c.current_company;
  let location = c.location;
  let summary = c.summary;

  // If skills, experience or totalExperience are missing/0 yrs from DB, parse from raw_text on the fly
  if ((skills.length === 0 || experience.length === 0 || !title || !totalExp || totalExp === '0 yrs' || totalExp === '0 Years') && c.raw_text && c.raw_text.trim().length > 10) {
    try {
      const parsed = extractStructuredCandidateFromText(c.raw_text, c.resume_file_url || 'cv.pdf', {
        fileType: 'application/pdf',
        pageCount: 1,
        extractionMethod: 'database_reparse',
        ocrUsed: false,
        characterCount: c.raw_text.length,
        wordCount: c.raw_text.split(/\s+/).filter(Boolean).length,
      });

      if (skills.length === 0 && parsed.skills && parsed.skills.length > 0) {
        skills = parsed.skills;
      }

      if (experience.length === 0 && parsed.experience && parsed.experience.length > 0) {
        experience = parsed.experience;
      }

      if (education.length === 0 && parsed.education && parsed.education.length > 0) {
        education = parsed.education;
      }

      if ((!totalExp || totalExp === '0 yrs' || totalExp === '0 Years') && parsed.totalExperience && parsed.totalExperience !== '0 yrs') {
        totalExp = parsed.totalExperience;
      }
      if (!title && parsed.currentTitle && !['candidate profile', 'candidate', 'professional role'].includes(parsed.currentTitle.toLowerCase())) {
        title = parsed.currentTitle;
      }
      if (!company && parsed.currentCompany && !['company', 'the role', 'role', 'the company', 'organization'].includes(parsed.currentCompany.toLowerCase())) {
        company = parsed.currentCompany;
      }
      if (!location && parsed.location) location = parsed.location;
      if (!summary && parsed.summary) summary = parsed.summary;
    } catch (parseErr) {
      console.warn('[DB Candidate Reparse Notice]:', parseErr);
    }
  }

  // Fallback to experience records for real company and title
  if ((!company || ['company', 'the role', 'role', 'the company', 'organization'].includes(company.toLowerCase())) && experience.length > 0) {
    for (const exp of experience) {
      if (exp.company && !['company', 'the role', 'role', 'the company', 'organization', 'position', 'experience', 'present'].includes(exp.company.toLowerCase())) {
        company = exp.company;
        break;
      }
    }
  }

  if ((!title || ['candidate profile', 'candidate', 'professional role', 'software engineer'].includes(title.toLowerCase())) && experience.length > 0) {
    if (experience[0].title && !['role', 'position', 'candidate'].includes(experience[0].title.toLowerCase())) {
      title = experience[0].title;
    }
  }

  let cleanName = c.name && c.name.trim() && !isInvalidCandidateName(c.name)
    ? c.name.trim()
    : '';

  if (!cleanName) {
    // 1. Try extracting real candidate name from raw_text
    if (c.raw_text && c.raw_text.trim().length > 10) {
      try {
        const lines = c.raw_text.split('\n').map((l: string) => l.trim()).filter(Boolean);
        const extracted = extractCandidateName(lines, c.raw_text, c.resume_file_url);
        if (extracted.name && !isInvalidCandidateName(extracted.name)) {
          cleanName = extracted.name;
        }
      } catch { }
    }

    // 2. Fallback to smart filename extraction
    if (!cleanName) {
      cleanName = cleanFileNameForDisplay(c.resume_file_url || (c as any).fileName || '');
    }
  }

  // Calculate exact experience months from verified role entries
  let roleMonths = 0;
  if (experience.length > 0) {
    const nonOverlap = calculateNonOverlappingExperienceMonths(experience.map((e: any) => ({
      title: e.title || '',
      company: e.company || '',
      startDate: e.start_date || e.startDate,
      endDate: e.end_date || e.endDate,
      duration: e.duration || ''
    })));
    roleMonths = nonOverlap.totalMonths;
  }

  // Parse explicit totalExp from candidate record (e.g. "10.8 yrs (10y 10m)", "6.5 yrs", "10 months", "8-10 months")
  let parsedTotalExpMonths = 0;
  let parsedTotalExpYears: number | undefined = undefined;
  if (totalExp) {
    const tenure = parseTenureStringToMonthsAndYears(totalExp);
    if (tenure.totalMonths > 0) {
      parsedTotalExpMonths = tenure.totalMonths;
      parsedTotalExpYears = tenure.totalYears;
    }
  }

  // Check if raw_text mentions explicit overall experience in summary
  if (c.raw_text && (!parsedTotalExpYears || parsedTotalExpYears === 0)) {
    // Check for month range first in raw_text (e.g. "8-10 months of experience")
    const rawMonthRange = c.raw_text.match(/\b(\d+)\s*(?:-|to|–|—)\s*(\d+)\s*(?:months?|mos?)\s+(?:of\s+)?experience\b/i);
    const rawSingleMonth = c.raw_text.match(/\b(\d+)\s*(?:months?|mos?)\s+(?:of\s+)?(?:hands-on\s*|industry\s*|professional\s*|relevant\s*|total\s*|work\s*|it\s*)?experience\b/i);
    if (rawMonthRange) {
      const mos = parseInt(rawMonthRange[2], 10);
      parsedTotalExpMonths = mos;
      parsedTotalExpYears = parseFloat((mos / 12).toFixed(1));
    } else if (rawSingleMonth) {
      const mos = parseInt(rawSingleMonth[1], 10);
      parsedTotalExpMonths = mos;
      parsedTotalExpYears = parseFloat((mos / 12).toFixed(1));
    } else {
      const rawExpMatch = c.raw_text.match(/(?:over|more\s+than|about|around|with|having)?\s*(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)(?:\s*(?:and\s*)?(\d+)\s*(?:months?|mos?))?\s+(?:of\s+)?(?:[a-zA-Z\s\/\-\+]{0,40})?experience/i) ||
        c.raw_text.match(/\b(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:[a-zA-Z\s\/\-\+]{0,35})?(?:experience|tenure|background|expertise)\b/i);
      if (rawExpMatch) {
        const rawYears = parseFloat(rawExpMatch[1]);
        if (!isNaN(rawYears) && rawYears > 0 && rawYears < 70) {
          parsedTotalExpYears = rawYears;
          parsedTotalExpMonths = Math.round(rawYears * 12);
        }
      }
    }
  }

  const effectiveMonths = Math.max(parsedTotalExpMonths, roleMonths);
  const effectiveYears = parsedTotalExpYears !== undefined
    ? Math.max(parsedTotalExpYears, effectiveMonths > 0 ? parseFloat((effectiveMonths / 12).toFixed(1)) : 0)
    : (effectiveMonths > 0 ? parseFloat((effectiveMonths / 12).toFixed(1)) : undefined);

  const finalExpString = effectiveMonths > 0
    ? formatNumericExperience(effectiveMonths)
    : (effectiveYears !== undefined && effectiveYears > 0 ? `${effectiveYears} yrs` : (totalExp || (experience.length ? `${experience.length} yrs` : '0 yrs')));
  return {
    id: c.id,
    candidateCode: c.candidateCode || undefined,
    jobId: associatedJobId,
    name: cleanName,
    email: c.email || '',
    phone: c.phone || '',
    location: location || '',
    currentCtc: c.currentCtc || '',
    expectedCtc: c.expectedCtc || '',
    noticePeriod: c.noticePeriod || '',
    noticePeriodDays: c.noticePeriodDays ?? null,
    linkedinUrl: c.linkedinUrl || '',
    isBlacklisted: Boolean(c.isBlacklisted),
    applicationsCount: Array.isArray(c.applications) ? c.applications.length : 0,
    applicationsSummary: Array.isArray(c.applications)
      ? c.applications.map((a: any) => ({
          applicationId: a.id,
          jobId: a.job_id,
          jobTitle: a.job?.position || undefined,
          clientName: a.job?.client || undefined,
          stage: a.currentStage || a.stage || 'SCREENING',
          currentStage: a.currentStage || a.stage || 'SCREENING',
          matchScore: typeof a.match_score === 'number' ? Math.round(a.match_score) : null,
        }))
      : [],
    totalExperience: finalExpString,
    totalExperienceMonths: effectiveMonths > 0 ? effectiveMonths : undefined,
    totalExperienceYears: effectiveYears,
    relevantExperience: finalExpString,
    currentTitle: title || '',
    currentCompany: company || '',
    summary: summary || '',
    professionalSummary: summary || '',
    skills,
    technologies: skills,
    tools: [],
    industries: [],
    education,
    certifications: c.certifications?.map((ct: any) => ct.certification) || [],
    languages: c.languages?.map((l: any) => l.language) || [],
    experience,
    gapAnalysis: calculateCareerGaps(experience, c.raw_text || ''),
    responsibilities: [],
    achievements: [],
    projects: c.projects?.map((p: any) => ({
      name: p.name || '',
      description: p.description || '',
      technologies: p.technologies || [],
    })) || [],
    rawText: c.raw_text || '',
    parsingStatus: (c.parsing_status as any) || 'PARSED',
    processingStage: (c.processing_stage as any) || ((c.parsing_status === 'FAILED') ? 'failed' : (c.evaluations?.length ? 'completed' : 'extracted')),
    errorMessage: c.error_message || undefined,
    validationErrors: [],
    parsingMetadata: {
      fileName: c.resume_file_url || 'cv.pdf',
      fileType: 'application/pdf',
      pageCount: 1,
      extractionMethod: 'prisma-db',
      ocrUsed: false,
      characterCount: (c.raw_text || '').length,
      wordCount: (c.raw_text || '').split(/\s+/).filter(Boolean).length,
    },
    fileName: c.resume_file_url || 'cv.pdf',
    fileSize: 100000,
    fileHash: c.file_hash || undefined,
    uploadedAt: c.created_at ? c.created_at.toISOString() : new Date().toISOString(),
    uploadedBy: c.created_by,
    createdBy: c.created_by,
    recruiterName: c.user?.name || c.user?.email || c.recruiterName || c.assignedRecruiter || undefined,
    uploadedByName: c.user?.name || c.user?.email || c.uploadedByName || undefined,
    organizationId: c.organizationId || c.user?.organizationId || 'org-tasknera',
    source: c.source || 'manual_upload',
    ...(() => {
      const latestEval = Array.isArray(c.evaluations) && c.evaluations.length > 0 ? c.evaluations[0] : null;
      const latestApp = Array.isArray(c.applications) && c.applications.length > 0 ? c.applications[0] : null;
      const rawScore = latestEval?.score ?? latestEval?.atsScore ?? c.matchScore ?? c.atsScore ?? latestApp?.match_score;
      const hasScore = typeof rawScore === 'number' && !isNaN(rawScore);
      const rawDbDecision = String(latestEval?.decision || c.decision || '').toUpperCase().trim();
      const rawAppStage = String(latestApp?.stage || '').toUpperCase().trim();
      const isExplicitSubmit = rawDbDecision === 'SUBMIT' || rawDbDecision === 'ACCEPT';
      const isExplicitReject = rawDbDecision === 'REJECT' || rawAppStage === 'REJECTED';
      const evalDecision = isExplicitSubmit
        ? 'SUBMIT'
        : isExplicitReject
          ? 'REJECT'
          : 'REVIEW';
      return {
        matchScore: hasScore ? Math.round(rawScore) : undefined,
        atsScore: hasScore ? Math.round(rawScore) : undefined,
        decision: evalDecision,
        recommendation: latestEval?.decision || c.recommendation || undefined,
        matchLevel: latestEval?.matchLevel || c.matchLevel,
        mandatoryCompliance: latestEval?.mandatoryCompliance || c.mandatoryCompliance,
      };
    })(),
  };
}

/**
 * Get all candidates belonging to the Search Talent Pool (job_id IS NULL)
 * GET /api/candidates
 */
export const getAllCandidates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const callerRole = req.user?.role || 'MEMBER';
    const isSuperAdmin = callerRole === 'SUPER_ADMIN' || req.user?.email?.toLowerCase().trim() === 'operations@tasknera.com' || req.user?.email?.toLowerCase().trim() === 'admin@gmail.com';
    const isClientAdmin = callerRole === 'CLIENT_ADMIN' || callerRole === 'ADMIN';
    const userOrgId = req.user?.organizationId || 'org-tasknera';
    const currentUserId = req.user?.userId || req.user?.id;

    let dbCandidates: CandidateRecord[] = [];

    const internalOrgIds = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];
    const buildOrgFilter = (orgId: string) =>
      internalOrgIds.includes(orgId) ? { in: internalOrgIds } : orgId;

    const searchQuery = String(req.query.search || '').trim();
    const nameFilter = String(req.query.name || '').trim();
    const phoneFilter = String(req.query.phone || '').trim();
    const emailFilter = String(req.query.email || '').trim();
    const skillsFilter = String(req.query.skills || req.query.skill || '').trim();
    const locationFilter = String(req.query.location || '').trim();
    const jobIdFilter = String(req.query.jobId || '').trim();
    const recruiterFilter = String(req.query.recruiterId || req.query.recruiter || '').trim();
    const sourceFilter = String(req.query.source || '').trim();
    const hasSpecificFilter = Boolean(
      searchQuery ||
      nameFilter ||
      phoneFilter ||
      emailFilter ||
      skillsFilter ||
      locationFilter ||
      jobIdFilter ||
      recruiterFilter ||
      sourceFilter
    );

    const limitParam = Math.min(Math.max(parseInt(String(req.query.limit || '100'), 10) || 100, 1), 500);
    const pageParam = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
    const [scope, canViewPii] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
    ]);

    let dbQueryFailed = false;
    let totalCount = 0;

    try {
      const andConditions: any[] = [ACTIVE_RECORD_FILTER];
      const poolWhere: any = {};
      const scopeWhere = buildCandidateScopeWhere(scope);
      if (scopeWhere) {
        andConditions.push(scopeWhere);
      }
      if (!isSuperAdmin) {
        poolWhere.organizationId = buildOrgFilter(userOrgId);
      } else if (req.query.organizationId) {
        poolWhere.organizationId = String(req.query.organizationId);
      }

      if (searchQuery) {
        andConditions.push({
          OR: [
            { name: { contains: searchQuery, mode: 'insensitive' } },
            { candidateCode: { contains: searchQuery, mode: 'insensitive' } },
            { email: { contains: searchQuery, mode: 'insensitive' } },
            { phone: { contains: searchQuery } },
            { current_title: { contains: searchQuery, mode: 'insensitive' } },
            { current_company: { contains: searchQuery, mode: 'insensitive' } },
            { location: { contains: searchQuery, mode: 'insensitive' } },
            { skills: { some: { skill: { contains: searchQuery, mode: 'insensitive' } } } },
          ],
        });
      }
      if (nameFilter) {
        andConditions.push({
          OR: [
            { name: { contains: nameFilter, mode: 'insensitive' } },
            { candidateCode: { contains: nameFilter, mode: 'insensitive' } },
            ...(isUuid(nameFilter) ? [{ id: nameFilter }] : []),
          ],
        });
      }
      if (emailFilter) {
        andConditions.push({
          OR: [
            { email: { contains: emailFilter, mode: 'insensitive' } },
            { normalizedEmail: { contains: emailFilter.toLowerCase() } },
          ],
        });
      }
      if (phoneFilter) {
        const phoneDigits = phoneFilter.replace(/[^0-9]/g, '');
        const last10Digits = phoneDigits.length > 10 ? phoneDigits.slice(-10) : phoneDigits;
        andConditions.push({
          OR: [
            { phone: { contains: phoneFilter } },
            ...(phoneDigits.length >= 3
              ? [
                  { phone: { contains: phoneDigits } },
                  { normalizedPhone: { contains: phoneDigits } },
                ]
              : []),
            ...(last10Digits.length >= 3 && last10Digits !== phoneDigits
              ? [
                  { phone: { contains: last10Digits } },
                  { normalizedPhone: { contains: last10Digits } },
                ]
              : []),
          ],
        });
      }
      if (locationFilter) {
        andConditions.push({ location: { contains: locationFilter, mode: 'insensitive' } });
      }
      if (skillsFilter) {
        const skillTerms = skillsFilter.split(',').map((s) => s.trim()).filter(Boolean);
        for (const term of skillTerms) {
          andConditions.push({
            OR: [
              { skills: { some: { skill: { contains: term, mode: 'insensitive' } } } },
              { raw_text: { contains: term, mode: 'insensitive' } },
              { summary: { contains: term, mode: 'insensitive' } },
              { current_title: { contains: term, mode: 'insensitive' } },
            ],
          });
        }
      }
      if (jobIdFilter && jobIdFilter !== 'all') {
        andConditions.push({
          OR: [
            { job_id: jobIdFilter },
            {
              applications: {
                some: {
                  job_id: jobIdFilter,
                  AND: [ACTIVE_RECORD_FILTER],
                },
              },
            },
            {
              evaluations: {
                some: {
                  OR: [{ jobId: jobIdFilter }, { candidateJobId: jobIdFilter }],
                },
              },
            },
          ],
        });
      }
      if (recruiterFilter && recruiterFilter !== 'all') {
        if (isUuid(recruiterFilter)) {
          andConditions.push({
            OR: [
              { created_by: recruiterFilter },
              {
                applications: {
                  some: {
                    assignedRecruiterId: recruiterFilter,
                    AND: [ACTIVE_RECORD_FILTER],
                  },
                },
              },
              {
                evaluations: {
                  some: {
                    OR: [{ evaluatedBy: recruiterFilter }, { createdByUserId: recruiterFilter }],
                  },
                },
              },
            ],
          });
        } else {
          andConditions.push({
            OR: [
              { user: { name: { contains: recruiterFilter, mode: 'insensitive' } } },
              { user: { email: { contains: recruiterFilter, mode: 'insensitive' } } },
            ],
          });
        }
      }
      if (sourceFilter && sourceFilter !== 'all') {
        andConditions.push({ source: { equals: sourceFilter, mode: 'insensitive' } });
      }

      if (andConditions.length > 0) {
        poolWhere.AND = andConditions;
      }

      const [candidatesFromDb, dbTotal] = await Promise.all([
        prisma.candidate.findMany({
          where: poolWhere,
          take: limitParam,
          skip: (pageParam - 1) * limitParam,
          select: {
            id: true,
            candidateCode: true,
            job_id: true,
            name: true,
            email: true,
            phone: true,
            location: true,
            total_experience: true,
            relevant_experience: true,
            current_title: true,
            current_company: true,
            currentCtc: true,
            expectedCtc: true,
            noticePeriod: true,
            noticePeriodDays: true,
            linkedinUrl: true,
            isBlacklisted: true,
            summary: true,
            resume_file_url: true,
            file_hash: true,
            parsing_status: true,
            processing_stage: true,
            error_message: true,
            source: true,
            created_at: true,
            organizationId: true,
            created_by: true,
            user: {
              select: { id: true, name: true, email: true }
            },
            skills: {
              select: { skill: true }
            },
            experiences: {
              select: {
                title: true,
                company: true,
                start_date: true,
                end_date: true,
                duration: true
              }
            },
            education: {
              select: {
                degree: true,
                institution: true,
                field: true,
                start_year: true
              }
            },
            evaluations: {
              orderBy: { createdAt: 'desc' as const },
              take: 1,
              select: {
                id: true,
                score: true,
                atsScore: true,
                decision: true,
                matchLevel: true,
                mandatoryCompliance: true
              }
            },
            applications: {
              where: { AND: [ACTIVE_RECORD_FILTER], status: { not: 'archived_orphan' } },
              orderBy: { updated_at: 'desc' as const },
              take: 10,
              select: {
                id: true,
                job_id: true,
                match_score: true,
                stage: true,
                currentStage: true,
                status: true,
                job: {
                  select: { id: true, position: true, client: true }
                }
              }
            }
          } as any,
          orderBy: { created_at: 'desc' }
        }),
        prisma.candidate.count({ where: poolWhere }),
      ]);
      totalCount = dbTotal;

      if (candidatesFromDb && candidatesFromDb.length > 0) {
        dbCandidates = candidatesFromDb.map((c: any) => mapDbCandidateToRecord(c, c.job_id || 'pool'));
      }
    } catch (dbErr) {
      dbQueryFailed = true;
      console.warn('[Talent Pool Candidates] Database query fallback to memory/persistent store:', dbErr);
    }

    // Combine candidates across DB and memory stores ONLY when DB query failed
    const combinedMap = new Map<string, CandidateRecord>();
    for (const c of dbCandidates) {
      combinedMap.set(c.id, c);
    }

    if (dbQueryFailed) {
      const filePool = loadPersistentPool(isSuperAdmin ? undefined : userOrgId);
      for (const c of filePool) {
        if ((c as any).deletedAt) continue;
        if (!isSuperAdmin && (c.organizationId || 'org-tasknera') !== userOrgId) continue;
        if (!scope.isAdmin && !canAccessCandidateRecord(scope, c as any)) continue;
        if (!combinedMap.has(c.id)) {
          combinedMap.set(c.id, c);
        }
      }

      if (!hasSpecificFilter && pageParam === 1) {
        for (const [, list] of CANDIDATE_STORE.entries()) {
          for (const c of list) {
            if ((c as any).deletedAt) continue;
            if (!isSuperAdmin && !isSameOrg(c.organizationId, userOrgId)) continue;
            if (!scope.isAdmin && !canAccessCandidateRecord(scope, c as any)) continue;
            if (!combinedMap.has(c.id)) {
              combinedMap.set(c.id, c);
            }
          }
        }

        for (const c of GLOBAL_CANDIDATES.values()) {
          if ((c as any).deletedAt) continue;
          if (!isSuperAdmin && !isSameOrg(c.organizationId, userOrgId)) continue;
          if (!scope.isAdmin && !canAccessCandidateRecord(scope, c as any)) continue;
          if (!combinedMap.has(c.id)) {
            combinedMap.set(c.id, c);
          }
        }
      }
    }

    const rawList = Array.from(combinedMap.values());
    const seenKeys = new Set<string>();
    const resultList: CandidateRecord[] = [];

    for (const c of rawList) {
      const key = c.id;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        resultList.push(sanitizeCandidateForCaller(c, canViewPii));
      }
    }

    res.json({
      success: true,
      total: totalCount || resultList.length,
      page: pageParam,
      limit: limitParam,
      candidates: resultList
    });
  } catch (error: any) {
    console.error('Error fetching talent pool candidates:', error);
    res.status(500).json({ error: 'Failed to retrieve talent pool candidates' });
  }
};

/**
 * Get all candidates associated with a specific Job
 * GET /api/jobs/:jobId/candidates
 */
export const getCandidatesForJob = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const jobId = String(req.params.jobId || '');
    if (!jobId) {
      res.status(400).json({ error: 'Job ID is required' });
      return;
    }

    if (jobId === 'all') {
      return getAllCandidates(req, res);
    }

    const isJobUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId);
    const currentUserId = req.user?.userId || req.user?.id;
    const callerRole = req.user?.role || 'MEMBER';
    const isSuperAdmin = callerRole === 'SUPER_ADMIN' || req.user?.email?.toLowerCase().trim() === 'operations@tasknera.com' || req.user?.email?.toLowerCase().trim() === 'admin@gmail.com';
    const isClientAdmin = callerRole === 'CLIENT_ADMIN' || callerRole === 'ADMIN';
    const userOrgId = req.user?.organizationId || 'org-tasknera';

    const [scope, canViewPii] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
    ]);

    // Verify job belongs to user's organization
    let checkJob: any = null;
    if (isJobUuid) {
      checkJob = await prisma.job.findUnique({
        where: { id: jobId },
        select: {
          created_by: true,
          ownerId: true,
          organizationId: true,
          deletedAt: true,
          recruiters: { select: { userId: true } },
          user: { select: { role: true, email: true } },
        },
      });
    } else {
      checkJob = GLOBAL_JOB_STORE.get(jobId);
    }

    if (checkJob) {
      if (checkJob.deletedAt) {
        res.status(404).json({ error: `Job with ID "${jobId}" not found.` });
        return;
      }
      const jobOrg = checkJob.organizationId || 'org-tasknera';
      if (!isSuperAdmin && !isSameOrgOrInternalTasknera(jobOrg, userOrgId)) {
        res.status(403).json({ error: 'Forbidden: Access denied to other organization job candidates.' });
        return;
      }
      if (!canAccessJobRecord(scope, checkJob)) {
        res.status(403).json({ error: 'Forbidden: This job requisition is outside your assigned team or ownership scope.' });
        return;
      }
    } else if (isJobUuid) {
      res.status(404).json({ error: `Job with ID "${jobId}" not found.` });
      return;
    }

    let dbCandidates: CandidateRecord[] = [];
    const internalOrgIdsForJob = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];
    const jobOrgFilter = internalOrgIdsForJob.includes(userOrgId) ? { in: internalOrgIdsForJob } : userOrgId;

    try {
      const candidateListSelect = {
        id: true,
        job_id: true,
        name: true,
        email: true,
        phone: true,
        location: true,
        total_experience: true,
        current_title: true,
        current_company: true,
        summary: true,
        resume_file_url: true,
        file_hash: true,
        parsing_status: true,
        processing_stage: true,
        error_message: true,
        source: true,
        created_at: true,
        organizationId: true,
        deletedAt: true,
        created_by: true,
        user: {
          select: { id: true, name: true, email: true }
        },
        skills: {
          select: { skill: true }
        },
        experiences: {
          select: {
            title: true,
            company: true,
            start_date: true,
            end_date: true,
            duration: true
          }
        },
        education: {
          select: {
            degree: true,
            institution: true,
            field: true,
            start_year: true
          }
        },
        evaluations: {
          where: isJobUuid
            ? { OR: [{ jobId }, { candidateJobId: jobId }] }
            : { candidateJobId: jobId },
          orderBy: { createdAt: 'desc' as const },
          take: 1,
          select: {
            id: true,
            score: true,
            atsScore: true,
            decision: true,
            matchLevel: true,
            mandatoryCompliance: true
          }
        },
        applications: {
          where: isJobUuid ? { job_id: jobId } : undefined,
          orderBy: { updated_at: 'desc' as const },
          take: 1,
          select: {
            match_score: true,
            stage: true,
            status: true
          }
        }
      } as any;

      const combinedCands: any[] = [];
      const seenCandIds = new Set<string>();

      if (isJobUuid) {
        const appWhere: any = { job_id: jobId, AND: [ACTIVE_RECORD_FILTER], candidate: { AND: [ACTIVE_RECORD_FILTER] } };
        const directWhere: any = { job_id: jobId, AND: [ACTIVE_RECORD_FILTER] };
        if (!isSuperAdmin) {
          directWhere.organizationId = jobOrgFilter;
          appWhere.candidate.organizationId = jobOrgFilter;
        }

        const [apps, directCands] = await Promise.all([
          (prisma as any).candidateApplication?.findMany({
            where: appWhere,
            select: {
              id: true,
              job_id: true,
              candidate_id: true,
              match_score: true,
              stage: true,
              status: true,
              candidate: { select: candidateListSelect }
            },
            orderBy: { created_at: 'desc' }
          }),
          (prisma as any).candidate?.findMany({
            where: directWhere,
            select: candidateListSelect,
            orderBy: { created_at: 'desc' }
          })
        ]);

        if (apps && apps.length > 0) {
          for (const app of apps) {
            if (app.candidate && !seenCandIds.has(app.candidate.id)) {
              seenCandIds.add(app.candidate.id);
              combinedCands.push(app.candidate);
            }
          }
        }
        if (directCands && directCands.length > 0) {
          for (const c of directCands) {
            if (!seenCandIds.has(c.id)) {
              seenCandIds.add(c.id);
              combinedCands.push(c);
            }
          }
        }
      }

      // Also resolve candidates evaluated under a client-portal / non-UUID jobId (stored in Evaluation.candidateJobId)
      const evalMatches = await prisma.evaluation.findMany({
        where: {
          ...(isJobUuid ? { OR: [{ jobId }, { candidateJobId: jobId }] } : { candidateJobId: jobId }),
          ...(!isSuperAdmin ? { organizationId: jobOrgFilter } : {})
        },
        orderBy: { createdAt: 'desc' },
        select: {
          candidate: { select: candidateListSelect }
        }
      }).catch(() => []);

      for (const ev of evalMatches) {
        const cand = (ev as any)?.candidate;
        if (cand && cand.id && !cand.deletedAt && !seenCandIds.has(cand.id)) {
          seenCandIds.add(cand.id);
          combinedCands.push(cand);
        }
      }

      if (combinedCands.length > 0) {
        dbCandidates = combinedCands.map((c: any) => mapDbCandidateToRecord(c, jobId));
      }
    } catch (dbErr) {
      console.warn('[Candidates] Database query fallback to memory store:', dbErr);
    }

    // 2. Check memory store without allocating empty arrays for non-cached job IDs
    let memCandidates = (CANDIDATE_STORE.get(jobId) || []).filter(c => {
      if (!isSuperAdmin && (c.organizationId || 'org-tasknera') !== userOrgId) return false;
      if (!isSuperAdmin && !isClientAdmin && currentUserId) {
        if (c.source === 'public_application') return true;
        const owner = c.uploadedBy || c.createdBy;
        return !owner || owner === currentUserId;
      }
      return true;
    });

    // Combine unique candidates (DB + Memory + Candidate Details), deduplicating across ANY shared identifier
    // Preferring DB records over in-memory copies and PARSED records over FAILED copies.
    const submissionDetailLogs = await prisma.auditLog
      .findMany({
        where: { targetType: 'CANDIDATE_SUBMISSION_DETAILS' },
        orderBy: { createdAt: 'desc' },
      })
      .catch(() => []);

    const subDetailsByCand = new Map<string, any>();
    for (const log of submissionDetailLogs) {
      const det: any = log.details;
      if (!det || typeof det !== 'object') continue;
      const detOrg = det.organizationId || 'org-tasknera';
      if (!isSuperAdmin && !isSameOrgOrInternalTasknera(detOrg, userOrgId)) continue;
      const detJobId = String(det.jobId || '').trim();
      if (detJobId !== jobId) continue;
      const detCandId = String(det.candidateId || '').trim();
      if (!detCandId) continue;
      if (!subDetailsByCand.has(detCandId)) {
        subDetailsByCand.set(detCandId, det);
      }
    }

    const extraSubmissionRecords: CandidateRecord[] = [];
    const presentCandIds = new Set([
      ...dbCandidates.map((c) => c.id),
      ...memCandidates.map((c) => c.id),
    ]);

    for (const [detCandId, det] of subDetailsByCand.entries()) {
      if (presentCandIds.has(detCandId)) continue;
      extraSubmissionRecords.push({
        id: detCandId,
        jobId,
        organizationId: det.organizationId || userOrgId,
        name: String(det.name || 'Candidate').trim(),
        email: det.email ? String(det.email).trim() : null,
        phone: det.contactNumber ? String(det.contactNumber).trim() : null,
        location: det.currentLocation ? String(det.currentLocation).trim() : null,
        currentTitle: null,
        currentCompany: null,
        totalExperience: det.experience ? String(det.experience).trim() : null,
        relevantExperience: det.experience ? String(det.experience).trim() : null,
        summary: null,
        languages: det.languagesKnown
          ? String(det.languagesKnown)
              .split(',')
              .map((s: string) => s.trim())
              .filter(Boolean)
          : [],
        education: det.qualification
          ? [{ degree: String(det.qualification).trim(), institution: '', field: '', year: '' }]
          : [],
        parsingStatus: 'PARSED',
        processingStage: 'completed',
        validationErrors: [],
        parsingMetadata: {
          fileName: det.originalCvFileName || `${String(det.name || 'Candidate').replace(/\s+/g, '_')}_CV.pdf`,
          fileType: 'application/pdf',
          pageCount: 1,
          extractionMethod: 'candidate-details',
          ocrUsed: false,
          characterCount: 0,
          wordCount: 0,
        },
        fileName: det.originalCvFileName || `${String(det.name || 'Candidate').replace(/\s+/g, '_')}_CV.pdf`,
        fileSize: 0,
        uploadedAt: det.submittedAt || new Date().toISOString(),
        uploadedBy: det.submittedByUserId || undefined,
        matchScore: typeof det.atsScore === 'number' ? Math.round(det.atsScore) : undefined,
        atsScore: typeof det.atsScore === 'number' ? Math.round(det.atsScore) : undefined,
        decision: 'SUBMIT',
        recommendation: 'SUBMIT',
        skills: [],
        technologies: [],
        tools: [],
        industries: [],
        certifications: [],
        experience: [],
        responsibilities: [],
        achievements: [],
        projects: [],
        rawText: '',
        sourceEvidence: {},
      } as CandidateRecord);
    }

    const rawList = [...memCandidates, ...dbCandidates, ...extraSubmissionRecords];
    const resultList = deduplicateCandidateRecords(rawList).map((c) => {
      const sub = subDetailsByCand.get(c.id);
      if (!sub) return c;
      return {
        ...c,
        name: c.name || sub.name || 'Candidate',
        email: c.email || sub.email || null,
        phone: c.phone || sub.contactNumber || null,
        location: c.location || sub.currentLocation || null,
        totalExperience: c.totalExperience || sub.experience || null,
        decision: (c as any).decision === 'REJECT' ? 'REJECT' : 'SUBMIT',
        submissionDetails: sub,
      };
    });

    // Enrich candidates with evaluations from DB or memory store (supports custom non-UUID IDs)
    let targetJob: any = await getJobFromStoreOrDb(jobId);
    if (!targetJob && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) {
      targetJob = await prisma.job.findUnique({
        where: { id: jobId },
        include: { requirements: true }
      }).catch(() => null);
    }
    const jobTitle = targetJob?.position || targetJob?.title || 'Job Requisition';
    const jobClient = targetJob?.client || targetJob?.company || 'Enterprise Client';
    let reqs: any[] = (targetJob?.requirements && targetJob.requirements.length > 0)
      ? targetJob.requirements
      : ((targetJob?.extractedRequirements && targetJob.extractedRequirements.length > 0)
        ? targetJob.extractedRequirements
        : []);

    if (reqs.length === 0) {
      const normJd = targetJob?.normalized_jd || targetJob?.normalizedJd;
      if (normJd && typeof normJd === 'object') {
        const unpackedReqs: any[] = [];
        const mand = Array.isArray(normJd.mandatory_requirements) ? normJd.mandatory_requirements : [];
        const pref = Array.isArray(normJd.preferred_requirements) ? normJd.preferred_requirements : [];

        mand.forEach((m: any, idx: number) => {
          unpackedReqs.push({
            id: `req-norm-m-${idx + 1}`,
            requirement: m.name || m.requirement,
            category: m.category || "Technical Skill",
            weight: typeof m.weight === 'number' ? m.weight : 2.0,
            is_mandatory: true,
            isMandatory: true,
            mandatory: true,
            evidence_required: true,
            source_evidence: m.description || m.context || m.name,
            aliases: m.aliases || [],
            context: m.context || null
          });
        });

        pref.forEach((p: any, idx: number) => {
          unpackedReqs.push({
            id: `req-norm-p-${idx + 1}`,
            requirement: p.name || p.requirement,
            category: p.category || "Technical Skill",
            weight: typeof p.weight === 'number' ? p.weight : 1.0,
            is_mandatory: false,
            isMandatory: false,
            mandatory: false,
            evidence_required: true,
            source_evidence: p.description || p.context || p.name,
            aliases: p.aliases || [],
            context: p.context || null
          });
        });

        if (normJd.experience?.minimum_years) {
          const min = normJd.experience.minimum_years;
          const max = normJd.experience.maximum_years;
          const expLabel = max ? `${min}-${max} years overall professional experience` : `${min}+ years overall professional experience`;
          unpackedReqs.unshift({
            id: "req-norm-overall-exp",
            requirement: expLabel,
            category: "Experience",
            weight: 2.0,
            is_mandatory: true,
            isMandatory: true,
            mandatory: true,
            evidence_required: true,
            source_evidence: normJd.experience.description || expLabel,
            aliases: [`${min} years`],
            context: "Overall professional experience"
          });
        }

        if (unpackedReqs.length > 0) {
          reqs = deduplicateRequirements(unpackedReqs);
        }
      }
    }

    if (reqs.length === 0) {
      const jdText = targetJob?.jd_text || targetJob?.original_jd || '';
      if (jdText && typeof jdText === 'string' && jdText.trim().length > 30) {
        try {
          const { semanticallyUnderstandJd } = await import('../services/jdAiService');
          const semRes = await semanticallyUnderstandJd(jdText);
          if (semRes && Array.isArray(semRes.requirements) && semRes.requirements.length > 0) {
            reqs = semRes.requirements.map((r, idx) => ({
              id: r.id || `req-ai-jd-${idx + 1}`,
              requirement: r.requirement,
              category: r.category,
              is_mandatory: r.is_mandatory,
              isMandatory: r.is_mandatory,
              mandatory: r.is_mandatory,
              weight: r.weight,
              evidence_required: true,
              source_evidence: r.source_evidence,
              needs_verification: false,
              aliases: r.aliases || [],
              context: r.context || null
            }));
          }
        } catch { }
      }
    }

    if (reqs.length === 0) {
      reqs = getStandardRequirementsForPosition(jobTitle, jobClient);
    }

    reqs = deduplicateRequirements(
      reqs.map((r: any) => {
        const isMand = Boolean(r.is_mandatory ?? r.isMandatory ?? r.mandatory);
        return {
          ...r,
          is_mandatory: isMand,
          isMandatory: isMand,
          mandatory: isMand,
          weight: typeof r.weight === 'number' ? r.weight : (isMand ? 2.0 : 1.0)
        };
      })
    );

    const enrichedList = await Promise.all(resultList.map(async (c) => {
      let finalScore = (c as any).matchScore ?? (c as any).atsScore;
      let matchLevel = (c as any).matchLevel;
      let decision = (c as any).decision || (c as any).recommendation;
      let compliance = (c as any).mandatoryCompliance;

      // Check if existing evaluation has already run under the AI semantic engine (v5.0.0) for this specific job
      const evalJobTitle = (c as any).evaluation?.jobTitle || (c as any).evaluation?.position;
      const hasAiEvaluation = (c as any).evaluation?.scoringConfigVersion === '5.0.0-ai-semantic-matcher' &&
        (!evalJobTitle || evalJobTitle.toLowerCase() === jobTitle.toLowerCase());

      // Only run fresh AI evaluation if explicitly requested via query parameter ?fresh=true
      if (req.query.fresh === 'true' && reqs.length > 0) {
        try {
          const jobData = {
            id: targetJob?.id || jobId,
            position: jobTitle,
            title: jobTitle,
            client: jobClient,
            company: jobClient,
          };
          const evalPayload = await evaluateCandidateAgainstRequirements(c, jobData, reqs);
          finalScore = evalPayload.overallScore ?? evalPayload.overallMatch ?? 0;
          matchLevel = evalPayload.matchLevel;
          compliance = evalPayload.mandatoryCompliance
            ? `${evalPayload.mandatoryCompliance.met}/${evalPayload.mandatoryCompliance.total}`
            : 'N/A';
          (c as any).matchScore = finalScore;
          (c as any).atsScore = finalScore;
          (c as any).matchLevel = matchLevel;
          (c as any).recommendation = evalPayload.recommendation || (c as any).recommendation;
          (c as any).mandatoryCompliance = compliance;
        } catch (freshErr) {
          console.warn('[getCandidatesForJob fresh eval]:', freshErr);
        }
      } else if (finalScore === undefined && reqs.length > 0 && c.parsingStatus !== 'FAILED') {
        // Authoritative in-memory centralized ATS scoring (single source of truth v6.0.0)
        try {
          const centralResult = calculateCentralizedATSScore({
            candidate: c,
            job: {
              id: targetJob?.id || jobId,
              position: jobTitle,
              title: jobTitle,
              client: jobClient,
              company: jobClient,
              jd_text: targetJob?.jd_text || jobTitle
            },
            requirements: reqs.map((r: any) => ({
              id: r.id,
              requirement: r.requirement,
              category: r.category,
              is_mandatory: r.is_mandatory ?? r.mandatory,
              weight: r.weight,
              source_evidence: r.source_evidence || r.sourceEvidence,
              aliases: r.aliases
            }))
          });
          finalScore = centralResult.atsScore;
          matchLevel = centralResult.matchLevel;
          compliance = `${centralResult.mandatoryCompliance.matched}/${centralResult.mandatoryCompliance.total}`;
          (c as any).matchScore = finalScore;
          (c as any).atsScore = finalScore;
          (c as any).matchLevel = matchLevel;
          (c as any).recommendation = centralResult.recommendation;
          (c as any).mandatoryCompliance = compliance;
        } catch { }
      }

      const isFailed = c.parsingStatus === 'FAILED' || c.processingStage === 'failed';
      const resolvedScore = !isFailed && typeof finalScore === 'number' ? Math.round(finalScore) : (!isFailed && typeof (c as any).matchScore === 'number' ? Math.round((c as any).matchScore) : undefined);
      const rawHumanDecision = String(decision || (c as any).decision || '').toUpperCase().trim();
      const resolvedDecision = isFailed
        ? 'REVIEW'
        : rawHumanDecision === 'SUBMIT' || rawHumanDecision === 'ACCEPT'
          ? 'SUBMIT'
          : rawHumanDecision === 'REJECT'
            ? 'REJECT'
            : 'REVIEW';
      const resolvedLevel = isFailed ? 'NOT EVALUATED' : (matchLevel || (c as any).matchLevel || (resolvedScore !== undefined ? (resolvedScore >= 75 ? 'STRONG MATCH' : (resolvedScore >= 50 ? 'MODERATE MATCH' : 'LOW FIT')) : undefined));

      return {
        ...c,
        processingStage: c.processingStage || (isFailed ? 'failed' : (resolvedScore !== undefined ? 'completed' : 'extracted')),
        evaluationStatus: isFailed ? 'failed' : (resolvedScore !== undefined ? 'completed' : undefined),
        matchScore: resolvedScore,
        atsScore: resolvedScore,
        matchLevel: resolvedLevel,
        decision: resolvedDecision,
        recommendation: (c as any).recommendation || resolvedDecision,
        mandatoryCompliance: isFailed ? 'N/A' : (compliance || (c as any).mandatoryCompliance || 'N/A')
      };
    }));

    res.json({
      success: true,
      jobId,
      total: enrichedList.length,
      parsedCount: enrichedList.filter(c => c.parsingStatus === 'PARSED').length,
      processingCount: enrichedList.filter(c => c.parsingStatus === 'PROCESSING' || c.parsingStatus === 'UPLOADED').length,
      failedCount: enrichedList.filter(c => c.parsingStatus === 'FAILED').length,
      candidates: enrichedList.map((item) => sanitizeCandidateForCaller(item, canViewPii))
    });
  } catch (error: any) {
    console.error('Error fetching candidates:', error);
    res.status(500).json({ error: 'Failed to retrieve candidates for job' });
  }
};

/**
 * Get single candidate details
 * GET /api/jobs/:jobId/candidates/:candidateId
 */
export const getCandidateById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const jobId = String(req.params.jobId || '');
    const candidateId = String(req.params.candidateId || '');

    const callerRole = req.user?.role || 'MEMBER';
    const isSuperAdmin = callerRole === 'SUPER_ADMIN' || req.user?.email?.toLowerCase().trim() === 'operations@tasknera.com' || req.user?.email?.toLowerCase().trim() === 'admin@gmail.com';
    const userOrgId = req.user?.organizationId || 'org-tasknera';
    const [scope, canViewPii] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
    ]);

    // Check memory store
    const candidates = CANDIDATE_STORE.get(jobId);
    const candidate = candidates?.find(c => c.id === candidateId) || GLOBAL_CANDIDATES.get(candidateId);

    if (candidate) {
      if ((candidate as any).deletedAt) {
        res.status(404).json({ error: 'Candidate profile not found' });
        return;
      }
      if (!isSuperAdmin && (candidate.organizationId || 'org-tasknera') !== userOrgId) {
        res.status(403).json({ error: 'Forbidden: Candidate profile belongs to another organization.' });
        return;
      }
      if (!canAccessCandidateRecord(scope, candidate as any)) {
        res.status(403).json({ error: 'Forbidden: Candidate profile is outside your assigned records or team scope.' });
        return;
      }
      res.json({
        success: true,
        jobId,
        candidate: sanitizeCandidateForCaller(candidate, canViewPii),
      });
      return;
    }

    // Try DB if candidateId is a valid UUID
    const isCandidateUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateId);
    if (isCandidateUuid) {
      try {
        const c = await prisma.candidate.findUnique({
          where: { id: candidateId },
          include: {
            experiences: true,
            education: true,
            skills: true,
            certifications: true,
            languages: true,
            projects: true,
            user: true,
            job: { select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } } },
            applications: {
              where: { AND: [ACTIVE_RECORD_FILTER] },
              select: {
                deletedAt: true,
                assignedRecruiterId: true,
                job: { select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } } },
              },
            },
          }
        });
        if (c && !c.deletedAt) {
          const candOrg = c.organizationId || (c as any).user?.organizationId || 'org-tasknera';
          if (!isSuperAdmin && candOrg !== userOrgId) {
            res.status(403).json({ error: 'Forbidden: Candidate profile belongs to another organization.' });
            return;
          }
          if (!canAccessCandidateRecord(scope, c as any)) {
            res.status(403).json({ error: 'Forbidden: Candidate profile is outside your assigned records or team scope.' });
            return;
          }
          const record = mapDbCandidateToRecord(c, jobId);
          res.json({ success: true, jobId, candidate: sanitizeCandidateForCaller(record, canViewPii) });
          return;
        }
      } catch (e) {
        console.warn('[Candidate Detail] DB lookup error:', e);
      }
    }

    res.status(404).json({ error: 'Candidate profile not found' });
  } catch (error: any) {
    console.error('Error fetching candidate detail:', error);
    res.status(500).json({ error: 'Failed to retrieve candidate profile' });
  }
};

/**
 * Automatically evaluates candidate against job requirements upon upload or linking to requisition
 */
export async function evaluateAndEnrichCandidateRecord(
  candidateRecord: CandidateRecord,
  jobId: string,
  req: Request,
  defaultUserId: string | null
): Promise<CandidateRecord> {
  if (!jobId || jobId === 'pool') return candidateRecord;
  if (candidateRecord.parsingStatus === 'FAILED') return candidateRecord;

  try {
    let targetJob: any = await getJobFromStoreOrDb(jobId);
    if (!targetJob && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) {
      targetJob = await prisma.job.findUnique({
        where: { id: jobId },
        include: { requirements: true, user: true }
      }).catch(() => null);
    }

    const reqJobPosition = (req.body?.jobPosition || req.body?.position || '').trim();
    const reqJobClient = (req.body?.jobClient || req.body?.client || '').trim();

    let customReqs: any[] = [];
    if (req.body?.requirements) {
      try {
        const parsed = typeof req.body.requirements === 'string' ? JSON.parse(req.body.requirements) : req.body.requirements;
        if (Array.isArray(parsed) && parsed.length > 0) customReqs = parsed;
      } catch { }
    }

    const jobTitle = targetJob?.position || targetJob?.title || reqJobPosition || 'Job Requisition';
    const jobClient = targetJob?.client || targetJob?.company || reqJobClient || 'Client Organization';
    let reqs: any[] = (targetJob?.requirements && targetJob.requirements.length > 0)
      ? targetJob.requirements
      : (customReqs.length > 0 ? customReqs : []);

    if (reqs.length === 0) {
      const normJd = targetJob?.normalized_jd || targetJob?.normalizedJd;
      if (normJd && typeof normJd === 'object') {
        const unpackedReqs: any[] = [];
        const mand = Array.isArray(normJd.mandatory_requirements) ? normJd.mandatory_requirements : [];
        const pref = Array.isArray(normJd.preferred_requirements) ? normJd.preferred_requirements : [];

        mand.forEach((m: any, idx: number) => {
          unpackedReqs.push({
            id: `req-norm-m-${idx + 1}`,
            requirement: m.name || m.requirement,
            category: m.category || "Technical Skill",
            weight: typeof m.weight === 'number' ? m.weight : 2.0,
            is_mandatory: true,
            isMandatory: true,
            mandatory: true,
            evidence_required: true,
            source_evidence: m.description || m.context || m.name,
            aliases: m.aliases || [],
            context: m.context || null
          });
        });

        pref.forEach((p: any, idx: number) => {
          unpackedReqs.push({
            id: `req-norm-p-${idx + 1}`,
            requirement: p.name || p.requirement,
            category: p.category || "Technical Skill",
            weight: typeof p.weight === 'number' ? p.weight : 1.0,
            is_mandatory: false,
            isMandatory: false,
            mandatory: false,
            evidence_required: true,
            source_evidence: p.description || p.context || p.name,
            aliases: p.aliases || [],
            context: p.context || null
          });
        });

        if (normJd.experience?.minimum_years) {
          const min = normJd.experience.minimum_years;
          const max = normJd.experience.maximum_years;
          const expLabel = max ? `${min}-${max} years overall professional experience` : `${min}+ years overall professional experience`;
          unpackedReqs.unshift({
            id: "req-norm-overall-exp",
            requirement: expLabel,
            category: "Experience",
            weight: 2.0,
            is_mandatory: true,
            isMandatory: true,
            mandatory: true,
            evidence_required: true,
            source_evidence: normJd.experience.description || expLabel,
            aliases: [`${min} years`],
            context: "Overall professional experience"
          });
        }

        if (unpackedReqs.length > 0) {
          reqs = deduplicateRequirements(unpackedReqs);
        }
      }
    }

    if (reqs.length === 0) {
      const jdText = targetJob?.jd_text || targetJob?.original_jd || '';
      if (jdText && typeof jdText === 'string' && jdText.trim().length > 30) {
        try {
          const { semanticallyUnderstandJd } = await import('../services/jdAiService');
          const semRes = await semanticallyUnderstandJd(jdText);
          if (semRes && Array.isArray(semRes.requirements) && semRes.requirements.length > 0) {
            reqs = semRes.requirements.map((r, idx) => ({
              id: r.id || `req-ai-jd-${idx + 1}`,
              requirement: r.requirement,
              category: r.category,
              is_mandatory: r.is_mandatory,
              isMandatory: r.is_mandatory,
              mandatory: r.is_mandatory,
              weight: r.weight,
              evidence_required: true,
              source_evidence: r.source_evidence,
              needs_verification: false,
              aliases: r.aliases || [],
              context: r.context || null
            }));
          }
        } catch { }
      }
    }

    if (reqs.length === 0) {
      reqs = getStandardRequirementsForPosition(jobTitle, jobClient);
    }

    reqs = deduplicateRequirements(
      reqs.map((r: any) => {
        const isMand = Boolean(r.is_mandatory ?? r.isMandatory ?? r.mandatory);
        return {
          ...r,
          is_mandatory: isMand,
          isMandatory: isMand,
          mandatory: isMand,
          weight: typeof r.weight === 'number' ? r.weight : (isMand ? 2.0 : 1.0)
        };
      })
    );

    if (!targetJob && (reqJobPosition || customReqs.length > 0)) {
      targetJob = {
        id: jobId,
        position: jobTitle,
        title: jobTitle,
        client: jobClient,
        company: jobClient,
        requirements: reqs
      };
      GLOBAL_JOB_STORE.set(jobId, targetJob);
    }

    if (reqs && reqs.length > 0) {
      const jobData = {
        id: targetJob?.id || jobId,
        position: jobTitle,
        title: jobTitle,
        client: jobClient,
        company: jobClient,
        jd_text: targetJob?.jd_text || targetJob?.original_jd || undefined,
        normalized_jd: targetJob?.normalized_jd || targetJob?.normalizedJd || undefined,
        created_by: targetJob?.created_by || defaultUserId
      };

      const candUuid = candidateRecord.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateRecord.id)
        ? candidateRecord.id
        : null;

      const evalPayload = await evaluateCandidateAgainstRequirements(candidateRecord, jobData, reqs);
      const finalScore = evalPayload.overallScore ?? evalPayload.overallMatch ?? 0;
      const complianceStr = evalPayload.mandatoryCompliance
        ? `${evalPayload.mandatoryCompliance.met}/${evalPayload.mandatoryCompliance.total}`
        : 'N/A';
      // Initial human review decision always starts as REVIEW (Not Reviewed) until explicitly Submitted/Rejected
      const decision = 'REVIEW';

      (candidateRecord as any).matchScore = finalScore;
      (candidateRecord as any).atsScore = evalPayload.atsScore ?? finalScore;
      (candidateRecord as any).matchLevel = evalPayload.matchLevel;
      (candidateRecord as any).mandatoryCompliance = complianceStr;
      (candidateRecord as any).decision = decision;
      (candidateRecord as any).recommendation = evalPayload.recommendation || decision;
      (candidateRecord as any).evaluation = evalPayload;
      (candidateRecord as any).processingStage = 'completed';
      (candidateRecord as any).evaluationStatus = 'completed';
      (candidateRecord as any).errorMessage = undefined;
      (candidateRecord as any).scoringError = undefined;

      // Save permanently to database with evaluatedBy attribution
      const evalOwner = (req as any).user?.userId || defaultUserId;
      const orgId = (req as any).user?.organizationId || targetJob?.user?.organizationId || 'org-tasknera';

      if (evalOwner) {
        let dbJobRecord = targetJob;
        if (!dbJobRecord?.id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dbJobRecord.id)) {
          dbJobRecord = await prisma.job.findFirst({
            where: {
              created_by: evalOwner,
              position: jobTitle
            }
          }).catch(() => null);

          if (!dbJobRecord) {
            dbJobRecord = await prisma.job.create({
              data: {
                client: jobClient,
                position: jobTitle,
                organizationId: orgId,
                created_by: evalOwner,
                status: 'active'
              }
            }).catch(() => null);
          }
        }

        if (dbJobRecord?.id && candUuid) {
          await saveEvaluationWithVersion({
            organizationId: orgId,
            candidateId: candUuid,
            jobId: dbJobRecord.id,
            candidateJobId: jobId,
            actorUserId: evalOwner,
            actorRole: (req as any).user?.role,
            actorName: (req as any).user?.email,
            score: finalScore,
            atsScore: evalPayload.atsScore ?? finalScore,
            matchLevel: evalPayload.matchLevel,
            mandatoryCompliance: complianceStr,
            mandatoryFailed: Boolean(evalPayload.mandatoryRequirementFailed),
            aiModel: (evalPayload as any).evaluator || null,
            scoringVersion: (evalPayload as any).scoringConfigVersion || null,
            isDeterministic: !(evalPayload as any).aiAssistanceEnabled,
            triggerType: 'AI_EVALUATION',
            auditData: evalPayload as any,
          });
        }
      }

      if (candUuid) {
        await updateCandidateProcessingStage(candUuid, 'completed', {
          errorMessage: null,
          evaluatedAt: new Date(),
        });
      }

      const targetId = candidateRecord.id;
      if (targetJob?.id && targetId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId)) {
        const jobOrg = targetJob.organizationId || (req as any).user?.organizationId || 'org-tasknera';
        const upsertedApp = await prisma.candidateApplication.upsert({
          where: {
            job_id_candidate_id: {
              job_id: targetJob.id,
              candidate_id: targetId
            }
          },
          update: { organizationId: jobOrg, match_score: finalScore, status: 'active' },
          create: {
            organizationId: jobOrg,
            job_id: targetJob.id,
            candidate_id: targetId,
            stage: 'SCREENING',
            match_score: finalScore,
            status: 'active'
          }
        }).catch(() => null);
        if (upsertedApp && candUuid) {
          await prisma.evaluation.updateMany({
            where: { candidateId: candUuid, jobId: targetJob.id, applicationId: null },
            data: { applicationId: upsertedApp.id },
          }).catch(() => null);
        }
      }

      // Record JD consumption in audit log (at least 1 CV evaluated against this JD)
      if (targetJob?.id) {
        const jobOrg = targetJob.organizationId || (req as any).user?.organizationId || 'org-tasknera';
        await markJdAsConsumed(targetJob.id, jobOrg, defaultUserId || undefined);
      }
    }
  } catch (evalErr: any) {
    const errMsg = evalErr?.message || 'AI evaluation failed.';
    console.warn('[CV Upload Automatic Evaluation Failed]:', errMsg);
    (candidateRecord as any).processingStage = 'failed';
    (candidateRecord as any).evaluationStatus = 'failed';
    (candidateRecord as any).scoringError = errMsg;
    (candidateRecord as any).errorMessage = errMsg;
    // Preserve any existing score when retrying, or clear unverified score on fresh failure
    const candUuid = candidateRecord.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateRecord.id)
      ? candidateRecord.id
      : null;
    if (candUuid) {
      await updateCandidateProcessingStage(candUuid, 'failed', {
        errorMessage: errMsg,
        preserveParsingStatusIfParsed: true,
      });
    }
    if (evalErr instanceof AiScoringFailedError) {
      throw evalErr;
    }
  }

  return candidateRecord;
}

/**
 * Deduplicate candidate records across verified shared identifiers
 * (id, fileHash, normalized email, normalized phone, normalized fileName).
 * Never deduplicates by candidate name alone so distinct applicants with identical names remain separate.
 */
function deduplicateCandidateRecords(records: CandidateRecord[]): CandidateRecord[] {
  const keysFor = (c: CandidateRecord): string[] => {
    const keys: string[] = [];
    if (c.id) keys.push(`id:${c.id}`);
    if (c.fileHash && c.fileHash.trim()) keys.push(`hash:${c.fileHash.trim().toLowerCase()}`);
    const em = normalizeEmail(c.email);
    if (em) keys.push(`email:${em}`);
    const ph = normalizePhone(c.phone);
    if (ph) keys.push(`phone:${ph}`);
    // Legacy memory records lacking UUID & email/hash can fallback on non-generic file name
    if ((!c.id || !/^[0-9a-f-]{36}$/i.test(c.id)) && !c.fileHash && !em && !ph) {
      const normFile = normalizeResumeFilename(c.fileName || (c as any).resume_file_url);
      if (normFile) keys.push(`file:${normFile}`);
    }
    return keys;
  };

  const unique: CandidateRecord[] = [];
  const keyToIndex = new Map<string, number>();

  for (const c of records) {
    const keys = keysFor(c);
    let existingIdx: number | undefined;
    for (const k of keys) {
      const found = keyToIndex.get(k);
      if (found !== undefined) {
        existingIdx = found;
        break;
      }
    }

    if (existingIdx !== undefined) {
      const prev = unique[existingIdx];
      const merged: CandidateRecord = {
        ...prev,
        ...c,
        email: c.email || prev.email,
        phone: c.phone || prev.phone,
        location: c.location || prev.location,
        currentTitle: c.currentTitle || prev.currentTitle,
        currentCompany: c.currentCompany || prev.currentCompany,
        fileHash: c.fileHash || prev.fileHash,
        skills: (c.skills && c.skills.length > 0) ? c.skills : prev.skills,
        experience: (c.experience && c.experience.length > 0) ? c.experience : prev.experience,
        education: (c.education && c.education.length > 0) ? c.education : prev.education,
        rawText: (c.rawText && c.rawText.length >= (prev.rawText || '').length) ? c.rawText : prev.rawText,
        parsingStatus: prev.parsingStatus === 'PARSED' && c.parsingStatus === 'FAILED' ? 'PARSED' : c.parsingStatus,
      };
      unique[existingIdx] = merged;
      for (const k of keysFor(merged)) {
        keyToIndex.set(k, existingIdx);
      }
    } else {
      const idx = unique.length;
      unique.push(c);
      for (const k of keys) {
        keyToIndex.set(k, idx);
      }
    }
  }

  return unique;
}

/**
 * Reconstruct clean readable resume text when multimodal Gemini PDF extraction returns structured data without verbatim raw_text.
 */
function buildSyntheticCvTextFromProfile(profile: Partial<CandidateParsedProfile>, fileName: string): string {
  const parts: string[] = [];
  if (profile.name) parts.push(profile.name);
  if (profile.currentTitle || profile.currentCompany) {
    parts.push([profile.currentTitle, profile.currentCompany].filter(Boolean).join(' at '));
  }
  const contact = [profile.email, profile.phone, profile.location].filter(Boolean).join(' | ');
  if (contact) parts.push(contact);
  if (profile.summary) parts.push(`Summary: ${profile.summary}`);
  if (profile.totalExperience) parts.push(`Total Experience: ${profile.totalExperience}`);
  if (profile.skills && profile.skills.length > 0) {
    parts.push(`Skills: ${profile.skills.join(', ')}`);
  }
  if (profile.experience && profile.experience.length > 0) {
    parts.push('Experience:');
    for (const ex of profile.experience) {
      parts.push(`- ${ex.title || ''} at ${ex.company || ''} (${[ex.startDate, ex.endDate].filter(Boolean).join(' - ') || ex.duration || ''}) ${ex.description || ''}`.trim());
    }
  }
  if (profile.education && profile.education.length > 0) {
    parts.push('Education:');
    for (const ed of profile.education) {
      parts.push(`- ${ed.degree || ''} ${ed.field || ''} - ${ed.institution || ''} ${ed.year || ''}`.trim());
    }
  }
  if (profile.certifications && profile.certifications.length > 0) {
    parts.push(`Certifications: ${profile.certifications.map((c: any) => (typeof c === 'string' ? c : c.name)).filter(Boolean).join(', ')}`);
  }
  return parts.join('\n').trim() || fileName;
}

/**
 * Merges Gemini AI structured CV extraction with deterministic/Python baseline extraction for maximum accuracy.
 */
function enrichProfileWithGeminiAndPython(
  structuredProfile: CandidateParsedProfile,
  geminiProfile: Partial<CandidateParsedProfile> | null | undefined,
  pythonResult: Partial<PythonDocumentResponse> | null | undefined,
  fileName: string
): CandidateParsedProfile {
  const merged: CandidateParsedProfile = { ...structuredProfile };

  if (geminiProfile) {
    if (geminiProfile.name && !isInvalidCandidateName(geminiProfile.name)) {
      merged.name = geminiProfile.name.trim();
    }
    if (geminiProfile.email && geminiProfile.email.includes('@')) {
      merged.email = geminiProfile.email.trim().toLowerCase();
    }
    if (geminiProfile.phone && geminiProfile.phone.replace(/[^0-9]/g, '').length >= 7) {
      merged.phone = geminiProfile.phone.trim();
    }
    if (geminiProfile.location && geminiProfile.location.trim()) {
      merged.location = geminiProfile.location.trim();
    }
    if (geminiProfile.currentTitle && geminiProfile.currentTitle.trim()) {
      merged.currentTitle = geminiProfile.currentTitle.trim();
    }
    if (geminiProfile.currentCompany && geminiProfile.currentCompany.trim()) {
      merged.currentCompany = geminiProfile.currentCompany.trim();
    }
    if (geminiProfile.summary && geminiProfile.summary.trim().length > 15) {
      merged.summary = geminiProfile.summary.trim();
      merged.professionalSummary = merged.summary;
    }
    if (Array.isArray(geminiProfile.experience) && geminiProfile.experience.length > 0) {
      merged.experience = geminiProfile.experience;
      if (!merged.currentTitle && geminiProfile.experience[0]?.title) {
        merged.currentTitle = geminiProfile.experience[0].title;
      }
      if (!merged.currentCompany && geminiProfile.experience[0]?.company) {
        merged.currentCompany = geminiProfile.experience[0].company;
      }
    }
    if (Array.isArray(geminiProfile.education) && geminiProfile.education.length > 0) {
      merged.education = geminiProfile.education;
    }
    if (Array.isArray(geminiProfile.projects) && geminiProfile.projects.length > 0) {
      merged.projects = geminiProfile.projects;
    }
    if (Array.isArray(geminiProfile.certifications) && geminiProfile.certifications.length > 0) {
      merged.certifications = geminiProfile.certifications;
    }
    if (Array.isArray(geminiProfile.languages) && geminiProfile.languages.length > 0) {
      merged.languages = geminiProfile.languages;
    }
    if (Array.isArray(geminiProfile.industries) && geminiProfile.industries.length > 0) {
      merged.industries = geminiProfile.industries;
    }
    if (Array.isArray(geminiProfile.tools) && geminiProfile.tools.length > 0) {
      merged.tools = Array.from(new Set([...(merged.tools || []), ...geminiProfile.tools]));
    }
    if (Array.isArray(geminiProfile.skills) && geminiProfile.skills.length > 0) {
      const combinedSkills = Array.from(new Set([...geminiProfile.skills, ...(merged.skills || [])]));
      merged.skills = combinedSkills;
      merged.technologies = combinedSkills;
    }
  }

  // Blend Python microservice extractions where helpful
  if (pythonResult) {
    if ((!merged.name || isInvalidCandidateName(merged.name)) && pythonResult.candidateName && !isInvalidCandidateName(pythonResult.candidateName)) {
      merged.name = pythonResult.candidateName.trim();
    }
    if (!merged.email && pythonResult.email && pythonResult.email.includes('@')) {
      merged.email = pythonResult.email.trim().toLowerCase();
    }
    if (!merged.phone && pythonResult.phone) {
      merged.phone = pythonResult.phone.trim();
    }
    if (pythonResult.skills && pythonResult.skills.length > 0) {
      const combinedSkills = Array.from(new Set([...(merged.skills || []), ...pythonResult.skills]));
      merged.skills = combinedSkills;
      merged.technologies = combinedSkills;
    }
    if (!merged.currentTitle && pythonResult.currentTitle) {
      merged.currentTitle = pythonResult.currentTitle.trim();
    }
    if (!merged.currentCompany && pythonResult.currentCompany) {
      merged.currentCompany = pythonResult.currentCompany.trim();
    }
    if (!merged.summary && pythonResult.summary) {
      merged.summary = pythonResult.summary.trim();
      merged.professionalSummary = merged.summary;
    }
  }

  if (isInvalidCandidateName(merged.name)) {
    merged.name = cleanFileNameForDisplay(fileName);
  }

  // Reconcile accurate experience tenure across non-overlapping roles, Gemini tenure, Python tenure, and heuristic tenure
  let bestMonths = 0;
  if (Array.isArray(merged.experience) && merged.experience.length > 0) {
    const nonOverlap = calculateNonOverlappingExperienceMonths(merged.experience.map(e => ({
      title: e.title || '',
      company: e.company || '',
      startDate: e.startDate,
      endDate: e.endDate,
      duration: e.duration || '',
    })));
    bestMonths = Math.max(bestMonths, nonOverlap.totalMonths);
  }
  if (geminiProfile?.totalExperienceMonths && geminiProfile.totalExperienceMonths > 0) {
    bestMonths = Math.max(bestMonths, geminiProfile.totalExperienceMonths);
  } else if (geminiProfile?.totalExperience) {
    bestMonths = Math.max(bestMonths, parseTenureStringToMonthsAndYears(geminiProfile.totalExperience).totalMonths);
  }
  if (pythonResult?.yearsOfExperience) {
    bestMonths = Math.max(bestMonths, parseTenureStringToMonthsAndYears(pythonResult.yearsOfExperience).totalMonths);
  }
  const heuristicTenure = parseTenureStringToMonthsAndYears(merged.totalExperience);
  bestMonths = Math.max(bestMonths, heuristicTenure.totalMonths);

  if (bestMonths > 0) {
    const formatted = formatNumericExperience(bestMonths);
    const bestYears = parseFloat((bestMonths / 12).toFixed(1));
    merged.totalExperience = formatted;
    merged.relevantExperience = formatted;
    merged.totalExperienceYears = bestYears;
    merged.totalExperienceMonths = bestMonths;
  }

  return merged;
}

/**
 * Loads original uploaded resume bytes from RESUME_STORAGE_DIR for retry/recovery flows.
 */
function findStoredResumeBuffer(candidateId?: string, fileHash?: string | null, fileName?: string | null): Buffer | null {
  try {
    if (!fs.existsSync(RESUME_STORAGE_DIR)) return null;
    const ext = (fileName ? path.extname(fileName) : '.pdf').toLowerCase() || '.pdf';
    const baseName = fileName ? path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_') : '';
    const candidates: string[] = [];
    if (fileHash) candidates.push(path.join(RESUME_STORAGE_DIR, `${fileHash}${ext}`), path.join(RESUME_STORAGE_DIR, `${fileHash}.pdf`));
    if (candidateId && baseName) candidates.push(path.join(RESUME_STORAGE_DIR, `${candidateId}_${baseName}`));
    if (candidateId) candidates.push(path.join(RESUME_STORAGE_DIR, `${candidateId}${ext}`), path.join(RESUME_STORAGE_DIR, `${candidateId}.pdf`));

    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const buf = fs.readFileSync(p);
        if (buf.length > 0) return buf;
      }
    }
  } catch { }
  return null;
}

/**
 * Persists child candidate records (skills, experiences, education) idempotently in Prisma.
 */
async function persistCandidateChildRecords(targetId: string, record: CandidateParsedProfile): Promise<void> {
  return syncCandidateChildRelations(targetId, record);
}

const RESUME_STORAGE_DIR = process.env.VERCEL
  ? path.resolve('/tmp', 'uploads', 'resumes')
  : path.resolve(process.cwd(), 'uploads', 'resumes');

/**
 * Persists the exact uploaded file buffer lazily without top-level FS writes on cold start.
 */
const persistOriginalResumeFile = (buffer: Buffer, fileName: string, candidateId?: string, fileHash?: string) => {
  if (!buffer || buffer.length === 0) return;
  try {
    if (!fs.existsSync(RESUME_STORAGE_DIR)) {
      fs.mkdirSync(RESUME_STORAGE_DIR, { recursive: true });
    }
    const ext = (path.extname(fileName) || '.pdf').toLowerCase();
    const baseName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');

    // Key solely by unique fileHash / candidateId to prevent cross-tenant filename collisions
    if (fileHash) {
      fs.writeFileSync(path.join(RESUME_STORAGE_DIR, `${fileHash}${ext}`), buffer);
    }

    if (candidateId) {
      fs.writeFileSync(path.join(RESUME_STORAGE_DIR, `${candidateId}${ext}`), buffer);
      fs.writeFileSync(path.join(RESUME_STORAGE_DIR, `${candidateId}_${baseName}`), buffer);
    }
  } catch (err) {
    console.warn('[Resume Storage Error]: Failed to save uploaded resume file to disk:', err);
  }
};

/**
 * Bulk upload CVs for a specific job
 * POST /api/jobs/:jobId/candidates/upload
 * Supports multi-part form data array of file inputs ('files' or 'files[]')
 */
export const uploadCandidateCVs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const callerRole = req.user?.role || 'MEMBER';
    const isSuperAdmin = callerRole === 'SUPER_ADMIN';
    const isClientAdmin = callerRole === 'CLIENT_ADMIN' || callerRole === 'ADMIN';
    const userOrgId = req.user?.organizationId || 'org-tasknera';
    const currentUserId = req.user?.userId || req.user?.id || null;
    const defaultUserId = currentUserId;

    const paramJobId = String(req.params.jobId || req.body?.jobId || '').trim();
    const isPoolUpload = !paramJobId || paramJobId.toLowerCase() === 'pool' || paramJobId === 'all';
    const jobId = isPoolUpload ? 'pool' : paramJobId;
    const dbJobId = (!isPoolUpload && jobId && jobId !== 'pool' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) ? jobId : null;
    const idempotencyKey = String(req.headers['x-idempotency-key'] || req.body?.uploadId || req.body?.idempotencyKey || '').trim();

    if (idempotencyKey) {
      const cachedResponse = await getIdempotentUploadResult(`${jobId}:${idempotencyKey}`, userOrgId);
      const cachedFailed =
        cachedResponse?.body?.processingStatus === 'FAILED' ||
        cachedResponse?.body?.candidate?.parsingStatus === 'FAILED' ||
        cachedResponse?.body?.candidate?.processingStage === 'failed' ||
        (Number(cachedResponse?.body?.failedCount || 0) > 0 && Number(cachedResponse?.body?.successfulCount || 0) === 0);
      if (cachedResponse && cachedResponse.body && !cachedFailed) {
        console.log(`[Idempotency Hit] Returning previous upload result for key=${idempotencyKey}`);
        res.status(cachedResponse.status || 200).json({ ...cachedResponse.body, idempotentReplay: true });
        return;
      }
    }

    // Verify job belongs to user's organization
    if (dbJobId) {
      const jobRecord = await prisma.job.findUnique({ where: { id: dbJobId }, select: { created_by: true, organizationId: true } });
      if (!jobRecord) {
        res.status(404).json({ error: 'Job requisition not found' });
        return;
      }
      if (!isSuperAdmin) {
        const jobOrg = jobRecord.organizationId || 'org-tasknera';
        if (!isSameOrgOrInternalTasknera(jobOrg, userOrgId)) {
          res.status(403).json({ error: 'Forbidden: Cannot upload candidates to another company job requisition.' });
          return;
        }
      }
    }

    // Support files from multer array, any fields, or single file fallback
    let files: Express.Multer.File[] = [];
    if (Array.isArray(req.files)) {
      files = req.files;
    } else if (req.files && typeof req.files === 'object') {
      // If multer.fields was used
      const filesObj = req.files as Record<string, Express.Multer.File[]>;
      for (const fieldKey of Object.keys(filesObj)) {
        if (Array.isArray(filesObj[fieldKey])) {
          files.push(...filesObj[fieldKey]);
        }
      }
    } else if (req.file) {
      files = [req.file];
    }

    if (!files || files.length === 0) {
      res.status(400).json({ error: 'No files provided for candidate CV upload. Ensure field is named "files" or "files[]"' });
      return;
    }

    console.log(`\n=============================================================`);
    console.log(`[Batch CV Upload] Received ${files.length} file(s) for Job ID: ${jobId}`);
    console.log(`=============================================================`);

    let existingCandidates: CandidateRecord[] = CANDIDATE_STORE.get(jobId) || [];
    if (!existingCandidates.length && DEFAULT_INITIAL_CANDIDATES[jobId]) {
      existingCandidates = [...DEFAULT_INITIAL_CANDIDATES[jobId]];
      CANDIDATE_STORE.set(jobId, existingCandidates);
    }
    // Filter existingCandidates by tenant organization
    existingCandidates = existingCandidates.filter(c => isSuperAdmin || (c.organizationId || 'org-tasknera') === userOrgId);

    // Helper to process a single CV file with concurrency lock, centralized identity resolution, extraction, and evaluation
    const processSingleCvFile = async (file: Express.Multer.File): Promise<{
      candidate: CandidateRecord;
      candidateId: string;
      singleFileResponse?: { status: number; body: any };
    }> => {
      const fileName = decodeUploadedFileName(file.originalname || 'uploaded_cv.pdf');
      const fileSize = file.size;
      const fileMime = file.mimetype || 'application/pdf';
      const fileHash = crypto.createHash('sha256').update(file.buffer).digest('hex');
      const fileMd5 = crypto.createHash('md5').update(file.buffer).digest('hex');

      return withIdentityLock([`org:${userOrgId}:file:${fileHash}`], async () => {
        console.log(`\n--- [Processing File] ${fileName} (${fileSize} bytes, Hash: ${fileHash.substring(0, 10)}) ---`);

        if (file.buffer) {
          await persistResumeBinary({
            buffer: file.buffer,
            fileName,
            mimeType: fileMime,
            fileHash,
            orgId: userOrgId,
            userId: defaultUserId || undefined,
          });
        }

        const isValidProfile = (p: any): boolean => {
          if (!p) return false;
          const status = p.parsingStatus || p.status || p.parsing_status;
          if (status === 'FAILED' || status === 'failed' || status === 'PROCESSING' || status === 'processing' || status === 'UPLOADED') return false;
          const txt = p.rawText || p.raw_text || '';
          const quality = validateCvTextQuality(txt);
          return quality.isValid;
        };

        // Fast-path exact fileHash match in memory or DB (only if already valid/parsed)
        let existingInJob: CandidateRecord | undefined = existingCandidates.find(c =>
          c.fileHash && (c.fileHash === fileHash || c.fileHash === fileMd5)
        );
        if (existingInJob && !isValidProfile(existingInJob)) {
          existingCandidates = existingCandidates.filter(c => c !== existingInJob);
          CANDIDATE_STORE.set(jobId, existingCandidates);
          existingInJob = undefined;
        }

        let existingDbCandidate: any = null;
        if (!existingInJob) {
          existingDbCandidate = await prisma.candidate.findFirst({
            where: {
              ...(isSuperAdmin ? {} : { organizationId: { in: ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c', userOrgId] } }),
              AND: [ACTIVE_RECORD_FILTER],
              OR: [{ file_hash: fileHash }, { file_hash: fileMd5 }],
            },
            include: {
              user: { select: { name: true, email: true } },
              applications: true,
              experiences: true,
              education: true,
              skills: true,
            },
          }).catch(() => null);
        }

        let dbCandidateId: string | null = null;
        if (existingDbCandidate && !isValidProfile(existingDbCandidate)) {
          dbCandidateId = existingDbCandidate.id;
          existingDbCandidate = null;
        }

        const existingProfile = (existingDbCandidate && isValidProfile(existingDbCandidate)) ? {
          id: existingDbCandidate.id,
          candidateCode: existingDbCandidate.candidateCode || undefined,
          jobId,
          organizationId: userOrgId,
          name: existingDbCandidate.name,
          email: existingDbCandidate.email,
          phone: existingDbCandidate.phone,
          location: existingDbCandidate.location,
          totalExperience: existingDbCandidate.total_experience,
          relevantExperience: existingDbCandidate.total_experience,
          currentTitle: existingDbCandidate.current_title,
          currentCompany: existingDbCandidate.current_company,
          summary: existingDbCandidate.summary,
          professionalSummary: existingDbCandidate.summary,
          skills: existingDbCandidate.skills?.map((s: any) => s.skill) || [],
          technologies: existingDbCandidate.skills?.map((s: any) => s.skill) || [],
          tools: [],
          industries: [],
          education: existingDbCandidate.education?.map((e: any) => ({
            degree: e.degree,
            institution: e.institution,
            field: e.field,
            year: e.start_year ? `${e.start_year}` : undefined,
          })) || [],
          certifications: [],
          languages: [],
          experience: existingDbCandidate.experiences?.map((ex: any) => ({
            title: ex.title,
            company: ex.company,
            startDate: ex.start_date,
            endDate: ex.end_date,
            duration: ex.duration,
            description: ex.description,
          })) || [],
          responsibilities: [],
          achievements: [],
          projects: [],
          rawText: existingDbCandidate.raw_text || '',
          parsingStatus: 'PARSED' as const,
          validationErrors: [],
          parsingMetadata: {
            fileName,
            fileType: fileMime,
            pageCount: 1,
            extractionMethod: 'database-duplicate',
            ocrUsed: false,
            characterCount: (existingDbCandidate.raw_text || '').length,
            wordCount: 0,
          },
          fileName,
          fileSize,
          fileHash,
          uploadedAt: existingDbCandidate.created_at.toISOString(),
          isDuplicate: true,
        } : (existingInJob && isValidProfile(existingInJob) && isUuid(existingInJob.id) ? existingInJob : null);

      if (existingProfile) {
        console.log(`[CV Processing] Existing CV detected for: ${fileName}.`);
        const existingCandId = existingDbCandidate?.id || existingProfile.id;

        if (file.buffer && isUuid(existingCandId)) {
          await persistResumeBinary({
            buffer: file.buffer,
            fileName,
            mimeType: fileMime,
            candidateId: existingCandId,
            fileHash,
            orgId: userOrgId,
            userId: defaultUserId || undefined,
          }).catch(() => null);
        }

        // 1. If uploading to Talent Pool and candidate already exists:
        if (isPoolUpload) {
          console.log(`[Batch Upload] jobId=${jobId} file=${fileName} size=${fileSize} status=duplicate`);
          const existingCode = existingDbCandidate?.candidateCode || (existingProfile as any)?.candidateCode || '';
          const existingOwner = existingDbCandidate?.user?.name || existingDbCandidate?.user?.email || '';
          const poolDupMessage = `Already in Candidate Database${existingCode ? ` (${existingCode})` : ''}${existingOwner ? ` — uploaded by ${existingOwner}` : ''}. Duplicate skipped.`;
          const dupCandidate: CandidateRecord = {
            ...existingProfile,
            jobId: 'pool',
            isDuplicate: true,
            parsingStatus: 'DUPLICATE' as any,
            errorMessage: poolDupMessage,
            fileName,
            fileSize,
            fileHash,
          };
          saveCandidateToPersistentPool(dupCandidate);
          const poolList = CANDIDATE_STORE.get('pool') || [];
          if (!poolList.some(c => c.id === dupCandidate.id)) {
            poolList.unshift(dupCandidate);
            CANDIDATE_STORE.set('pool', poolList);
          }

          if (files.length === 1) {
            return {
              candidate: dupCandidate,
              candidateId: existingCandId,
              singleFileResponse: {
                status: 200,
                body: {
                  status: 'duplicate',
                  message: poolDupMessage,
                  isDuplicate: true,
                  candidate: dupCandidate,
                  candidates: [dupCandidate],
                  allCandidates: existingCandidates
                }
              }
            };
          }
          return { candidate: dupCandidate, candidateId: existingCandId };
        }

        // 2. If uploading to a specific Job:
        const isAlreadyInJob = existingInJob || (existingDbCandidate && (
          existingDbCandidate.job_id === jobId ||
          (existingDbCandidate.applications && existingDbCandidate.applications.some((a: any) => a.job_id === jobId))
        ));

        if (isAlreadyInJob) {
          if (existingProfile && !(existingProfile as any).matchScore && jobId !== 'pool') {
            await evaluateAndEnrichCandidateRecord(existingProfile, jobId, req, defaultUserId);
          }

          console.log(`[Batch Upload] jobId=${jobId} file=${fileName} size=${fileSize} status=duplicate`);
          const dupCandidate: CandidateRecord = {
            ...existingProfile,
            jobId,
            isDuplicate: true,
            parsingStatus: (existingProfile?.parsingStatus || 'PARSED') as any,
            errorMessage: 'This CV is already uploaded to this JD.',
            fileName,
            fileSize,
            fileHash,
          };
          saveCandidateToPersistentPool(dupCandidate);
          const poolList = CANDIDATE_STORE.get('pool') || [];
          if (!poolList.some(c => c.id === dupCandidate.id)) {
            poolList.unshift(dupCandidate);
            CANDIDATE_STORE.set('pool', poolList);
          }

          if (files.length === 1) {
            return {
              candidate: dupCandidate,
              candidateId: existingCandId,
              singleFileResponse: {
                status: 200,
                body: {
                  status: 'duplicate',
                  message: 'This CV is already uploaded to this JD.',
                  isDuplicate: true,
                  candidate: dupCandidate,
                  candidates: [dupCandidate],
                  allCandidates: existingCandidates
                }
              }
            };
          }
          return { candidate: dupCandidate, candidateId: existingCandId };
        }

        // Candidate exists in database / pool but NOT in this job yet -> Link to this job via Application without duplicating candidate row
        try {
          if (existingCandId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(existingCandId) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
            await (prisma as any).candidateApplication.upsert({
              where: {
                job_id_candidate_id: {
                  job_id: jobId,
                  candidate_id: existingCandId
                }
              },
              update: {
                stage: 'PARSED',
                status: 'active'
              },
              create: {
                job_id: jobId,
                candidate_id: existingCandId,
                stage: 'PARSED',
                status: 'active'
              }
            }).catch(() => null);

            await ensureInitialHiringActivity(jobId, existingCandId, userOrgId, req.user);
          }
        } catch (linkErr) {
          console.warn('[CV Upload] Link existing candidate to job note:', linkErr);
        }

        const linkedRecord: CandidateRecord = {
          ...existingProfile,
          jobId,
          organizationId: userOrgId,
          isDuplicate: false,
          parsingStatus: 'PARSED',
          fileName,
          fileSize,
          fileHash,
          uploadedAt: new Date().toISOString()
        };

        // Automatically evaluate linked candidate against this job requisition!
        await evaluateAndEnrichCandidateRecord(linkedRecord, jobId, req, defaultUserId).catch((err) => {
          console.warn('[Linked Candidate Evaluation Notice]:', err?.message || err);
        });

        existingCandidates.unshift(linkedRecord);

        if (files.length === 1) {
          return {
            candidate: linkedRecord,
            candidateId: existingCandId,
            singleFileResponse: {
              status: 200,
              body: {
                status: 'success',
                message: 'Candidate added to this position successfully (reused existing verified profile)',
                candidate: linkedRecord,
                candidates: [linkedRecord],
                allCandidates: existingCandidates
              }
            }
          };
        }
        return { candidate: linkedRecord, candidateId: existingCandId };
      }

      const candidateId = `cand-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      // Extract & resolve identity strictly through resolveOrCreateCandidateInDb AFTER extraction
      // so concurrent/duplicate uploads never create extra initial rows before email/phone/hash checks.

      try {
        // Step 1: Extract text via Python FastAPI Document processor
        console.log(`[CV Processing Step 1] Extracting document text for ${fileName}...`);
        const pythonResult: PythonDocumentResponse = await extractDocumentTextViaPython(
          file.buffer,
          fileName,
          fileMime
        );

        let rawText = '';
        let extractionMethod = pythonResult.extractionMethod || 'direct-text';
        let pageCount = pythonResult.pageCount || 1;
        let ocrUsed = pythonResult.ocrUsed || false;
        let charCount = pythonResult.characterCount || 0;
        let wordCount = pythonResult.wordCount || 0;

        if (pythonResult.success && pythonResult.text && pythonResult.text.trim().length > 20) {
          rawText = pythonResult.normalizedText || pythonResult.text;
        }

        // Secondary fallback to local extractor if pythonResult was insufficient or empty
        if (!rawText || rawText.trim().length < 20) {
          console.log(`[CV Processing Fallback] Attempting direct local extraction for ${fileName}...`);
          const localFallback = await extractDocumentTextLocally(file.buffer, fileName, fileMime);
          if (localFallback.text && localFallback.text.trim().length > 20) {
            rawText = localFallback.normalizedText || localFallback.text;
            extractionMethod = localFallback.extractionMethod;
            pageCount = localFallback.pageCount;
            charCount = localFallback.characterCount;
            wordCount = localFallback.wordCount;
            ocrUsed = localFallback.ocrUsed;
          }
        }

        // Tertiary AI multimodal fallback for scanned/image/complex PDFs
        let geminiProfile: Partial<CandidateParsedProfile> | null = null;
        const isPdfUpload = fileMime === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');
        if ((!rawText || !validateCvTextQuality(rawText).isValid) && isPdfUpload && file.buffer) {
          console.log(`[CV Processing Multimodal] Invoking Gemini multimodal PDF reader for ${fileName}...`);
          const pdfGemini = await extractCvFromPdfWithGemini(file.buffer, fileName);
          if (pdfGemini.success && pdfGemini.profile) {
            geminiProfile = pdfGemini.profile;
            const candidateText = pdfGemini.rawText && pdfGemini.rawText.trim().length >= 25
              ? pdfGemini.rawText.trim()
              : buildSyntheticCvTextFromProfile(pdfGemini.profile, fileName);
            if (candidateText.trim().length >= 25) {
              rawText = candidateText;
              extractionMethod = 'gemini-multimodal-pdf';
              ocrUsed = true;
              charCount = rawText.length;
              wordCount = rawText.split(/\s+/).filter(Boolean).length;
            }
          }
        }

        // Step 2: Quality validation of raw extracted text
        const textQuality = validateCvTextQuality(rawText || '');
        console.log(`[CV Processing Step 2] Extracted ${(rawText || '').length} chars. Quality check valid: ${textQuality.isValid} (Reason: ${textQuality.reason || 'OK'})`);

        if (!rawText || !textQuality.isValid) {
          console.warn(`[CV Processing FAILED] Rejected document ${fileName}: ${textQuality.reason || 'Insufficient text'}`);
          const failRecord: CandidateRecord = {
            id: dbCandidateId || candidateId,
            jobId,
            organizationId: userOrgId,
            name: cleanFileNameForDisplay(fileName),
            email: null,
            phone: null,
            location: null,
            currentTitle: null,
            currentCompany: null,
            totalExperience: null,
            relevantExperience: null,
            summary: null,
            skills: [],
            technologies: [],
            tools: [],
            industries: [],
            education: [],
            certifications: [],
            languages: [],
            experience: [],
            responsibilities: [],
            achievements: [],
            projects: [],
            sourceEvidence: {},
            rawText: rawText || '',
            parsingStatus: 'FAILED',
            errorMessage: textQuality.reason || 'Extracted document text was unreadable or failed validation.',
            validationErrors: [textQuality.reason || 'Failed quality threshold check.'],
            parsingMetadata: {
              fileName,
              fileType: fileMime,
              pageCount,
              extractionMethod: `${extractionMethod}-rejected`,
              ocrUsed,
              characterCount: charCount,
              wordCount,
            },
            fileName,
            fileSize,
            fileHash,
            uploadedAt: new Date().toISOString(),
          };

          if (dbCandidateId) {
            await prisma.candidate.update({
              where: { id: dbCandidateId },
              data: {
                parsing_status: 'FAILED',
                error_message: textQuality.reason || 'Extracted document text was unreadable',
                raw_text: rawText || '',
              }
            }).catch(() => null);
          }

          console.warn(`[Batch Upload] jobId=${jobId} file=${fileName} size=${fileSize} status=failed reason="${textQuality.reason || 'Insufficient readable text'}"`);
          existingCandidates = deduplicateCandidateRecords([failRecord, ...existingCandidates]);
          return { candidate: failRecord, candidateId: dbCandidateId || candidateId };
        }

        // Step 3: Extract structured fields (Gemini AI primary + deterministic baseline)
        if (!geminiProfile) {
          const geminiTextTimeoutMs = (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) ? 14000 : 22000;
          const geminiTextRes = await Promise.race([
            extractCvWithGemini(rawText, fileName),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), geminiTextTimeoutMs)),
          ]);
          if (geminiTextRes && geminiTextRes.success && geminiTextRes.profile) {
            geminiProfile = geminiTextRes.profile;
            extractionMethod = `${extractionMethod}+gemini-ai`;
          }
        }

        const baseStructuredProfile = extractStructuredCandidateFromText(rawText, fileName, {
          fileType: fileMime,
          pageCount,
          extractionMethod,
          ocrUsed,
          characterCount: charCount,
          wordCount,
        });

        const structuredProfile = enrichProfileWithGeminiAndPython(
          baseStructuredProfile,
          geminiProfile,
          pythonResult,
          fileName
        );

        // Step 3b: Centralized Candidate Resolution & Creation (Email, Phone, SHA-256 Hash — never name alone)
        const resolvedNameFallback = structuredProfile.name && !isInvalidCandidateName(structuredProfile.name)
          ? structuredProfile.name.trim()
          : cleanFileNameForDisplay(fileName);

        let finalDbId = dbCandidateId || candidateId;
        let assignedCode: string | undefined;
        const uploadSource = String(req.body?.source || (jobId === 'pool' ? 'resume_upload' : 'bulk_upload')).trim();
        const extractedComp = extractCompensationAndNoticeFromText(rawText);
        const curCtc = String(req.body?.currentCtc || '').trim() || extractedComp.currentCtc;
        const expCtc = String(req.body?.expectedCtc || '').trim() || extractedComp.expectedCtc;
        const nPeriod = String(req.body?.noticePeriod || '').trim() || extractedComp.noticePeriod;
        const nDays = parseNoticePeriodDays(nPeriod) ?? extractedComp.noticePeriodDays;

        if (defaultUserId) {
          const resolution = await resolveOrCreateCandidateInDb({
            organizationId: userOrgId,
            jobId,
            createdBy: defaultUserId,
            candidateId: dbCandidateId,
            fileHash,
            fileMd5,
            fileName,
            source: uploadSource,
            profile: structuredProfile,
            rawText,
            processingStage: 'extracted',
          });

          finalDbId = resolution.candidate.id;
          assignedCode = resolution.candidate.candidateCode || undefined;

          if (!assignedCode || curCtc || expCtc || nPeriod) {
            for (let codeTry = 0; codeTry < 4; codeTry++) {
              if (!assignedCode) {
                assignedCode = await generateNextCandidateCode(resolution.candidate.organizationId || userOrgId);
              }
              try {
                await prisma.candidate.update({
                  where: { id: finalDbId },
                  data: {
                    ...(resolution.candidate.candidateCode ? {} : { candidateCode: assignedCode }),
                    ...(curCtc && !resolution.candidate.currentCtc ? { currentCtc: curCtc } : {}),
                    ...(expCtc && !resolution.candidate.expectedCtc ? { expectedCtc: expCtc } : {}),
                    ...(nPeriod && !resolution.candidate.noticePeriod ? { noticePeriod: nPeriod, noticePeriodDays: nDays } : {}),
                  },
                });
                break;
              } catch (updErr: any) {
                if (isPrismaUniqueConstraintError(updErr, 'org_code') || isPrismaUniqueConstraintError(updErr, 'candidate_code')) {
                  invalidateSequenceCache({
                    organizationId: resolution.candidate.organizationId || userOrgId,
                    entity: 'CANDIDATE',
                    prefix: 'CAND',
                  });
                  assignedCode = undefined;
                  continue;
                }
                break;
              }
            }
          }

          if (resolution.isDuplicateInTargetJob) {
            if (file.buffer && isUuid(finalDbId) && !resolution.candidate?.resume_file_url) {
              await persistResumeBinary({
                buffer: file.buffer,
                fileName,
                mimeType: fileMime,
                candidateId: finalDbId,
                fileHash,
                orgId: userOrgId,
                userId: defaultUserId || undefined,
              }).catch(() => null);
            }
            const dupCode = resolution.candidate?.candidateCode || assignedCode || '';
            const dupOwner = resolution.candidate?.user?.name || resolution.candidate?.user?.email || '';
            const dupMessage = isPoolUpload
              ? `Already in Candidate Database${dupCode ? ` (${dupCode})` : ''}${dupOwner ? ` — uploaded by ${dupOwner}` : ''}. Duplicate skipped.`
              : `This candidate${dupCode ? ` (${dupCode})` : ''} is already uploaded to this JD.`;
            const dupRecord: CandidateRecord = {
              ...mapDbCandidateToRecord(resolution.candidate, jobId),
              isDuplicate: true,
              parsingStatus: 'DUPLICATE' as any,
              errorMessage: dupMessage,
              fileName,
              fileSize,
              fileHash,
            };
            console.log(`[Batch Upload] jobId=${jobId} file=${fileName} status=duplicate outcome=${resolution.outcome}`);
            if (files.length === 1) {
              return {
                candidate: dupRecord,
                candidateId: finalDbId,
                singleFileResponse: {
                  status: 200,
                  body: {
                    status: 'duplicate',
                    message: dupMessage,
                    isDuplicate: true,
                    candidate: dupRecord,
                    candidates: [dupRecord],
                    allCandidates: existingCandidates,
                  }
                }
              };
            }
            return { candidate: dupRecord, candidateId: finalDbId };
          }
        }

        const actualUser = (req as any).user?.userId || (req as any).user?.id;
        const uploaderId = actualUser || defaultUserId || undefined;
        const newRecord: CandidateRecord = {
          id: finalDbId,
          candidateCode: assignedCode,
          jobId,
          organizationId: userOrgId,
          ...structuredProfile,
          name: resolvedNameFallback,
          currentCtc: curCtc || undefined,
          expectedCtc: expCtc || undefined,
          noticePeriod: nPeriod || undefined,
          noticePeriodDays: nDays,
          processingStage: 'extracted',
          fileName,
          fileSize,
          fileHash,
          uploadedAt: new Date().toISOString(),
          uploadedBy: uploaderId,
          createdBy: uploaderId,
          source: uploadSource,
        };

        await Promise.all([
          file.buffer
            ? persistResumeBinary({
                buffer: file.buffer,
                fileName,
                mimeType: fileMime,
                candidateId: newRecord.id,
                fileHash,
                orgId: userOrgId,
                userId: uploaderId,
              })
            : Promise.resolve(),
          persistCandidateChildRecords(newRecord.id, newRecord),
          dbJobId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(newRecord.id)
            ? ensureInitialHiringActivity(dbJobId, newRecord.id, userOrgId, req.user)
            : Promise.resolve(),
        ]);

        // Automatically evaluate candidate against job requirements ONLY AFTER extraction succeeded
        if (jobId && jobId !== 'pool') {
          try {
            await evaluateAndEnrichCandidateRecord(newRecord, jobId, req, defaultUserId);
          } catch (evalErr: any) {
            // Preserve candidate record in DB with explicit failed stage — do NOT assign a fake score
            newRecord.processingStage = 'failed';
            newRecord.evaluationStatus = 'failed';
            newRecord.scoringError = evalErr?.message || 'AI evaluation failed';
            newRecord.errorMessage = newRecord.scoringError;
            console.warn('[Evaluation Notice] Scoring failed (candidate saved for retry):', newRecord.scoringError);
          }
        } else {
          newRecord.processingStage = 'completed';
        }

        console.log(`[Batch Upload] jobId=${jobId} file=${fileName} size=${fileSize} status=success`);
        existingCandidates = deduplicateCandidateRecords([newRecord, ...existingCandidates]);

        // Keep candidate attached to poolStore so it's always queryable in candidate pool
        const poolStore = CANDIDATE_STORE.get('pool') || [];
        const existingIdx = poolStore.findIndex(c => c.id === newRecord.id || (newRecord.fileHash && c.fileHash === newRecord.fileHash));
        if (existingIdx >= 0) {
          poolStore[existingIdx] = { ...poolStore[existingIdx], ...newRecord };
        } else {
          poolStore.unshift({ ...newRecord });
        }
        CANDIDATE_STORE.set('pool', poolStore);
        saveCandidateToPersistentPool(newRecord);
        if (newRecord.fileHash) GLOBAL_CANDIDATES.set(newRecord.fileHash, newRecord);
        GLOBAL_CANDIDATES.set(newRecord.id, newRecord);

        return { candidate: newRecord, candidateId: newRecord.id };
      } catch (err: any) {
        console.error(`[Batch Upload] jobId=${jobId} file=${fileName} size=${fileSize} status=failed reason="${err.message || 'Processing error'}"`);
        const errRecord: CandidateRecord = {
          id: dbCandidateId || candidateId,
          jobId,
          organizationId: userOrgId,
          name: cleanFileNameForDisplay(fileName),
          email: null,
          phone: null,
          location: null,
          currentTitle: null,
          currentCompany: null,
          totalExperience: null,
          relevantExperience: null,
          summary: null,
          skills: [],
          technologies: [],
          tools: [],
          industries: [],
          education: [],
          certifications: [],
          languages: [],
          experience: [],
          responsibilities: [],
          achievements: [],
          projects: [],
          sourceEvidence: {},
          rawText: '',
          parsingStatus: 'FAILED',
          errorMessage: `Processing error: ${err.message || 'Unknown error'}`,
          validationErrors: [err.message || 'Unknown processing error'],
          parsingMetadata: {
            fileName,
            fileType: fileMime,
            pageCount: 0,
            extractionMethod: 'error',
            ocrUsed: false,
            characterCount: 0,
            wordCount: 0,
          },
          fileName,
          fileSize,
          fileHash,
          uploadedAt: new Date().toISOString(),
        };

        if (dbCandidateId) {
          await prisma.candidate.update({
            where: { id: dbCandidateId },
            data: {
              parsing_status: 'FAILED',
              error_message: err.message || 'Processing error',
            }
          }).catch(() => null);
        }

        existingCandidates.unshift(errRecord);
        return { candidate: errRecord, candidateId: dbCandidateId || candidateId };
      }
      }); // End withIdentityLock
    };

    // Single-file upload fast-path
    if (files.length === 1) {
      const singleResult = await processSingleCvFile(files[0]);
      if (singleResult.singleFileResponse) {
        const respBody = singleResult.singleFileResponse.body;
        const isFailedSingleResp =
          respBody?.processingStatus === 'FAILED' ||
          respBody?.candidate?.parsingStatus === 'FAILED' ||
          respBody?.candidate?.processingStage === 'failed';
        if (idempotencyKey && !isFailedSingleResp) {
          await saveIdempotentUploadResult(`${jobId}:${idempotencyKey}`, userOrgId, singleResult.singleFileResponse, currentUserId);
        }
        res.status(singleResult.singleFileResponse.status).json(singleResult.singleFileResponse.body);
        return;
      }
      CANDIDATE_STORE.set(jobId, existingCandidates);
      if (dbJobId) {
        markJdAsConsumed(dbJobId, userOrgId, currentUserId || undefined).catch(() => null);
      }
      const singleBody = {
        success: true,
        jobId,
        uploadedCount: 1,
        successfulCount: singleResult.candidate.parsingStatus === 'PARSED' ? 1 : 0,
        failedCount: singleResult.candidate.parsingStatus === 'FAILED' || singleResult.candidate.processingStage === 'failed' ? 1 : 0,
        candidateIds: [singleResult.candidateId],
        processingStatus: singleResult.candidate.processingStage === 'failed' ? 'FAILED' : 'COMPLETED',
        candidate: singleResult.candidate,
        candidates: [singleResult.candidate],
        allCandidates: existingCandidates
      };
      const isSingleUploadOk =
        singleResult.candidate.parsingStatus === 'PARSED' &&
        singleResult.candidate.processingStage !== 'failed';
      if (idempotencyKey && isSingleUploadOk) {
        await saveIdempotentUploadResult(`${jobId}:${idempotencyKey}`, userOrgId, { status: 201, body: singleBody }, currentUserId);
      }
      res.status(201).json(singleBody);
      return;
    }

    // Multi-file bulk upload with bounded concurrency (3 parallel workers)
    const BATCH_CONCURRENCY = Math.min(3, files.length);
    const processedCandidates: CandidateRecord[] = [];
    const candidateIds: string[] = [];
    let cursor = 0;

    console.log(`[Batch Processing] Launching ${BATCH_CONCURRENCY} concurrent workers for ${files.length} CV files...`);

    const worker = async () => {
      while (cursor < files.length) {
        const fileIdx = cursor++;
        const file = files[fileIdx];
        if (!file) break;

        try {
          const result = await processSingleCvFile(file);
          processedCandidates.push(result.candidate);
          candidateIds.push(result.candidateId);
        } catch (fileErr: any) {
          console.error(`[Batch Worker Error] Failed processing ${file.originalname}:`, fileErr);
          const errRec: CandidateRecord = {
            id: `cand-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
            jobId,
            organizationId: userOrgId,
            name: cleanFileNameForDisplay(file.originalname),
            email: null,
            phone: null,
            location: null,
            currentTitle: null,
            currentCompany: null,
            totalExperience: null,
            relevantExperience: null,
            summary: null,
            fileName: file.originalname,
            fileSize: file.size,
            uploadedAt: new Date().toISOString(),
            parsingStatus: 'FAILED',
            errorMessage: fileErr.message || 'Processing error',
            validationErrors: [fileErr.message || 'Processing error'],
            skills: [],
            technologies: [],
            tools: [],
            industries: [],
            education: [],
            certifications: [],
            languages: [],
            experience: [],
            responsibilities: [],
            achievements: [],
            projects: [],
            sourceEvidence: {},
            rawText: '',
            parsingMetadata: {
              fileName: file.originalname,
              fileType: file.mimetype || 'application/pdf',
              pageCount: 0,
              extractionMethod: 'error',
              ocrUsed: false,
              characterCount: 0,
              wordCount: 0
            }
          };
          processedCandidates.push(errRec);
        }
      }
    };

    const workers = Array.from({ length: BATCH_CONCURRENCY }, () => worker());
    await Promise.all(workers);

    CANDIDATE_STORE.set(jobId, existingCandidates);
    if (dbJobId) {
      markJdAsConsumed(dbJobId, userOrgId, currentUserId || undefined).catch(() => null);
    }

    // Return aggregated response for real-time frontend feedback
    const duplicateCount = processedCandidates.filter(
      c => c.isDuplicate || (c.parsingStatus as string) === 'DUPLICATE'
    ).length;
    res.status(201).json({
      success: true,
      jobId,
      uploadedCount: processedCandidates.length,
      successfulCount: processedCandidates.filter(
        c => c.parsingStatus === 'PARSED' && !c.isDuplicate
      ).length,
      duplicateCount,
      failedCount: processedCandidates.filter(c => c.parsingStatus === 'FAILED').length,
      candidateIds,
      processingStatus: 'COMPLETED',
      candidates: processedCandidates,
      allCandidates: existingCandidates
    });
  } catch (error: any) {
    console.error('Error during bulk CV upload:', error);
    if (isPrismaUniqueConstraintError(error, 'org_code') || isPrismaUniqueConstraintError(error, 'candidate_code')) {
      res.status(409).json({
        error: 'Duplicate candidate organization code encountered while saving CV. Please retry.',
        code: 'DUPLICATE_CANDIDATE_CODE',
        constraint: getPrismaUniqueConstraintTarget(error),
      });
      return;
    }
    if (isPrismaUniqueConstraintError(error)) {
      res.status(409).json({
        error: 'A candidate profile with the same email, phone, or CV already exists in this organization.',
        code: 'DUPLICATE_CANDIDATE_IDENTITY',
        constraint: getPrismaUniqueConstraintTarget(error),
      });
      return;
    }
    res.status(500).json({ error: error?.message || 'Bulk CV upload failed on server' });
  }
};

/**
 * Retry parsing a failed candidate
 * POST /api/jobs/:jobId/candidates/:candidateId/retry
 */
export const retryCandidateParsing = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const jobId = String(req.params.jobId || '');
    const candidateId = String(req.params.candidateId || '');
    const isSuperAdmin = req.user?.role === 'SUPER_ADMIN';
    const userOrgId = req.user?.organizationId || 'org-tasknera';
    const internalOrgSet = new Set(['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c']);
    const sameOrg = (a?: string | null, b?: string | null) => {
      const ca = String(a || 'org-tasknera').trim();
      const cb = String(b || 'org-tasknera').trim();
      return ca === cb || (internalOrgSet.has(ca) && internalOrgSet.has(cb));
    };

    // Verify job belongs to organization if jobId provided
    if (jobId && !isSuperAdmin) {
      const job = await getJobFromStoreOrDb(jobId);
      if (job && !sameOrg(job.organizationId, userOrgId)) {
        res.status(403).json({ error: 'Unauthorized: Cannot access job from another organization' });
        return;
      }
    }

    const candidates = CANDIDATE_STORE.get(jobId);
    let candidate: CandidateRecord | undefined = candidates?.find(c => c.id === candidateId);

    const isCandUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateId);
    let dbCandidate: any = null;
    if (!candidate && isCandUuid) {
      dbCandidate = await prisma.candidate.findUnique({
        where: { id: candidateId },
        include: { skills: true, experiences: true, education: true, user: true },
      }).catch(() => null);
      if (dbCandidate) {
        candidate = mapDbCandidateToRecord(dbCandidate, jobId);
      }
    }

    if (!candidate) {
      res.status(404).json({ error: 'Candidate profile not found' });
      return;
    }

    // Verify candidate belongs to organization
    if (!isSuperAdmin && !sameOrg(candidate.organizationId, userOrgId)) {
      res.status(403).json({ error: 'Unauthorized: Cannot access candidate from another organization' });
      return;
    }

    let geminiRetryProfile: Partial<CandidateParsedProfile> | null = null;
    if (!candidate.rawText || candidate.rawText.length < 20) {
      const loaded = await loadResumeBinary(candidate.id, candidate.fileHash, candidate.fileName);
      const storedBuffer = loaded?.buffer || findStoredResumeBuffer(candidate.id, candidate.fileHash, candidate.fileName);
      const resolvedMime = loaded?.mimeType || candidate.parsingMetadata?.fileType || 'application/pdf';
      const resolvedName = loaded?.fileName || candidate.fileName || 'resume.pdf';

      if (storedBuffer) {
        const pyRetry = await extractDocumentTextViaPython(storedBuffer, resolvedName, resolvedMime);
        if (pyRetry.success && pyRetry.text && validateCvTextQuality(pyRetry.text).isValid) {
          candidate.rawText = pyRetry.normalizedText || pyRetry.text;
        }
      }

      if ((!candidate.rawText || !validateCvTextQuality(candidate.rawText).isValid) && storedBuffer && resolvedName.toLowerCase().endsWith('.pdf')) {
        const pdfGemini = await extractCvFromPdfWithGemini(storedBuffer, resolvedName);
        if (pdfGemini.success && pdfGemini.profile) {
          geminiRetryProfile = pdfGemini.profile;
          const recoveredText = pdfGemini.rawText && pdfGemini.rawText.trim().length >= 25
            ? pdfGemini.rawText.trim()
            : buildSyntheticCvTextFromProfile(pdfGemini.profile, resolvedName);
          if (recoveredText.trim().length >= 25) {
            candidate.rawText = recoveredText;
          }
        }
      }
      if (!candidate.rawText || candidate.rawText.length < 20) {
        res.status(400).json({ error: 'Candidate has no readable resume text or stored CV binary available for retry.' });
        return;
      }
    } else if (candidate.parsingStatus !== 'PARSED') {
      const geminiRes = await extractCvWithGemini(candidate.rawText, candidate.fileName || 'resume.pdf');
      if (geminiRes.success && geminiRes.profile) {
        geminiRetryProfile = geminiRes.profile;
      }
    }

    if (candidate.parsingStatus !== 'PARSED' || geminiRetryProfile) {
      const baseRecovered = extractStructuredCandidateFromText(candidate.rawText, candidate.fileName, {
        fileType: candidate.parsingMetadata?.fileType || 'application/pdf',
        pageCount: Math.max(1, candidate.parsingMetadata?.pageCount || 1),
        extractionMethod: geminiRetryProfile ? 'retry-gemini-recovered' : 'retry-recovered',
        ocrUsed: true,
        characterCount: candidate.rawText.length,
        wordCount: candidate.rawText.split(/\s+/).filter(Boolean).length,
      });
      const recovered = enrichProfileWithGeminiAndPython(
        baseRecovered,
        geminiRetryProfile,
        null,
        candidate.fileName || 'resume.pdf'
      );

      Object.assign(candidate, {
        ...recovered,
        rawText: candidate.rawText,
        parsingStatus: 'PARSED',
        processingStage: 'extracted',
        errorMessage: undefined,
      });

      if (isCandUuid) {
        await prisma.candidate.update({
          where: { id: candidateId },
          data: {
            name: candidate.name || undefined,
            email: candidate.email || undefined,
            phone: candidate.phone || undefined,
            location: candidate.location || undefined,
            total_experience: candidate.totalExperience || undefined,
            relevant_experience: candidate.relevantExperience || candidate.totalExperience || undefined,
            current_title: candidate.currentTitle || undefined,
            current_company: candidate.currentCompany || undefined,
            summary: candidate.summary || undefined,
            raw_text: candidate.rawText || undefined,
            parsing_status: 'PARSED',
            processing_stage: 'extracted',
            error_message: null,
          } as any,
        }).catch(() => null);
        await persistCandidateChildRecords(candidateId, candidate);
      }
    }

    if (jobId && jobId !== 'pool') {
      try {
        await evaluateAndEnrichCandidateRecord(candidate, jobId, req, req.user?.userId || req.user?.id || null);
      } catch (scoringErr: any) {
        res.status(502).json({
          success: false,
          status: 'failed',
          jobId,
          candidate,
          error: scoringErr?.message || 'AI scoring retry failed.',
          retryable: true,
        });
        return;
      }
    } else {
      candidate.processingStage = 'completed';
    }

    res.json({
      success: true,
      jobId,
      candidate,
    });
  } catch (error: any) {
    console.error('Error retrying candidate:', error);
    res.status(500).json({ error: 'Failed to retry candidate parsing' });
  }
};

function purgeCandidateIdsFromCaches(ids: string[]): void {
  if (!ids || ids.length === 0) return;
  const idSet = new Set(ids);
  for (const [jId, list] of CANDIDATE_STORE.entries()) {
    CANDIDATE_STORE.set(jId, list.filter((c) => !idSet.has(c.id)));
  }
  for (const id of ids) {
    GLOBAL_CANDIDATES.delete(id);
    deleteCandidateFromPersistentPool(id, undefined, undefined, undefined, [id]);
  }
  for (const cacheKey of Array.from(EVALUATION_CACHE.keys())) {
    if (ids.some((tid) => cacheKey.includes(tid))) {
      EVALUATION_CACHE.delete(cacheKey);
    }
  }
}

/**
 * Preview detected duplicate candidates safely (dry-run mode, never auto-deletes by name alone).
 * GET /api/candidates/duplicates/preview
 */
export const previewDuplicateCandidates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const callerRole = String(req.user?.role || 'MEMBER').toUpperCase();
    const isSuperAdmin = callerRole === 'SUPER_ADMIN';
    const userOrgId = req.user?.organizationId || 'org-tasknera';
    const result = await scanAndCleanupDuplicateCandidates({
      organizationId: userOrgId,
      isSuperAdmin,
      dryRun: true,
      actor: { userId: req.user?.userId, email: req.user?.email, role: req.user?.role },
    });
    res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    console.error('[Preview Duplicates Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to preview duplicate candidates' });
  }
};

/**
 * Merge and clean up verified duplicate candidate records safely (admin/manager only).
 * POST /api/candidates/duplicates/cleanup
 */
export const cleanupDuplicateCandidates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const callerRole = String(req.user?.role || 'MEMBER').toUpperCase();
    const isSuperAdmin = callerRole === 'SUPER_ADMIN';
    if (!isSuperAdmin && callerRole !== 'ADMIN' && callerRole !== 'CLIENT_ADMIN' && callerRole !== 'MANAGER') {
      res.status(403).json({ error: 'Forbidden: Only administrators or managers can run duplicate cleanup.' });
      return;
    }
    const dryRun = req.body?.dryRun === true;
    const userOrgId = req.user?.organizationId || 'org-tasknera';
    const result = await scanAndCleanupDuplicateCandidates({
      organizationId: userOrgId,
      isSuperAdmin,
      dryRun,
      actor: { userId: req.user?.userId, email: req.user?.email, role: req.user?.role },
    });
    if (!dryRun && result.removedCandidateIds.length > 0) {
      purgeCandidateIdsFromCaches(result.removedCandidateIds);
    }
    res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    console.error('[Cleanup Duplicates Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to clean up duplicate candidates' });
  }
};

/**
 * Merge an explicit inspected duplicate candidate group into a primary profile.
 * POST /api/candidates/duplicates/merge
 */
export const mergeDuplicateCandidateGroup = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const callerRole = String(req.user?.role || 'MEMBER').toUpperCase();
    const isSuperAdmin = callerRole === 'SUPER_ADMIN';
    if (!isSuperAdmin && callerRole !== 'ADMIN' && callerRole !== 'CLIENT_ADMIN' && callerRole !== 'MANAGER') {
      res.status(403).json({ error: 'Forbidden: Only administrators or managers can merge duplicate profiles.' });
      return;
    }
    const primaryCandidateId = String(req.body?.primaryCandidateId || '').trim();
    const duplicateCandidateIds = Array.isArray(req.body?.duplicateCandidateIds)
      ? req.body.duplicateCandidateIds.map((id: any) => String(id || '').trim()).filter(Boolean)
      : [];

    const userOrgId = req.user?.organizationId || 'org-tasknera';
    const result = await mergeDuplicateCandidateGroupInDb({
      organizationId: userOrgId,
      isSuperAdmin,
      primaryCandidateId,
      duplicateCandidateIds,
      actor: { userId: req.user?.userId, email: req.user?.email, role: req.user?.role },
    });

    purgeCandidateIdsFromCaches(result.removedCandidateIds);
    res.status(200).json({ success: true, ...result });
  } catch (err: any) {
    console.error('[Merge Duplicate Group Error]:', err);
    res.status(400).json({ error: err?.message || 'Failed to merge duplicate candidate group' });
  }
};

/**
 * Delete a candidate profile from database & memory store
 * DELETE /api/candidates/:candidateId or DELETE /api/jobs/:jobId/candidates/:candidateId
 */
export const deleteCandidate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const jobId = String(req.params.jobId || '');
    const callerRole = req.user?.role || 'MEMBER';
    const isSuperAdmin = callerRole === 'SUPER_ADMIN';
    const isClientAdmin = callerRole === 'CLIENT_ADMIN' || callerRole === 'ADMIN';
    const userOrgId = req.user?.organizationId || 'org-tasknera';
    const isPermanent = ['true', '1', 'yes'].includes(
      String(req.query?.permanent || req.body?.permanent || '').trim().toLowerCase()
    );

    if (!candidateId) {
      res.status(400).json({ error: 'Candidate ID is required' });
      return;
    }

    // Check candidate ownership in DB, memory, or persistent pool
    const scope = await resolveAccessScope(req.user);
    let existingCandidate: any = null;
    const isCandUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateId);
    if (isCandUuid) {
      try {
        existingCandidate = await prisma.candidate.findUnique({
          where: { id: candidateId },
          include: {
            user: true,
            job: { select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } } },
            applications: {
              where: { AND: [ACTIVE_RECORD_FILTER] },
              select: {
                deletedAt: true,
                assignedRecruiterId: true,
                job: { select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } } },
              },
            },
          }
        });
      } catch (err) {
        console.warn('[Delete Candidate] Prisma find error:', err);
      }
    }

    if (!existingCandidate) {
      existingCandidate = GLOBAL_CANDIDATES.get(candidateId);
    }
    if (!existingCandidate && jobId && CANDIDATE_STORE.has(jobId)) {
      existingCandidate = CANDIDATE_STORE.get(jobId)?.find(c => c.id === candidateId);
    }
    if (!existingCandidate) {
      for (const list of CANDIDATE_STORE.values()) {
        const found = list.find(c => c.id === candidateId);
        if (found) {
          existingCandidate = found;
          break;
        }
      }
    }
    if (!existingCandidate) {
      const poolItems = loadPersistentPool();
      existingCandidate = poolItems.find(c => c.id === candidateId);
    }

    if (!isPermanent && existingCandidate?.deletedAt) {
      res.status(404).json({ error: 'Candidate profile is already deleted.' });
      return;
    }

    // If candidate exists, verify ownership & team/record scope
    if (existingCandidate) {
      const candOrgId = existingCandidate.organizationId || existingCandidate.user?.organizationId || 'org-tasknera';
      if (!isSuperAdmin && !isSameOrg(candOrgId, userOrgId)) {
        res.status(403).json({ error: 'Unauthorized: Cannot delete candidate from another organization' });
        return;
      }
      if (!canAccessCandidateRecord(scope, existingCandidate)) {
        res.status(403).json({ error: 'Forbidden: Candidate profile is outside your assigned records or team scope.' });
        return;
      }
    }

    const candFileHash = existingCandidate?.fileHash || existingCandidate?.file_hash;
    const candEmail = existingCandidate?.email;
    const candFileName = existingCandidate?.fileName || existingCandidate?.resume_file_url;

    // 1. Comprehensive cascading delete from Prisma database (including matching duplicate rows & orphaned child records)
    const dbTargetIds = new Set<string>();
    if (isCandUuid) {
      dbTargetIds.add(candidateId);
    }

    if (!isPermanent) {
      try {
        const orClauses: any[] = [];
        if (isCandUuid) orClauses.push({ id: candidateId });
        if (candFileHash) orClauses.push({ file_hash: candFileHash });
        if (candEmail && candEmail.includes('@')) orClauses.push({ email: candEmail.toLowerCase().trim() });
        if (candFileName && candFileName.trim() && candFileName.trim().toLowerCase() !== 'cv.pdf') {
          const decodedName = decodeUploadedFileName(candFileName);
          orClauses.push({ resume_file_url: candFileName });
          if (decodedName !== candFileName) {
            orClauses.push({ resume_file_url: decodedName });
          }
        }

        if (orClauses.length > 0) {
          const dbMatches = await prisma.candidate.findMany({
            where: {
              OR: orClauses,
              ...(!isSuperAdmin ? { organizationId: buildOrgFilter(userOrgId) } : {})
            },
            select: { id: true }
          });
          for (const m of dbMatches) {
            dbTargetIds.add(m.id);
          }
        }
      } catch (lookupErr) {
        console.warn('[Delete Candidate] DB matching candidate lookup notice:', lookupErr);
      }
    }

    const targetIdsArr = Array.from(dbTargetIds);
    const uuidTargets = targetIdsArr.filter(id => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
    const now = new Date();
    const callerId = isUuid(req.user?.userId) ? req.user?.userId || null : null;
    const deleteReason = String(
      req.body?.reason || req.query?.reason || (isPermanent ? 'Permanently deleted by authorized user' : 'Soft deleted by authorized user')
    ).trim() || null;

    if (uuidTargets.length > 0) {
      if (isPermanent) {
        // Hard-delete dependent child collections explicitly (MongoDB does not cascade via DB FK engine)
        await Promise.all([
          prisma.clientFeedback.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.submission.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.offerPlacement.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.applicationEvent.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.evaluationVersion.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.evaluation.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateHiringActivity.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.clientCandidateShareItem.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateDocument.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateNote.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateExperience.deleteMany({ where: { candidate_id: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateEducation.deleteMany({ where: { candidate_id: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateSkill.deleteMany({ where: { candidate_id: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateCertification.deleteMany({ where: { candidate_id: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateLanguage.deleteMany({ where: { candidate_id: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateProject.deleteMany({ where: { candidate_id: { in: uuidTargets } } }).catch(() => null),
          prisma.task.deleteMany({ where: { candidateId: { in: uuidTargets } } }).catch(() => null),
          prisma.candidateApplication.deleteMany({ where: { candidate_id: { in: uuidTargets } } }).catch(() => null),
          prisma.bulkCvItem.updateMany({ where: { candidateId: { in: uuidTargets } }, data: { candidateId: null } }).catch(() => null),
          prisma.auditLog.deleteMany({
            where: {
              targetType: { in: ['CANDIDATE_RESUME', 'CANDIDATE_SUBMISSION_DETAILS'] },
              OR: uuidTargets.flatMap((tid) => [
                { targetId: tid },
                { targetId: { startsWith: `${tid}:::` } },
              ]),
            },
          }).catch(() => null),
        ]);

        await prisma.candidate.deleteMany({
          where: { id: { in: uuidTargets } },
        });

        invalidateSequenceCache({
          organizationId: existingCandidate?.organizationId || userOrgId,
          entity: 'CANDIDATE',
          prefix: 'CAND',
        });

        await recordActivityLog({
          organizationId: existingCandidate?.organizationId || userOrgId,
          actorId: callerId,
          actorEmail: req.user?.email || null,
          actorRole: req.user?.role || null,
          action: 'CANDIDATE_PERMANENTLY_DELETED',
          entityType: 'Candidate',
          entityId: candidateId,
          summary: `Permanently deleted candidate ${existingCandidate?.candidateCode || ''} (${existingCandidate?.name || candidateId}) from database`.trim(),
          previousValue: {
            candidateCode: existingCandidate?.candidateCode || null,
            name: existingCandidate?.name || null,
            email: existingCandidate?.email || null,
            phone: existingCandidate?.phone || null,
          },
          newValue: {
            permanentlyDeleted: true,
            deletedById: callerId,
            deleteReason,
            deletedIds: uuidTargets,
          },
        });
      } else {
        // Soft-delete Candidate & child active operational records while preserving history/audit trails for recovery
        await Promise.all([
          prisma.candidate.updateMany({
            where: { id: { in: uuidTargets }, AND: [ACTIVE_RECORD_FILTER] },
            data: { deletedAt: now, deletedById: callerId, deleteReason },
          }),
          prisma.candidateApplication.updateMany({
            where: { candidate_id: { in: uuidTargets }, AND: [ACTIVE_RECORD_FILTER] },
            data: { deletedAt: now, deletedById: callerId, deleteReason: 'Parent candidate soft-deleted' },
          }).catch(() => null),
          prisma.task.updateMany({
            where: { candidateId: { in: uuidTargets }, AND: [ACTIVE_RECORD_FILTER] },
            data: { deletedAt: now, deletedById: callerId, deleteReason: 'Parent candidate soft-deleted' },
          }).catch(() => null),
        ]);

        await recordActivityLog({
          organizationId: existingCandidate?.organizationId || userOrgId,
          actorId: callerId,
          actorEmail: req.user?.email || null,
          actorRole: req.user?.role || null,
          action: 'CANDIDATE_SOFT_DELETED',
          entityType: 'Candidate',
          entityId: candidateId,
          summary: `Soft-deleted candidate ${existingCandidate?.candidateCode || ''} (${existingCandidate?.name || candidateId})`.trim(),
          previousValue: {
            deletedAt: null,
            name: existingCandidate?.name || null,
            email: existingCandidate?.email || null,
            phone: existingCandidate?.phone || null,
          },
          newValue: {
            deletedAt: now.toISOString(),
            deletedById: callerId,
            deleteReason,
            softDeletedIds: uuidTargets,
          },
        });
      }
    }

    // 2. Delete from memory store (across all jobs and talent pool, including normalized filename duplicates)
    const normCandFile = candFileName ? decodeUploadedFileName(candFileName).toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim() : '';
    for (const [jId, list] of CANDIDATE_STORE.entries()) {
      CANDIDATE_STORE.set(jId, list.filter(c => {
        if (c.id === candidateId || targetIdsArr.includes(c.id)) return false;
        if (isPermanent) return true;
        if (candFileHash && c.fileHash && c.fileHash === candFileHash) return false;
        if (candEmail && c.email && candEmail.includes('@') && c.email.toLowerCase().trim() === candEmail.toLowerCase().trim()) return false;
        const cNormFile = c.fileName ? decodeUploadedFileName(c.fileName).toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim() : '';
        if (normCandFile && normCandFile !== 'cv.pdf' && cNormFile === normCandFile) return false;
        return true;
      }));
    }

    GLOBAL_CANDIDATES.delete(candidateId);
    for (const tid of targetIdsArr) GLOBAL_CANDIDATES.delete(tid);
    if (!isPermanent && candFileHash) GLOBAL_CANDIDATES.delete(candFileHash);

    // 3. Delete from persistent storage pool file
    if (isPermanent) {
      deleteCandidateFromPersistentPool(candidateId, undefined, undefined, undefined, targetIdsArr);
    } else {
      deleteCandidateFromPersistentPool(candidateId, candFileHash, candEmail, candFileName, targetIdsArr);
    }

    // 4. Invalidate evaluations in memory cache
    for (const cacheKey of Array.from(EVALUATION_CACHE.keys())) {
      if (cacheKey.includes(candidateId) || targetIdsArr.some(tid => cacheKey.includes(tid))) {
        EVALUATION_CACHE.delete(cacheKey);
      }
    }

    res.json({
      success: true,
      permanentDeleted: isPermanent,
      softDeleted: !isPermanent,
      message: isPermanent
        ? 'Candidate and associated records permanently deleted from the database'
        : 'Candidate moved to archive/recovery bin cleanly (soft deleted with full audit trail)',
      candidateId,
      deletedIds: targetIdsArr
    });
  } catch (error: any) {
    console.error('Error deleting candidate:', error);
    res.status(500).json({ error: 'Failed to delete candidate' });
  }
};

/**
 * Update candidate decision tag (REVIEW, SUBMIT, REJECT)
 * PATCH /api/jobs/:jobId/candidates/:candidateId/decision
 * PATCH /api/candidates/:candidateId/decision
 */
export const updateCandidateDecision = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const candidateId = String(req.params.candidateId || '');
    const jobId = String(req.params.jobId || '');
    const rawDecision = String(req.body.decision || '').trim().toUpperCase();
    const isSuperAdmin = req.user?.role === 'SUPER_ADMIN';
    const userOrgId = req.user?.organizationId || 'org-tasknera';

    if (!candidateId) {
      res.status(400).json({ error: 'Candidate ID is required' });
      return;
    }

    if (!['REVIEW', 'SUBMIT', 'REJECT', 'DO NOT SUBMIT', 'ACCEPT'].includes(rawDecision)) {
      res.status(400).json({ error: 'Invalid decision. Must be REVIEW, SUBMIT, or REJECT.' });
      return;
    }

    // Check candidate ownership
    const isCandUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidateId);
    let existingCandidate: any = null;
    if (isCandUuid) {
      try {
        existingCandidate = await prisma.candidate.findUnique({
          where: { id: candidateId },
          include: { user: true }
        });
      } catch (err) { }
    }
    if (!existingCandidate) {
      existingCandidate = await findCandidateRecord(candidateId, jobId);
    }

    const internalOrgIds = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];
    const isSameOrg = (a?: string | null, b?: string | null) => {
      const orgA = String(a || 'org-tasknera').trim();
      const orgB = String(b || 'org-tasknera').trim();
      return orgA === orgB || (internalOrgIds.includes(orgA) && internalOrgIds.includes(orgB));
    };

    if (existingCandidate && !isSuperAdmin) {
      const candOrgId = existingCandidate.organizationId || existingCandidate.user?.organizationId || 'org-tasknera';
      if (!isSameOrg(candOrgId, userOrgId)) {
        res.status(403).json({ error: 'Unauthorized: Cannot update candidate from another organization' });
        return;
      }
    }

    // Verify jobId if provided
    if (jobId && !isSuperAdmin) {
      const job = await getJobFromStoreOrDb(jobId);
      if (job && !isSameOrg(job.organizationId, userOrgId)) {
        res.status(403).json({ error: 'Unauthorized: Cannot link decision to job from another organization' });
        return;
      }
    }

    const standardDecision: 'REVIEW' | 'SUBMIT' | 'REJECT' =
      (rawDecision === 'ACCEPT' || rawDecision === 'SUBMIT') ? 'SUBMIT' :
        (rawDecision === 'DO NOT SUBMIT' || rawDecision === 'REJECT') ? 'REJECT' : 'REVIEW';

    // 1. Update in-memory stores
    if (jobId && CANDIDATE_STORE.has(jobId)) {
      const list = CANDIDATE_STORE.get(jobId) || [];
      for (const c of list) {
        if (c.id === candidateId) {
          (c as any).decision = standardDecision;
          (c as any).recommendation = standardDecision;
        }
      }
    }
    for (const [jId, list] of CANDIDATE_STORE.entries()) {
      for (const c of list) {
        if (c.id === candidateId) {
          (c as any).decision = standardDecision;
          (c as any).recommendation = standardDecision;
        }
      }
    }
    if (GLOBAL_CANDIDATES.has(candidateId)) {
      const c = GLOBAL_CANDIDATES.get(candidateId);
      if (c) {
        (c as any).decision = standardDecision;
        (c as any).recommendation = standardDecision;
      }
    }

    // 2. Persist to Prisma database if UUID
    if (isCandUuid) {
      try {
        const dbDecision = standardDecision;
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const isJobUuid = Boolean(jobId && uuidRegex.test(jobId));
        const evalWhere: any = { candidateId };
        if (jobId) {
          evalWhere.OR = isJobUuid
            ? [{ jobId }, { candidateJobId: jobId }]
            : [{ candidateJobId: jobId }];
        }
        await prisma.evaluation.updateMany({
          where: evalWhere,
          data: { decision: dbDecision, updatedAt: new Date() }
        });

        let resolvedUuidJobId: string | null = isJobUuid ? jobId : null;
        if (!resolvedUuidJobId && jobId) {
          const evalRow = await prisma.evaluation.findFirst({
            where: { candidateId, candidateJobId: jobId },
            select: { jobId: true },
          }).catch(() => null);
          if (evalRow?.jobId && uuidRegex.test(evalRow.jobId)) {
            resolvedUuidJobId = evalRow.jobId;
          }
        }

        const stage = standardDecision === 'SUBMIT' ? 'SCREENING' : standardDecision === 'REJECT' ? 'REJECTED' : 'REVIEW';
        await prisma.candidateApplication.updateMany({
          where: { candidate_id: candidateId, ...(resolvedUuidJobId ? { job_id: resolvedUuidJobId } : {}) },
          data: { stage, status: standardDecision === 'REJECT' ? 'rejected' : 'active' }
        });

        if (resolvedUuidJobId) {
          const updatedBy = req.user?.email || 'Recruiter';
          await prisma.candidateHiringActivity.create({
            data: {
              organizationId: existingCandidate?.organizationId || userOrgId,
              jobId: resolvedUuidJobId,
              candidateId,
              status: standardDecision === 'SUBMIT' ? 'SCREENING' : standardDecision === 'REJECT' ? 'REJECTED' : 'PENDING_REVIEW',
              updatedBy,
              updatedByRole: String(req.user?.role || 'MEMBER').toUpperCase(),
            },
          }).catch(() => null);
        }

        await syncCandidateToPipeline({
          candidateId,
          jobId: resolvedUuidJobId || jobId,
          decision: standardDecision,
          stage: 'Screened',
          organizationId: existingCandidate?.organizationId || userOrgId,
          user: req.user,
          candidateData: {
            name: existingCandidate?.name,
            recruiterName: req.user?.email || 'Recruiter',
          },
        }).catch(() => null);
      } catch (dbErr) {
        console.warn('[updateCandidateDecision] DB persistence non-fatal error:', dbErr);
      }
    } else {
      await syncCandidateToPipeline({
        candidateId,
        jobId,
        decision: standardDecision,
        stage: 'Screened',
        organizationId: userOrgId,
        user: req.user,
        candidateData: {
          name: GLOBAL_CANDIDATES.get(candidateId)?.name,
          recruiterName: req.user?.email || 'Recruiter',
        },
      }).catch(() => null);
    }

    res.json({
      success: true,
      message: `Candidate decision tag updated to ${standardDecision}`,
      candidateId,
      decision: standardDecision
    });
  } catch (error: any) {
    console.error('Error updating candidate decision:', error);
    res.status(500).json({ error: error.message || 'Failed to update candidate decision' });
  }
};



/**
 * Find candidate record from memory store or DB
 */
export async function findCandidateRecord(candidateId: string, jobId?: string, targetOrgId?: string): Promise<CandidateRecord | null> {
  if (!candidateId) return null;

  // 1. Check memory store by jobId if given
  if (jobId && CANDIDATE_STORE.has(jobId)) {
    const memList = CANDIDATE_STORE.get(jobId);
    const found = memList?.find(c => c.id === candidateId && (!targetOrgId || (c.organizationId || 'org-tasknera') === targetOrgId));
    if (found) return found;
  }

  // 2. Check all job lists in CANDIDATE_STORE
  for (const list of CANDIDATE_STORE.values()) {
    const found = list.find(c => c.id === candidateId && (!targetOrgId || (c.organizationId || 'org-tasknera') === targetOrgId));
    if (found) return found;
  }

  // 3. Check GLOBAL_CANDIDATES
  if (GLOBAL_CANDIDATES.has(candidateId)) {
    const found = GLOBAL_CANDIDATES.get(candidateId)!;
    if (!targetOrgId || (found.organizationId || 'org-tasknera') === targetOrgId) {
      return found;
    }
  }

  // 4. Check DB if candidateId is a valid UUID or MongoDB ObjectId
  if (isUuid(candidateId)) {
    try {
      const dbCandidate = await prisma.candidate.findUnique({
        where: { id: candidateId },
        include: {
          experiences: true,
          education: true,
          skills: true,
          certifications: true,
          languages: true,
          projects: true,
          user: true,
        }
      });
      if (dbCandidate) {
        const candOrgId = dbCandidate.organizationId || (dbCandidate as any).user?.organizationId || 'org-tasknera';
        if (targetOrgId && candOrgId !== targetOrgId) {
          return null;
        }
        return mapDbCandidateToRecord(dbCandidate, jobId);
      }
    } catch (err) {
      console.warn('[Candidates] Prisma find candidate error:', err);
    }
  }

  // 5. Check persistent pool if candidate was not in memory or DB (strict org isolation)
  try {
    const pool = loadPersistentPool();
    const foundInPool = pool.find(c => c.id === candidateId);
    if (foundInPool) {
      const foundOrg = String(foundInPool.organizationId || 'org-tasknera').trim();
      const internalOrgSet = new Set(['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c']);
      const matchesOrg =
        !targetOrgId ||
        foundOrg === targetOrgId ||
        (internalOrgSet.has(foundOrg) && internalOrgSet.has(targetOrgId));
      if (matchesOrg) {
        return foundInPool;
      }
    }
  } catch { }

  return null;
}

/**
 * Retrieves all candidates from both DB and memory store with their associated jobId
 * Filtered by user or organization if specified
 */
export async function getAllCandidateRecords(userId?: string, organizationId?: string): Promise<Array<{ candidate: CandidateRecord; jobId: string }>> {
  const result: Array<{ candidate: CandidateRecord; jobId: string }> = [];
  const seenIds = new Set<string>();

  // 1. Fetch DB candidates
  try {
    const whereClause: any = {};
    if (organizationId) {
      whereClause.organizationId = organizationId;
    }
    if (userId) {
      whereClause.created_by = userId;
    }
    const dbCandidates = await prisma.candidate.findMany({
      where: whereClause,
      include: {
        experiences: true,
        education: true,
        skills: true,
        certifications: true,
        languages: true,
        projects: true,
      }
    });

    for (const c of dbCandidates) {
      const record = mapDbCandidateToRecord(c);
      const jId = c.job_id || 'pool';
      seenIds.add(record.id);
      result.push({ candidate: record, jobId: jId });
    }
  } catch (err) {
    console.warn('[Candidates] Prisma fetch all error:', err);
  }

  // 2. Add memory store candidates
  for (const [jId, list] of CANDIDATE_STORE.entries()) {
    for (const c of list) {
      if (!seenIds.has(c.id)) {
        if (organizationId && (c.organizationId || 'org-tasknera') !== organizationId) {
          continue;
        }
        if (!userId || c.uploadedBy === userId || c.createdBy === userId) {
          seenIds.add(c.id);
          result.push({ candidate: c, jobId: jId || c.jobId || 'pool' });
        }
      }
    }
  }

  return result;
}

/**
 * Download the original uploaded CV file for a candidate (binary from disk or MongoDB backup)
 * GET /api/jobs/:jobId/candidates/:candidateId/cv
 * GET /api/candidates/:candidateId/cv
 */
export const downloadCandidateCv = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user;
    if (!user || !user.userId) {
      res.status(401).json({ error: 'Authentication required to download candidate CV' });
      return;
    }

    const candidateId = String(req.params.candidateId || req.params.id || '').trim();
    const jobId = req.params.jobId ? String(req.params.jobId).trim() : undefined;
    if (!candidateId) {
      res.status(400).json({ error: 'Candidate ID is required' });
      return;
    }

    const isSuperAdmin = String(user.role || '').toUpperCase() === 'SUPER_ADMIN';
    const userOrgId = user.organizationId || 'org-tasknera';

    const scope = await resolveAccessScope(user);
    let dbCandidate: any = null;
    if (isUuid(candidateId)) {
      dbCandidate = await prisma.candidate.findUnique({
        where: { id: candidateId },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          location: true,
          current_title: true,
          current_company: true,
          total_experience: true,
          summary: true,
          raw_text: true,
          organizationId: true,
          file_hash: true,
          resume_file_url: true,
          deletedAt: true,
          created_by: true,
          job: { select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } } },
          applications: {
            where: { AND: [ACTIVE_RECORD_FILTER] },
            select: {
              deletedAt: true,
              assignedRecruiterId: true,
              job: { select: { created_by: true, ownerId: true, recruiters: { select: { userId: true } } } },
            },
          },
          skills: { select: { skill: true } },
          experiences: {
            select: { title: true, company: true, duration: true, start_date: true, end_date: true, description: true },
          },
          education: {
            select: { degree: true, institution: true, field: true, start_year: true },
          },
        },
      }).catch(() => null);
    }

    const memCandidate = await findCandidateRecord(candidateId, jobId, isSuperAdmin ? undefined : userOrgId);
    const resolvedOrg = dbCandidate?.organizationId || memCandidate?.organizationId || 'org-tasknera';

    if ((!dbCandidate && !memCandidate) || dbCandidate?.deletedAt) {
      res.status(404).json({ error: 'Candidate not found' });
      return;
    }

    if (!isSuperAdmin && !isSameOrg(resolvedOrg, userOrgId)) {
      res.status(403).json({ error: 'Unauthorized: Cannot download CV from another organization' });
      return;
    }

    if (!canAccessCandidateRecord(scope, (dbCandidate || memCandidate) as any)) {
      res.status(403).json({ error: 'Forbidden: Candidate CV is outside your assigned records or team scope.' });
      return;
    }

    const fileHash = dbCandidate?.file_hash || memCandidate?.fileHash || null;
    const rawFileName = dbCandidate?.resume_file_url || memCandidate?.fileName || null;
    const decodedName = rawFileName ? decodeUploadedFileName(rawFileName) : null;

    let loaded = await loadResumeBinary(candidateId, fileHash, decodedName);
    let isGeneratedFallback = false;

    // Legacy fallback: candidates uploaded before binary DB persistence only have extracted raw_text or parsed fields
    if (!loaded || !loaded.buffer || loaded.buffer.length === 0) {
      let fallbackBody = String(dbCandidate?.raw_text || memCandidate?.rawText || '').trim();
      const candTitleName = String(dbCandidate?.name || memCandidate?.name || 'Candidate').trim();
      if (!fallbackBody) {
        const lines: string[] = [];
        const titleComp = [dbCandidate?.current_title || memCandidate?.currentTitle, dbCandidate?.current_company || memCandidate?.currentCompany]
          .filter(Boolean)
          .join(' at ');
        if (titleComp) lines.push(titleComp);
        const totalExp = dbCandidate?.total_experience || memCandidate?.totalExperience;
        if (totalExp) lines.push(`Total Experience: ${totalExp}`);
        const sumText = dbCandidate?.summary || memCandidate?.summary;
        if (sumText) lines.push('', 'SUMMARY', String(sumText));
        const skillsList = (dbCandidate?.skills?.map((s: any) => s.skill) || memCandidate?.skills || []).filter(Boolean);
        if (skillsList.length > 0) lines.push('', 'SKILLS', skillsList.join(', '));
        const expList = dbCandidate?.experiences || memCandidate?.experience || [];
        if (Array.isArray(expList) && expList.length > 0) {
          lines.push('', 'EXPERIENCE');
          for (const ex of expList) {
            lines.push(`${ex.title || 'Role'} - ${ex.company || 'Company'} (${ex.duration || [ex.start_date || ex.startDate, ex.end_date || ex.endDate].filter(Boolean).join(' - ')})`);
            if (ex.description) lines.push(String(ex.description));
          }
        }
        const eduList = dbCandidate?.education || memCandidate?.education || [];
        if (Array.isArray(eduList) && eduList.length > 0) {
          lines.push('', 'EDUCATION');
          for (const ed of eduList) {
            lines.push([ed.degree, ed.field, ed.institution, ed.start_year || ed.year].filter(Boolean).join(', '));
          }
        }
        fallbackBody = lines.join('\n').trim();
      }
      if (!fallbackBody) {
        const subLog = await prisma.auditLog.findFirst({
          where: {
            targetType: 'CANDIDATE_SUBMISSION_DETAILS',
            OR: [{ targetId: candidateId }, { targetId: { startsWith: `${candidateId}:::` } }],
          },
          orderBy: { createdAt: 'desc' },
        }).catch(() => null);
        const subDet: any = subLog?.details;
        if (subDet && typeof subDet === 'object') {
          const subLines: string[] = [];
          if (subDet.process || subDet.jobTitle) subLines.push(`Role / Process: ${subDet.process || subDet.jobTitle}`);
          if (subDet.clientName) subLines.push(`Client: ${subDet.clientName}`);
          if (subDet.experience) subLines.push(`Experience: ${subDet.experience}`);
          if (subDet.qualification) subLines.push(`Qualification: ${subDet.qualification}`);
          if (subDet.currentLocation) subLines.push(`Location: ${subDet.currentLocation}`);
          if (subDet.currentCtc) subLines.push(`Current CTC: ${subDet.currentCtc}`);
          if (subDet.languagesKnown) subLines.push(`Languages: ${subDet.languagesKnown}`);
          if (subDet.fatherName) subLines.push(`Father Name: ${subDet.fatherName}`);
          if (subDet.dob) subLines.push(`DOB: ${subDet.dob}`);
          fallbackBody = subLines.join('\n').trim();
        }
      }
      if (fallbackBody.length > 0) {
        const contactLine = [dbCandidate?.email || memCandidate?.email, dbCandidate?.phone || memCandidate?.phone, dbCandidate?.location || memCandidate?.location]
          .filter(Boolean)
          .join('  |  ');
        let pdfBuffer: Buffer;
        try {
          pdfBuffer = await new Promise<Buffer>((resolve, reject) => {
            try {
              const doc = new PDFDocument({ margin: 45, size: 'A4' });
              const chunks: Buffer[] = [];
              doc.on('data', (chunk) => chunks.push(chunk));
              doc.on('end', () => resolve(Buffer.concat(chunks)));
              doc.on('error', reject);
              doc.fontSize(15).font('Helvetica-Bold').text(candTitleName || 'Candidate CV');
              if (contactLine) {
                doc.moveDown(0.2).fontSize(9.5).font('Helvetica').fillColor('#475569').text(contactLine);
              }
              doc.moveDown(0.6).fillColor('#0f172a').fontSize(10).font('Helvetica').text(fallbackBody, {
                lineGap: 3,
              });
              doc.end();
            } catch (syncErr) {
              reject(syncErr);
            }
          });
        } catch {
          pdfBuffer = buildSimplePdfBuffer({
            title: candTitleName || 'Candidate CV',
            contactLine,
            bodyText: fallbackBody,
          });
        }
        const baseFallback = (decodedName || `${candTitleName}_CV`).replace(/\.[^.]+$/, '');
        loaded = {
          buffer: pdfBuffer,
          fileName: `${baseFallback}.pdf`,
          mimeType: 'application/pdf',
        };
        isGeneratedFallback = true;
      }
    }

    if (!loaded || !loaded.buffer || loaded.buffer.length === 0) {
      res.status(404).json({
        error: 'Original uploaded CV file is not stored on the server for this candidate. Re-upload the CV to save a downloadable copy.',
      });
      return;
    }

    const preferredOriginalName =
      loaded.fileName && path.extname(loaded.fileName)
        ? loaded.fileName
        : (decodedName || loaded.fileName || `${memCandidate?.name || dbCandidate?.name || 'Candidate'}_CV.pdf`);
    const finalFileName = decodeUploadedFileName(
      isGeneratedFallback ? loaded.fileName : preferredOriginalName
    );
    const asciiSafeName = finalFileName.replace(/[^\w.\- ()]/g, '_');
    const finalMimeType = isGeneratedFallback
      ? 'application/pdf'
      : resolveMimeTypeFromFileName(finalFileName, loaded.mimeType);
    const wantsInline = String(req.query.inline || '') === '1' || String(req.query.download || '') === '0';
    const isSafeInlineMime =
      finalMimeType === 'application/pdf' ||
      String(finalMimeType || '').startsWith('text/') ||
      String(finalMimeType || '').startsWith('image/');
    const disposition = wantsInline && isSafeInlineMime ? 'inline' : 'attachment';

    res.setHeader('Content-Type', finalMimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', String(loaded.buffer.length));
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${asciiSafeName}"; filename*=UTF-8''${encodeURIComponent(finalFileName)}`
    );
    res.setHeader('X-Candidate-File-Name', asciiSafeName);
    if (isGeneratedFallback) {
      res.setHeader('X-CV-Fallback', 'generated-from-extracted-text');
    }
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Candidate-File-Name, X-CV-Fallback');
    res.status(200).send(loaded.buffer);
  } catch (err: any) {
    console.error('[Download Candidate CV Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to download candidate CV' });
  }
};

/**
 * Upload or replace the exact original CV file for an existing candidate
 * POST /api/candidates/:candidateId/cv
 */
export const uploadCandidateOriginalCv = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = req.user;
    if (!user || !user.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const candidateId = String(req.params.candidateId || '').trim();
    if (!candidateId) {
      res.status(400).json({ error: 'Candidate ID is required' });
      return;
    }

    const files = (Array.isArray(req.files) ? req.files : req.file ? [req.file] : []) as Express.Multer.File[];
    const file = files[0];
    if (!file || !file.buffer || file.buffer.length === 0) {
      res.status(400).json({ error: 'Please provide a CV file to upload.' });
      return;
    }

    const isSuperAdmin = String(user.role || '').toUpperCase() === 'SUPER_ADMIN';
    const userOrgId = user.organizationId || 'org-tasknera';

    let dbCandidate: { id: string; organizationId: string | null } | null = null;
    if (isUuid(candidateId)) {
      dbCandidate = await prisma.candidate.findUnique({
        where: { id: candidateId },
        select: { id: true, organizationId: true },
      }).catch(() => null);
    }

    if (dbCandidate && !isSuperAdmin && !isSameOrg(dbCandidate.organizationId, userOrgId)) {
      res.status(403).json({ error: 'Unauthorized: Cannot update candidate from another organization' });
      return;
    }

    const fileName = decodeUploadedFileName(file.originalname || 'Candidate_CV.pdf');
    const fileMime = resolveMimeTypeFromFileName(fileName, file.mimetype);
    const fileHash = crypto.createHash('sha256').update(file.buffer).digest('hex');

    await persistResumeBinary({
      buffer: file.buffer,
      fileName,
      mimeType: fileMime,
      candidateId,
      fileHash,
      orgId: dbCandidate?.organizationId || userOrgId,
      userId: user.userId,
    });

    if (dbCandidate) {
      await prisma.candidate.update({
        where: { id: dbCandidate.id },
        data: {
          resume_file_url: fileName,
          file_hash: fileHash,
        },
      }).catch(() => null);
    }

    // Keep linked Candidate Details metadata synced with exact original CV filename
    const detailLogs = await prisma.auditLog.findMany({
      where: {
        targetType: 'CANDIDATE_SUBMISSION_DETAILS',
        OR: [{ targetId: candidateId }, { targetId: { startsWith: `${candidateId}:::` } }],
      },
    }).catch(() => []);

    for (const dLog of detailLogs) {
      const det: any = dLog.details;
      if (det && typeof det === 'object') {
        await prisma.auditLog.update({
          where: { id: dLog.id },
          data: {
            details: {
              ...det,
              originalCvFileName: fileName,
              hasOriginalCv: true,
              hasOriginalCvBinary: true,
              updatedAt: new Date().toISOString(),
            } as any,
          },
        }).catch(() => null);
      }
    }

    res.status(200).json({
      success: true,
      originalCvFileName: fileName,
      hasOriginalCv: true,
      hasOriginalCvBinary: true,
      mimeType: fileMime,
    });
  } catch (err: any) {
    console.error('[Upload Original Candidate CV Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to upload original CV file' });
  }
};
