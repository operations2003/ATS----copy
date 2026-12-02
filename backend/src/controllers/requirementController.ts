import { Response } from 'express';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';
import {
  isValidCategory,
  normalizeCategory,
  formatRequirementObject,
  detectDuplicateRequirements,
  deduplicateRequirements,
  areRequirementsDuplicate,
  SUPPORTED_CATEGORIES
} from '../utils/requirementUtils';
import { GLOBAL_JOB_STORE } from './jobController';
import { getClientPortalsSnapshot, ensureJobForClientJd } from './clientPortalController';
import { parseJobDescription } from '../services/jdParsingService';
import { analyzeAndSyncJobDocumentToDb } from '../services/jobDocumentService';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL_ORG_IDS = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];

const isSameOrg = (orgA?: string | null, orgB?: string | null): boolean => {
  const a = String(orgA || 'org-tasknera').trim();
  const b = String(orgB || 'org-tasknera').trim();
  if (a === b) return true;
  return INTERNAL_ORG_IDS.includes(a) && INTERNAL_ORG_IDS.includes(b);
};

const isSuperAdminAccount = (userRole?: string, userEmail?: string): boolean => {
  const role = String(userRole || '').toUpperCase().trim();
  const email = String(userEmail || '').toLowerCase().trim();
  return (
    role === 'SUPER_ADMIN' ||
    email === 'operations@tasknera.com' ||
    email === 'admin@gmail.com' ||
    email === 'demo@gmail.com'
  );
};

const parseParam = (param: string | string[] | undefined): string => {
  if (Array.isArray(param)) return param[0] || '';
  return param || '';
};

/** Resolve non-UUID Client Portal JD IDs to their backing PostgreSQL Job UUID and portal JD metadata. */
async function resolveClientPortalJd(
  rawJobId: string,
  userRole?: string,
  userOrgId?: string,
  userEmail?: string,
  materializeIfMissing: boolean = false,
  user?: AuthRequest['user']
): Promise<{ jobId?: string; portal?: any; matchedJd?: any }> {
  if (!rawJobId) return {};
  try {
    const isSuper = isSuperAdminAccount(userRole, userEmail);
    const portals = await getClientPortalsSnapshot(userOrgId, isSuper);
    for (const portal of portals) {
      const matchedJd = (portal.jds || []).find(
        (j) => j.id === rawJobId || j.jobId === rawJobId
      );
      if (!matchedJd) continue;
      let resolvedUuid =
        matchedJd.jobId && UUID_REGEX.test(matchedJd.jobId)
          ? matchedJd.jobId
          : UUID_REGEX.test(matchedJd.id)
          ? matchedJd.id
          : undefined;

      if (!resolvedUuid && materializeIfMissing) {
        resolvedUuid = await ensureJobForClientJd(portal, matchedJd, user);
      }
      return { jobId: resolvedUuid, portal, matchedJd };
    }
  } catch (err) {
    console.warn('[Requirements] Client portal lookup failed:', err);
  }
  return {};
}

/** Unpack Gemini normalized_jd requirements (including experience) into API format. */
function unpackNormalizedJdRequirements(normJd: any, jobId: string): any[] {
  if (!normJd || (!normJd.mandatory_requirements && !normJd.preferred_requirements)) return [];
  const unpackedReqs: any[] = [];
  const mand = Array.isArray(normJd.mandatory_requirements) ? normJd.mandatory_requirements : [];
  const pref = Array.isArray(normJd.preferred_requirements) ? normJd.preferred_requirements : [];

  mand.forEach((m: any, idx: number) => {
    const text = String(m?.name || m?.requirement || '').trim();
    if (!text) return;
    unpackedReqs.push({
      id: `req-norm-m-${idx + 1}`,
      jobId,
      requirement: text,
      category: normalizeCategory(m.category),
      weight: typeof m.weight === 'number' ? m.weight : 2.0,
      isMandatory: true,
      evidenceRequired: true,
      recruiterConfirmed: false,
      sourceEvidence: m.description || m.context || text,
      needsVerification: false
    });
  });

  pref.forEach((p: any, idx: number) => {
    const text = String(p?.name || p?.requirement || '').trim();
    if (!text) return;
    unpackedReqs.push({
      id: `req-norm-p-${idx + 1}`,
      jobId,
      requirement: text,
      category: normalizeCategory(p.category),
      weight: typeof p.weight === 'number' ? p.weight : 1.0,
      isMandatory: false,
      evidenceRequired: false,
      recruiterConfirmed: false,
      sourceEvidence: p.description || p.context || text,
      needsVerification: false
    });
  });

  if (normJd.experience?.minimum_years) {
    const min = normJd.experience.minimum_years;
    const max = normJd.experience.maximum_years;
    const expLabel = max ? `${min}-${max} years overall professional experience` : `${min}+ years overall professional experience`;
    unpackedReqs.unshift({
      id: 'req-norm-overall-exp',
      jobId,
      requirement: expLabel,
      category: 'Experience',
      weight: 2.0,
      isMandatory: true,
      evidenceRequired: true,
      recruiterConfirmed: false,
      sourceEvidence: normJd.experience.description || expLabel,
      needsVerification: false
    });
  }

  return deduplicateRequirements(unpackedReqs);
}

/** Format raw/client-stored requirement objects into the UI/API shape. */
function mapAnyRequirementItem(r: any, jobId: string, idx: number): any {
  const isMand = Boolean(r.is_mandatory ?? r.isMandatory ?? r.mandatory);
  const text = String(r.requirement || r.text || r.name || '').trim();
  return {
    id: r.id || `req-${jobId}-${idx + 1}`,
    jobId,
    requirement: text,
    category: normalizeCategory(r.category),
    type: r.type || (r.category === 'Hiring Criteria' || r.sourceSection === 'Top Hiring Criteria' ? 'HIRING_CRITERIA' : 'SKILL'),
    sourceSection: r.sourceSection || '',
    weight: typeof r.weight === 'number' ? Math.min(3.0, Math.max(1.0, r.weight)) : (isMand ? 2.0 : 1.0),
    isMandatory: isMand,
    evidenceRequired: Boolean(r.evidenceRequired ?? r.evidence_required ?? isMand),
    recruiterConfirmed: Boolean(r.recruiterConfirmed ?? r.recruiter_confirmed ?? false),
    sourceEvidence: String(r.sourceEvidence || r.source_evidence || text).trim(),
    needsVerification: Boolean(r.needsVerification ?? r.needs_verification ?? false)
  };
}

/**
 * Helper to check if job exists and validate access for authenticated recruiters/members
 */
async function findUserJob(
  jobIdParam: string | string[] | undefined,
  userId: string,
  userRole?: string,
  userOrgId?: string,
  userEmail?: string,
  user?: AuthRequest['user']
) {
  const rawJobId = parseParam(jobIdParam);
  if (!rawJobId) {
    return { error: 'Job ID is required.', status: 400, jobId: '' };
  }

  let jobId = rawJobId;
  if (!UUID_REGEX.test(jobId)) {
    const resolved = await resolveClientPortalJd(jobId, userRole, userOrgId, userEmail, true, user);
    if (resolved.jobId && UUID_REGEX.test(resolved.jobId)) {
      jobId = resolved.jobId;
    } else {
      return { error: 'Invalid Job ID format. Must be a valid UUID.', status: 400, jobId: '' };
    }
  }

  const job = await prisma.job.findUnique({
    where: { id: jobId },
    include: { user: { select: { role: true, email: true } } }
  });

  const memJob = !job ? GLOBAL_JOB_STORE.get(jobId) : null;
  const resolvedJobRecord: any = job || memJob;

  if (!resolvedJobRecord) {
    return { error: `Job with ID "${jobId}" not found.`, status: 404, jobId };
  }

  const isSuperAdmin = isSuperAdminAccount(userRole, userEmail);
  const isClientAdmin = userRole === 'CLIENT_ADMIN' || userRole === 'ADMIN';

  // Multi-tenant check: Non-super-admin users can never access jobs of another organization
  if (!isSuperAdmin && resolvedJobRecord.organizationId && userOrgId && !isSameOrg(resolvedJobRecord.organizationId, userOrgId)) {
    return { error: 'Forbidden: You do not have access to requisitions of another organization.', status: 403, jobId };
  }

  // Enforce RBAC: Non-admin recruiters have access to requirements of JDs they created OR JDs uploaded by Admin/Super Admin for their organization
  if (!isSuperAdmin && !isClientAdmin && resolvedJobRecord.created_by && resolvedJobRecord.created_by !== userId) {
    const creatorRole = String(resolvedJobRecord.user?.role || '').toUpperCase().trim();
    const creatorEmail = String(resolvedJobRecord.user?.email || '').toLowerCase().trim();
    const isJobAdminCreated =
      creatorRole === 'SUPER_ADMIN' ||
      creatorRole === 'CLIENT_ADMIN' ||
      creatorRole === 'ADMIN' ||
      creatorEmail === 'operations@tasknera.com' ||
      creatorEmail === 'admin@gmail.com' ||
      creatorEmail === 'demo@gmail.com';
    if (!isJobAdminCreated) {
      return { error: 'Forbidden: You only have access to requirements for your own job requisitions.', status: 403, jobId };
    }
  }

  return { job: resolvedJobRecord, jobId };
}

const DEMO_SAMPLE_REQS: Record<string, any[]> = {
  'jd-1': [
    { id: 'req-1', jobId: 'jd-1', requirement: 'Minimum 5+ years hands-on SAP CO (Controlling) & FICO configuration experience', category: 'Experience', weight: 2.0, isMandatory: true, evidenceRequired: true, recruiterConfirmed: true, sourceEvidence: 'Required 5+ years SAP CO experience with Product Costing and CO-PA' },
    { id: 'req-2', jobId: 'jd-1', requirement: 'Proven experience leading at least 2 full-lifecycle SAP S/4HANA migration projects', category: 'Technical Skill', weight: 1.5, isMandatory: true, evidenceRequired: true, recruiterConfirmed: true, sourceEvidence: 'Led minimum 2 S/4HANA migration cycles' },
    { id: 'req-3', jobId: 'jd-1', requirement: 'In-depth expertise in SAP CO-PA (Profitability Analysis) and Material Ledger', category: 'Functional Skill', weight: 1.5, isMandatory: true, evidenceRequired: true, recruiterConfirmed: true, sourceEvidence: 'Expertise in CO-PA and ML integration' },
    { id: 'req-4', jobId: 'jd-1', requirement: 'Bachelor degree in Computer Science, Finance, Accounting, or equivalent field', category: 'Education', weight: 1.0, isMandatory: false, evidenceRequired: false, recruiterConfirmed: true, sourceEvidence: 'BS in CS or Finance' },
    { id: 'req-5', jobId: 'jd-1', requirement: 'Official SAP Certified Application Associate - SAP S/4HANA for Management Accounting', category: 'Certification', weight: 1.2, isMandatory: false, evidenceRequired: true, recruiterConfirmed: true, sourceEvidence: 'SAP CO certification preferred' }
  ]
};

// @desc    Get all requirements for a job
// @route   GET /api/jobs/:jobId/requirements
// @access  Private (Authenticated Recruiter)
export const getRequirements = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawJobId = parseParam(req.params.jobId);
    const isSuper = isSuperAdminAccount(req.user?.role, req.user?.email);

    // Explicitly reserved demo ID only — never return fake React/SAP defaults for real jobs
    if (DEMO_SAMPLE_REQS[rawJobId]) {
      res.status(200).json({
        success: true,
        requirements: DEMO_SAMPLE_REQS[rawJobId]
      });
      return;
    }

    let resolvedJobId = UUID_REGEX.test(rawJobId) ? rawJobId : '';
    let portalMatch = await resolveClientPortalJd(
      rawJobId,
      req.user?.role,
      req.user?.organizationId,
      req.user?.email,
      false,
      req.user
    );

    if (!resolvedJobId && portalMatch.jobId) {
      resolvedJobId = portalMatch.jobId;
    }

    // Validate access to job if UUID exists in DB
    if (resolvedJobId && UUID_REGEX.test(resolvedJobId) && req.user) {
      const check = await findUserJob(resolvedJobId, req.user.userId, req.user.role, req.user.organizationId, req.user.email, req.user);
      if (check.error) {
        res.status(check.status || 400).json({ error: check.error });
        return;
      }
    }

    let formattedReqs: any[] = [];
    let fromDbRows = false;

    // 1. Read persisted PostgreSQL Requirement rows
    if (resolvedJobId && UUID_REGEX.test(resolvedJobId)) {
      try {
        const dbRequirements = await prisma.requirement.findMany({
          where: { job_id: resolvedJobId },
          orderBy: { created_at: 'asc' }
        });
        if (dbRequirements && dbRequirements.length > 0) {
          formattedReqs = deduplicateRequirements(dbRequirements.map(formatRequirementObject));
          fromDbRows = true;
        }
      } catch (dbErr) {
        console.warn('[Get Requirements] Database read failed:', dbErr);
      }
    }

    // 2. Check GLOBAL_JOB_STORE
    if (formattedReqs.length === 0) {
      const storedJob = GLOBAL_JOB_STORE.get(rawJobId) || (resolvedJobId ? GLOBAL_JOB_STORE.get(resolvedJobId) : null);
      if (storedJob && Array.isArray(storedJob.requirements) && storedJob.requirements.length > 0) {
        formattedReqs = deduplicateRequirements(
          storedJob.requirements
            .map((r: any, idx: number) => mapAnyRequirementItem(r, resolvedJobId || rawJobId, idx))
            .filter((r: any) => r.requirement.length > 0)
        );
      }
    }

    // 3. Check Client Portal JD record requirements
    if (formattedReqs.length === 0 && Array.isArray(portalMatch.matchedJd?.requirements) && portalMatch.matchedJd.requirements.length > 0) {
      formattedReqs = deduplicateRequirements(
        portalMatch.matchedJd.requirements
          .map((r: any, idx: number) => mapAnyRequirementItem(r, resolvedJobId || rawJobId, idx))
          .filter((r: any) => r.requirement.length > 0)
      );
    }

    // 4. Inspect PostgreSQL Job (normalized_jd, original_jd, jd_text) or Client Portal JD description
    let dbJob: { normalized_jd: any; original_jd: string | null; jd_text: string | null; jd_file_url: string | null } | null = null;
    if (formattedReqs.length === 0 && resolvedJobId && UUID_REGEX.test(resolvedJobId)) {
      try {
        dbJob = await prisma.job.findUnique({
          where: { id: resolvedJobId },
          select: { normalized_jd: true, original_jd: true, jd_text: true, jd_file_url: true }
        });
      } catch {}

      if (dbJob?.normalized_jd) {
        const unpacked = unpackNormalizedJdRequirements(dbJob.normalized_jd, resolvedJobId);
        if (unpacked.length > 0) {
          formattedReqs = unpacked;
        }
      }
    }

    // 5. Fallback to deterministic JD parsing if the Job has raw JD text stored
    if (formattedReqs.length === 0) {
      const rawTextCandidate = String(
        dbJob?.original_jd ||
        dbJob?.jd_text ||
        portalMatch.matchedJd?.description ||
        ''
      ).trim();

      const isMeaningfulJdText =
        rawTextCandidate.length >= 35 &&
        !/^Client Job Description for\s+/i.test(rawTextCandidate);

      if (isMeaningfulJdText) {
        try {
          const parsed = parseJobDescription(
            rawTextCandidate,
            dbJob?.jd_file_url || portalMatch.matchedJd?.fileName || 'job_description.pdf'
          );
          if (parsed?.data?.requirements && Array.isArray(parsed.data.requirements) && parsed.data.requirements.length > 0) {
            formattedReqs = deduplicateRequirements(
              parsed.data.requirements
                .map((r: any, idx: number) => mapAnyRequirementItem(r, resolvedJobId || rawJobId, idx))
                .filter((r: any) => r.requirement.length > 0)
            );
          }
        } catch (parseErr) {
          console.warn('[Get Requirements] Deterministic JD text parsing failed:', parseErr);
        }
      }

      // 6. Auto-recover requirements & AI analysis from archived JD PDF if DB had none yet
      if (formattedReqs.length === 0 && resolvedJobId && UUID_REGEX.test(resolvedJobId)) {
        try {
          const recovered = await analyzeAndSyncJobDocumentToDb({
            jobId: resolvedJobId,
            fileName: dbJob?.jd_file_url || portalMatch.matchedJd?.fileName || 'job_description.pdf',
            existingText: rawTextCandidate,
          });
          if (Array.isArray(recovered.requirements) && recovered.requirements.length > 0) {
            formattedReqs = deduplicateRequirements(recovered.requirements.map(formatRequirementObject));
            fromDbRows = true;
          }
        } catch (aiRecoverErr) {
          console.warn('[Get Requirements] Archived PDF AI recovery notice:', aiRecoverErr);
        }
      }
    }

    // Persist recovered requirements into PostgreSQL so edits/confirmations work seamlessly
    if (!fromDbRows && formattedReqs.length > 0 && resolvedJobId && UUID_REGEX.test(resolvedJobId) && dbJob) {
      try {
        const created = await Promise.all(
          formattedReqs.map((r: any) =>
            prisma.requirement.create({
              data: {
                job_id: resolvedJobId,
                requirement: String(r.requirement).trim(),
                category: normalizeCategory(r.category),
                weight: typeof r.weight === 'number' ? Math.min(3.0, Math.max(1.0, r.weight)) : (r.isMandatory ? 2.0 : 1.0),
                is_mandatory: Boolean(r.isMandatory),
                evidence_required: Boolean(r.evidenceRequired),
                recruiter_confirmed: Boolean(r.recruiterConfirmed),
                source_evidence: String(r.sourceEvidence || r.requirement).trim(),
                needs_verification: Boolean(r.needsVerification)
              }
            })
          )
        );
        formattedReqs = created.map(formatRequirementObject);
      } catch (persistErr) {
        console.warn('[Get Requirements] Non-fatal requirement backfill failed:', persistErr);
      }
    }

    const warnings = detectDuplicateRequirements(formattedReqs);
    if (formattedReqs.length === 0 && !isSuper) {
      warnings.push('No structured criteria were found on this requisition yet.');
    }

    res.status(200).json({
      success: true,
      requirements: formattedReqs,
      ...(warnings.length > 0 ? { warnings } : {})
    });
  } catch (error: any) {
    console.error('[Get Requirements Error]', error);
    res.status(500).json({ success: false, error: 'Failed to load job requirements', requirements: [] });
  }
};

// @desc    Create a new requirement for a job
// @route   POST /api/jobs/:jobId/requirements
// @access  Private (Authenticated Recruiter)
export const createRequirement = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user || !req.user.userId) {
      res.status(401).json({ error: 'User authentication required' });
      return;
    }

    const check = await findUserJob(req.params.jobId, req.user.userId, req.user.role, req.user.organizationId, req.user.email, req.user);
    if (check.error) {
      res.status(check.status || 400).json({ error: check.error });
      return;
    }
    const jobId = check.jobId;

    const { requirement, category, weight, isMandatory, evidenceRequired, recruiterConfirmed, sourceEvidence } = req.body;

    // Validation 1: Requirement string is non-empty
    if (!requirement || typeof requirement !== 'string' || !requirement.trim()) {
      res.status(400).json({ error: 'Requirement text is required and cannot be empty.' });
      return;
    }

    // Validation 2: Category validation
    const targetCategory = category ? String(category).trim() : 'Other';
    if (category && !isValidCategory(targetCategory)) {
      res.status(400).json({
        error: `Invalid category "${category}". Allowed categories: ${SUPPORTED_CATEGORIES.join(', ')}`
      });
      return;
    }

    // Validation 3: Weight validation (1.0 - 3.0)
    const reqWeight = typeof weight === 'number' ? weight : 1.0;
    if (reqWeight < 1.0 || reqWeight > 3.0) {
      res.status(400).json({ error: 'Requirement weight must be a number between 1.0 and 3.0 inclusive.' });
      return;
    }

    // Deduplication check: prevent identical/near-identical requirements from being added twice
    const existingReqsForJob = await prisma.requirement.findMany({ where: { job_id: jobId } });
    const isDuplicate = existingReqsForJob.some(r => areRequirementsDuplicate(r.requirement, requirement.trim()));
    if (isDuplicate) {
      res.status(409).json({ error: 'A requirement with the same or very similar text already exists for this job.' });
      return;
    }

    const newReq = await prisma.requirement.create({
      data: {
        job_id: jobId,
        requirement: requirement.trim(),
        category: normalizeCategory(targetCategory),
        weight: reqWeight,
        is_mandatory: Boolean(isMandatory ?? false),
        evidence_required: Boolean(evidenceRequired ?? false),
        recruiter_confirmed: Boolean(recruiterConfirmed ?? false),
        source_evidence: sourceEvidence ? String(sourceEvidence).trim() : requirement.trim(),
        needs_verification: false
      }
    });

    res.status(201).json({
      success: true,
      requirement: formatRequirementObject(newReq)
    });
  } catch (error: any) {
    console.error('[Create Requirement Error]', error);
    res.status(500).json({ error: 'Server error while creating requirement', details: error.message || String(error) });
  }
};

// @desc    Update a requirement by ID
// @route   PUT /api/jobs/:jobId/requirements/:requirementId
// @access  Private (Authenticated Recruiter)
export const updateRequirement = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user || !req.user.userId) {
      res.status(401).json({ error: 'User authentication required' });
      return;
    }

    const check = await findUserJob(req.params.jobId, req.user.userId, req.user.role, req.user.organizationId, req.user.email, req.user);
    if (check.error) {
      res.status(check.status || 400).json({ error: check.error });
      return;
    }
    const jobId = check.jobId;
    const requirementId = parseParam(req.params.requirementId);

    if (!requirementId || !UUID_REGEX.test(requirementId)) {
      res.status(400).json({ error: 'Invalid Requirement ID format. Must be a valid UUID.' });
      return;
    }

    const existingReq = await prisma.requirement.findFirst({
      where: { id: requirementId, job_id: jobId }
    });

    if (!existingReq) {
      res.status(404).json({ error: `Requirement with ID "${requirementId}" not found for this job.` });
      return;
    }

    const { requirement, category, weight, isMandatory, evidenceRequired, recruiterConfirmed } = req.body;

    const updateData: any = {};

    // Validate requirement if updated
    if (requirement !== undefined) {
      if (typeof requirement !== 'string' || !requirement.trim()) {
        res.status(400).json({ error: 'Requirement text cannot be empty.' });
        return;
      }
      updateData.requirement = requirement.trim();
    }

    // Validate category if updated
    if (category !== undefined) {
      if (!isValidCategory(String(category).trim())) {
        res.status(400).json({
          error: `Invalid category "${category}". Allowed categories: ${SUPPORTED_CATEGORIES.join(', ')}`
        });
        return;
      }
      updateData.category = normalizeCategory(String(category).trim());
    }

    // Validate weight if updated
    if (weight !== undefined) {
      if (typeof weight !== 'number' || weight < 1.0 || weight > 3.0) {
        res.status(400).json({ error: 'Requirement weight must be a number between 1.0 and 3.0 inclusive.' });
        return;
      }
      updateData.weight = weight;
    }

    if (isMandatory !== undefined) updateData.is_mandatory = Boolean(isMandatory);
    if (evidenceRequired !== undefined) updateData.evidence_required = Boolean(evidenceRequired);
    if (recruiterConfirmed !== undefined) updateData.recruiter_confirmed = Boolean(recruiterConfirmed);

    // Preserve existing source_evidence (source Evidence should not be modified by normal recruiter editing)
    const updatedReq = await prisma.requirement.update({
      where: { id: requirementId },
      data: updateData
    });

    res.status(200).json({
      success: true,
      requirement: formatRequirementObject(updatedReq)
    });
  } catch (error: any) {
    console.error('[Update Requirement Error]', error);
    res.status(500).json({ error: 'Server error while updating requirement', details: error.message || String(error) });
  }
};

// @desc    Delete a requirement by ID
// @route   DELETE /api/jobs/:jobId/requirements/:requirementId
// @access  Private (Authenticated Recruiter)
export const deleteRequirement = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user || !req.user.userId) {
      res.status(401).json({ error: 'User authentication required' });
      return;
    }

    const check = await findUserJob(req.params.jobId, req.user.userId, req.user.role, req.user.organizationId, req.user.email, req.user);
    if (check.error) {
      res.status(check.status || 400).json({ error: check.error });
      return;
    }
    const jobId = check.jobId;
    const requirementId = parseParam(req.params.requirementId);

    if (!requirementId || !UUID_REGEX.test(requirementId)) {
      res.status(400).json({ error: 'Invalid Requirement ID format. Must be a valid UUID.' });
      return;
    }

    const existingReq = await prisma.requirement.findFirst({
      where: { id: requirementId, job_id: jobId }
    });

    if (!existingReq) {
      res.status(404).json({ error: `Requirement with ID "${requirementId}" not found for this job.` });
      return;
    }

    await prisma.requirement.delete({
      where: { id: requirementId }
    });

    res.status(200).json({
      success: true,
      message: 'Requirement deleted successfully'
    });
  } catch (error: any) {
    console.error('[Delete Requirement Error]', error);
    res.status(500).json({ error: 'Server error while deleting requirement', details: error.message || String(error) });
  }
};

// @desc    Save & Confirm Requirements transactionally
// @route   POST /api/jobs/:jobId/requirements/confirm
// @access  Private (Authenticated Recruiter)
export const confirmRequirements = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user || !req.user.userId) {
      res.status(401).json({ error: 'User authentication required' });
      return;
    }

    const check = await findUserJob(req.params.jobId, req.user.userId, req.user.role, req.user.organizationId, req.user.email, req.user);
    if (check.error) {
      res.status(check.status || 400).json({ error: check.error });
      return;
    }
    const jobId = check.jobId;

    const { requirements } = req.body;

    if (!Array.isArray(requirements) || requirements.length === 0) {
      res.status(400).json({ error: 'Payload must contain a non-empty "requirements" array.' });
      return;
    }

    const cleanRequirements = deduplicateRequirements(requirements);

    // Validate all requirements before initiating database transaction
    for (let i = 0; i < cleanRequirements.length; i++) {
      const item = cleanRequirements[i];
      if (!item.requirement || typeof item.requirement !== 'string' || !item.requirement.trim()) {
        res.status(400).json({ error: `Requirement at index ${i} cannot be empty.` });
        return;
      }

      if (item.category && !isValidCategory(String(item.category).trim())) {
        res.status(400).json({
          error: `Requirement at index ${i} has invalid category "${item.category}". Allowed: ${SUPPORTED_CATEGORIES.join(', ')}`
        });
        return;
      }

      const itemWeight = typeof item.weight === 'number' ? item.weight : (Boolean(item.isMandatory ?? item.is_mandatory) ? 2.0 : 1.0);
      if (itemWeight < 1.0 || itemWeight > 3.0) {
        res.status(400).json({ error: `Requirement at index ${i} has invalid weight ${item.weight}. Must be between 1.0 and 3.0 inclusive.` });
        return;
      }
    }

    // Execute transactional save & confirm via prisma.$transaction
    const result = await prisma.$transaction(async (tx) => {
      // 1. Delete existing requirements for this job if replacing/overwriting set
      await tx.requirement.deleteMany({
        where: { job_id: jobId }
      });

      // 2. Create updated & confirmed requirement set
      const createdReqs = await Promise.all(
        cleanRequirements.map((r: any) =>
          tx.requirement.create({
            data: {
              job_id: jobId,
              requirement: String(r.requirement).trim(),
              category: normalizeCategory(r.category),
              weight: typeof r.weight === 'number' ? r.weight : (Boolean(r.isMandatory ?? r.is_mandatory) ? 2.0 : 1.0),
              is_mandatory: Boolean(r.isMandatory ?? r.is_mandatory ?? false),
              evidence_required: Boolean(r.evidenceRequired ?? r.evidence_required ?? false),
              recruiter_confirmed: true, // Mark confirmed requirements
              source_evidence: r.sourceEvidence || r.source_evidence || r.requirement,
              needs_verification: Boolean(r.needsVerification ?? r.needs_verification ?? false)
            }
          })
        )
      );

      // 3. Update Job status if draft to active/published
      await tx.job.update({
        where: { id: jobId },
        data: { status: 'published' }
      });

      return createdReqs;
    });

    const formattedConfirmed = result.map(formatRequirementObject);

    // Keep GLOBAL_JOB_STORE synchronized with confirmed requirements
    if (GLOBAL_JOB_STORE.has(jobId)) {
      const existingJob = GLOBAL_JOB_STORE.get(jobId);
      GLOBAL_JOB_STORE.set(jobId, {
        ...existingJob,
        status: 'published',
        requirements: formattedConfirmed
      });
    }

    res.status(200).json({
      success: true,
      message: 'Requirements confirmed successfully',
      requirements: formattedConfirmed
    });
  } catch (error: any) {
    console.error('[Confirm Requirements Error]', error);
    res.status(500).json({ error: 'Server error while confirming requirements', details: error.message || String(error) });
  }
};
