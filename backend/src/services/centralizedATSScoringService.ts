/**
 * Centralized ATS Scoring Engine - Production Authoritative Version 6.0.0
 *
 * Strict Single Source of Truth for ATS Scoring across TaskNera / HireIQ ATS:
 *
 * Formula:
 * - CORE SKILLS            = 25% (0.25)
 * - EXPERIENCE             = 22% (0.22)
 * - EDUCATION              = 15% (0.15)
 * - MANDATORY REQUIREMENTS = 28% (0.28)
 * - SEMANTIC/CONTEXT MATCH = 10% (0.10)
 * - PREFERRED BONUS        = +5 (almost all met), +3 (~half met), +0 otherwise
 *
 * Final ATS Score:
 *   finalScore = Math.round(
 *     (CoreSkills * 0.25) +
 *     (Experience * 0.22) +
 *     (Education * 0.15) +
 *     (Mandatory * 0.28) +
 *     (Semantic * 0.10) +
 *     preferredBonus
 *   ) clamped to [0, 100]
 *
 * Deterministic Thresholds:
 * - 85 - 100 : EXCELLENT MATCH
 * - 70 - 84  : STRONG MATCH
 * - 50 - 69  : MODERATE MATCH
 * - 35 - 49  : LOW MATCH
 * - 0  - 34  : MINIMAL MATCH
 *
 * Recommendation:
 * - finalScore >= 75 && !mandatoryRequirementFailed -> SUBMIT
 * - finalScore >= 50 && !mandatoryRequirementFailed -> REVIEW
 * - Otherwise -> DO NOT SUBMIT
 */

import { CandidateRecord } from "../controllers/candidateController";
import {
  MatchStatus,
  MatchTier,
  MandatoryFailureDetail,
  RequirementEvaluationResult,
  PillarScores,
  STATUS_SCORE_MAP,
  GENERIC_STOP_WORDS,
  matchSkillRequirement,
  evaluateExperienceRequirement,
  evaluateEducationRequirement,
  evaluateLocationRequirement,
  evaluateNoticePeriodRequirement,
  classifyCandidateDomain,
  classifyJobDomain,
  calculateProfessionalTenure,
} from "./atsScoringEngine";
import { calculateNonOverlappingExperienceMonths } from "./cvParsingService";
import { getConfigurableScoringWeights, ScoringWeightsConfig } from "./geminiEvaluationService";

export const CENTRALIZED_ATS_SCORING_VERSION = "7.0.0";

export const ATS_WEIGHTS = {
  CORE_SKILLS: 0.30,
  RELEVANT_EXPERIENCE: 0.25,
  JD_MATCH: 0.20,
  PREVIOUS_WORK_EXPERIENCE: 0.10,
  EDUCATION_CERTIFICATIONS: 0.05,
  OVERALL_PROFILE_RELEVANCE: 0.10,
} as const;

export interface CentralizedATSScoringInput {
  candidate: CandidateRecord;
  job: {
    id: string;
    position?: string;
    title?: string;
    client?: string;
    company?: string;
    jd_text?: string;
    normalized_jd?: any;
    extractedRequirements?: any[];
  };
  requirements: Array<{
    id: string;
    requirement: string;
    category?: string | null;
    weight?: number;
    is_mandatory?: boolean;
    isMandatory?: boolean;
    source_evidence?: string | null;
    sourceEvidence?: string | null;
    aliases?: string[];
    context?: string | null;
    status?: MatchStatus;
    evidence?: string;
    candidateEvidence?: string;
  }>;
  semanticEvidence?: Array<{
    id?: string;
    requirement?: string;
    status?: MatchStatus;
    candidateEvidence?: string;
    evidence?: string;
    confidence?: string;
    score?: number;
    matchedAlias?: string;
    matchReason?: string;
    failureReason?: string;
  }>;
}

export interface CentralizedATSScoringResult {
  evaluationId: string;
  candidateId: string;
  jobId: string;
  atsScore: number;
  overallScore: number;
  finalScore: number;
  overallMatch: number;
  rawScore: number;
  skillsMatch: number;
  experienceMatch: number;
  jobDescriptionMatch: number;
  workExperienceMatch: number;
  educationMatch: number;
  profileRelevance: number;
  matchedSkills: string[];
  missingSkills: string[];
  mandatoryMatchedSkills: string[];
  mandatoryMissingSkills: string[];
  preferredMatchedSkills: string[];
  preferredMissingSkills: string[];
  mandatorySkillCompliance: { matched: number; total: number; pct: number };
  preferredSkillCompliance: { matched: number; total: number; pct: number };
  experienceGaps: string[];
  relevantExperience: string;
  relevantExperienceDetails: {
    totalYears: number;
    relevantYears: number;
    relevantRoles: Array<{ title: string; company: string; duration: string }>;
    summary: string;
  };
  parameterExplanations: {
    skillsMatch: string;
    experienceMatch: string;
    jobDescriptionMatch: string;
    workExperienceMatch: string;
    educationMatch: string;
    profileRelevance: string;
  };
  summary: string;
  status: "completed" | "failed";
  matchLevel: MatchTier;
  categoryScores: {
    coreSkills: number;
    experience: number;
    education: number;
    mandatoryRequirements: number;
    semanticMatch: number;
  };
  mandatoryCompliance: {
    total: number;
    matched: number;
    met: number;
    failed: number;
    percentage: number;
    passed: boolean;
  };
  mandatoryComplianceScore: number;
  mandatoryRequirementFailed: boolean;
  mandatoryFailures: MandatoryFailureDetail[];
  preferredBonus: number;
  requirements: RequirementEvaluationResult[];
  requirementResults: RequirementEvaluationResult[];
  strengths: string[];
  gaps: string[];
  warnings: string[];
  recommendation: "SUBMIT" | "REVIEW" | "DO NOT SUBMIT";
  recommendationReason: string;
  scoringConfigVersion: string;
  evaluatedAt: string;
  pillarScores: PillarScores;
  pillars: PillarScores;
  scoreBreakdown: {
    mandatory: { score: number; max: number; pct: number; label: string };
    skills: { score: number; max: number; pct: number; label: string };
    experience: { score: number; max: number; pct: number; label: string };
    responsibilities: {
      score: number;
      max: number;
      pct: number;
      label: string;
    };
    preferred: { score: number; max: number; pct: number; label: string };
  };
  auditData: {
    version: string;
    weights: typeof ATS_WEIGHTS;
    categoryScores: {
      coreSkills: number;
      experience: number;
      education: number;
      mandatory: number;
      semantic: number;
    };
    preferredBonus: number;
    finalScore: number;
    evaluatedAt: string;
  };
}

/**
 * Authoritative, deterministic ATS scoring engine.
 * Computes 100% reproducible score for (Candidate + JD + Requirements).
 */
export function calculateCentralizedATSScore(
  input: CentralizedATSScoringInput,
): CentralizedATSScoringResult {
  const { candidate, job, requirements, semanticEvidence } = input;
  const now = new Date().toISOString();

  // 1. Cross-Domain Role Check
  const jobPosition = job.position || job.title || "Requisition Position";
  const jobDomain = classifyJobDomain(jobPosition, job.jd_text);
  const candDomain = classifyCandidateDomain(candidate);

  const isTechnicalApplyingToSales =
    jobDomain === "SALES_BUSINESS" && candDomain === "TECHNICAL";
  const isSalesApplyingToTechnical =
    jobDomain === "TECHNICAL" && candDomain === "SALES_BUSINESS";

  let hasDomainMismatch = false;
  let domainMismatchReason = "";
  const mandatoryFailures: MandatoryFailureDetail[] = [];
  const warnings: string[] = [];
  const strengths: string[] = [];
  const gaps: string[] = [];

  if (isTechnicalApplyingToSales) {
    const hasSalesExp = candidate.experience?.some((ex) =>
      /\b(sale|sales|business development|account executive|bde|bdr|inside sales)\b/i.test(
        ex.title || "",
      ),
    );
    if (!hasSalesExp) {
      hasDomainMismatch = true;
      domainMismatchReason =
        "CRITICAL ROLE DOMAIN MISMATCH: Requisition is in Sales & Business Development, but candidate has a Software Engineering background without verified B2B sales experience.";
      mandatoryFailures.push({
        requirement: "Role Domain Alignment: Sales & Business Development",
        reason: domainMismatchReason,
        category: "Domain Mismatch",
      });
      warnings.push(domainMismatchReason);
    }
  } else if (isSalesApplyingToTechnical) {
    const hasTechExp = candidate.experience?.some((ex) =>
      /\b(software|developer|engineer|programmer|coder|architect|consultant|analyst|specialist|sap|erp|crm|devops|cloud|qa|tester|administrator|dba)\b/i.test(
        ex.title || "",
      ),
    );
    const hasTechSkills = (candidate.skills || []).some((s) =>
      /\b(sap|erp|abap|sql|java|python|c\+\+|c\#|javascript|typescript|react|angular|aws|azure|cloud|database|api|linux|git|docker|kubernetes|hana)\b/i.test(
        s,
      ),
    );
    if (!hasTechExp && !hasTechSkills) {
      hasDomainMismatch = true;
      domainMismatchReason =
        "CRITICAL ROLE DOMAIN MISMATCH: Requisition requires Software/Technical expertise, but candidate has a Sales/Business Development background without verified technical/IT experience or skills.";
      mandatoryFailures.push({
        requirement: "Role Domain Alignment: Technical/Engineering",
        reason: domainMismatchReason,
        category: "Domain Mismatch",
      });
      warnings.push(domainMismatchReason);
    }
  }

  // Map semantic evidence by requirement text / id for quick advisory lookup
  const semanticLookup = new Map<string, any>();
  if (Array.isArray(semanticEvidence)) {
    for (const se of semanticEvidence) {
      if (se.id) semanticLookup.set(se.id.toLowerCase().trim(), se);
      if (se.requirement)
        semanticLookup.set(se.requirement.toLowerCase().trim(), se);
    }
  }

  const rawReqs =
    Array.isArray(requirements) && requirements.length > 0
      ? requirements
      : [
          {
            id: "req-default-1",
            requirement: jobPosition,
            category: "Experience",
            weight: 2.0,
            is_mandatory: true,
          },
          {
            id: "req-default-2",
            requirement: "Core Required Competencies",
            category: "Technical Skill",
            weight: 2.0,
            is_mandatory: false,
          },
        ];

  // Deduplicate requirements to prevent repeated requirements from inflating weights (Phase 3.3)
  const effectiveReqs: typeof rawReqs = [];
  const seenReqKeys = new Set<string>();

  for (const r of rawReqs) {
    const key = (r.requirement || "").trim().toLowerCase();
    if (!key) continue;
    if (seenReqKeys.has(key)) {
      const existing = effectiveReqs.find(
        (e) => (e.requirement || "").trim().toLowerCase() === key,
      );
      if (existing) {
        if (r.is_mandatory || (r as any).isMandatory) {
          existing.is_mandatory = true;
          (existing as any).isMandatory = true;
        }
        if (
          typeof r.weight === "number" &&
          r.weight > (existing.weight || 1.0)
        ) {
          existing.weight = r.weight;
        }
        if (Array.isArray(r.aliases) && r.aliases.length > 0) {
          existing.aliases = Array.from(
            new Set([...(existing.aliases || []), ...r.aliases]),
          );
        }
      }
      continue;
    }
    seenReqKeys.add(key);
    effectiveReqs.push({ ...r });
  }

  // Deduplicate and clean candidate skills
  const normalizedCandidate: CandidateRecord = {
    ...candidate,
    skills: Array.isArray(candidate.skills)
      ? Array.from(
          new Set(
            candidate.skills.map((s) => (s || "").trim()).filter(Boolean),
          ),
        )
      : [],
  };

  const reqResults: RequirementEvaluationResult[] = [];

  // Categorized accumulator tracking
  let skillWeightTotal = 0;
  let skillWeightEarned = 0;

  let expWeightTotal = 0;
  let expWeightEarned = 0;

  let eduWeightTotal = 0;
  let eduWeightEarned = 0;

  let mandatoryWeightTotal = 0;
  let mandatoryWeightEarned = 0;
  let mandatoryCount = 0;
  let mandatoryMetCount = 0;

  let preferredWeightTotal = 0;
  let preferredWeightEarned = 0;
  let preferredCount = 0;

  const matchedSkills: string[] = [];
  const missingSkills: string[] = [];
  const mandatoryMatchedSkills: string[] = [];
  const mandatoryMissingSkills: string[] = [];
  const preferredMatchedSkills: string[] = [];
  const preferredMissingSkills: string[] = [];
  const experienceGaps: string[] = [];

  const findCvQuote = (cand: CandidateRecord, terms: string[]): string | null => {
    const rawLines = `${cand.rawText || ""}\n${(cand.experience || [])
      .map((e) => `${e.title || ""} @ ${e.company || ""}: ${e.description || ""}`)
      .join("\n")}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 6 && l.length <= 240);

    for (const term of terms) {
      const clean = String(term || "").trim().toLowerCase();
      if (clean.length < 2) continue;
      const lineHit = rawLines.find((line) => line.toLowerCase().includes(clean));
      if (lineHit) return lineHit;
    }
    return null;
  };

  // Process and evaluate each individual requirement
  for (let idx = 0; idx < effectiveReqs.length; idx++) {
    const req = effectiveReqs[idx];
    const reqId = req.id || `req-${idx + 1}`;
    const reqText = (req.requirement || "").trim();
    const sourceEvidence = String(
      req.source_evidence || req.sourceEvidence || "",
    ).trim();
    const reqCategory = (req.category || "Technical Skill").trim();
    const isMandatory =
      typeof req.is_mandatory === "boolean"
        ? req.is_mandatory
        : typeof req.isMandatory === "boolean"
          ? req.isMandatory
          : false;
    const weight =
      typeof req.weight === "number" && req.weight > 0 ? req.weight : 1.0;

    const reqLower = reqText.toLowerCase();
    const catLower = reqCategory.toLowerCase();

    // Check if an AI semantic result already extracted verified candidate evidence
    const semHit =
      semanticLookup.get(reqId.toLowerCase()) || semanticLookup.get(reqLower);

    const srcYearsMatch = sourceEvidence
      ? sourceEvidence.match(/(\d+(?:\.\d+)?)\+?\s*(?:years?|yrs?)/i)
      : null;
    const hasYearsExplicit =
      /\b\d+(?:\.\d+)?\+?\s*(?:years?|yrs?)\b/i.test(reqLower) ||
      /\b\d+\s*(?:-|to|–)\s*\d+\s*(?:years?|yrs?)\b/i.test(reqLower) ||
      (isMandatory && Boolean(srcYearsMatch));
    const isCategoryExperience =
      (catLower === "experience" || catLower.startsWith("exp")) &&
      !catLower.includes("skill");

    let evalResult: {
      status: MatchStatus;
      evidence: string;
      source: string;
      confidence: "EXPLICIT" | "STRONG_SEMANTIC" | "WEAK_INFERENCE";
      failureReason?: string;
    };
    let capturedExpDetails: {
      requiredExperience?: number;
      candidateRelevantExperience?: number;
      experienceGap?: number;
      experienceStatus?: string;
    } | undefined;

    // 1. Experience Requirements
    if (isCategoryExperience || hasYearsExplicit) {
      const targetExpText =
        isMandatory && sourceEvidence && srcYearsMatch
          ? sourceEvidence
          : reqText;
      const expRes = evaluateExperienceRequirement(
        normalizedCandidate,
        targetExpText,
      );
      evalResult = {
        status: expRes.status,
        evidence: expRes.evidence,
        source: expRes.source,
        confidence: expRes.confidence,
        failureReason: expRes.failureReason,
      };
      capturedExpDetails = {
        requiredExperience: expRes.requiredYears,
        candidateRelevantExperience: expRes.candidateYears,
        experienceGap: expRes.gap,
        experienceStatus: expRes.status,
      };
      if (expRes.gap > 0) {
        experienceGaps.push(`${reqText}: Candidate has ${expRes.candidateYears} yrs vs ${expRes.requiredYears} yrs required (gap: ${expRes.gap} yrs).`);
      }

      expWeightTotal += weight;
      expWeightEarned += STATUS_SCORE_MAP[evalResult.status] * weight;
    }
    // 2. Education & Certifications Requirements
    else if (
      catLower.includes("education") ||
      catLower.includes("certif") ||
      reqLower.includes("degree") ||
      reqLower.includes("bachelor") ||
      reqLower.includes("master") ||
      reqLower.includes("b.tech") ||
      reqLower.includes("b.e") ||
      reqLower.includes("certif")
    ) {
      const eduCheck = evaluateEducationRequirement(
        normalizedCandidate.education || [],
        reqText,
      );
      const certList = (normalizedCandidate.certifications || []).map((c: any) =>
        typeof c === "string" ? c : c?.name || ""
      ).filter(Boolean);
      const certMatched = (catLower.includes("certif") || reqLower.includes("certif")) && certList.some((ct) =>
        reqLower.split(/\W+/).some((tok) => tok.length > 2 && ct.toLowerCase().includes(tok))
      );
      evalResult = certMatched && eduCheck.status !== "MATCHED"
        ? {
            status: "MATCHED",
            evidence: `Verified certification: ${certList.join(", ")}`,
            source: "Candidate Certifications",
            confidence: "EXPLICIT",
          }
        : eduCheck;
      eduWeightTotal += weight;
      eduWeightEarned += STATUS_SCORE_MAP[evalResult.status] * weight;
    }
    // 3. Location Requirements
    else if (
      catLower.includes("location") ||
      reqLower.includes("location") ||
      reqLower.includes("onsite") ||
      reqLower.includes("ncr") ||
      reqLower.includes("bangalore") ||
      reqLower.includes("mumbai") ||
      reqLower.includes("hyderabad")
    ) {
      evalResult = evaluateLocationRequirement(normalizedCandidate, reqText);
      skillWeightTotal += weight;
      skillWeightEarned += STATUS_SCORE_MAP[evalResult.status] * weight;
    }
    // 4. Notice Period / Availability Requirements
    else if (
      catLower.includes("availability") ||
      catLower.includes("notice") ||
      reqLower.includes("joiner") ||
      reqLower.includes("notice period")
    ) {
      evalResult = evaluateNoticePeriodRequirement(
        normalizedCandidate,
        reqText,
      );
      skillWeightTotal += weight;
      skillWeightEarned += STATUS_SCORE_MAP[evalResult.status] * weight;
    }
    // 5. Technical Skills & Tools (Deterministic matching with aliases & synonym expansion)
    else {
      evalResult = matchSkillRequirement(
        normalizedCandidate,
        reqText,
        reqCategory,
        req.aliases,
      );

      // If AI semantic matcher provided verified candidate evidence and local evidence was generic, enrich evidence text
      if (
        semHit &&
        semHit.candidateEvidence &&
        evalResult.status === "MATCHED" &&
        !evalResult.evidence.includes(semHit.candidateEvidence)
      ) {
        evalResult.evidence = `${evalResult.evidence} | Semantic quote: "${semHit.candidateEvidence}"`;
      }

      if (evalResult.status === "MATCHED" || evalResult.status === "PARTIAL") {
        const quote = findCvQuote(normalizedCandidate, [reqText, ...(req.aliases || [])]);
        if (quote && !evalResult.evidence.includes(quote)) {
          evalResult.evidence = `${evalResult.evidence} | CV excerpt: "${quote}"`;
        }
        matchedSkills.push(reqText);
        if (isMandatory) mandatoryMatchedSkills.push(reqText);
        else preferredMatchedSkills.push(reqText);
      } else {
        missingSkills.push(reqText);
        if (isMandatory) mandatoryMissingSkills.push(reqText);
        else preferredMissingSkills.push(reqText);
      }

      skillWeightTotal += weight;
      skillWeightEarned += STATUS_SCORE_MAP[evalResult.status] * weight;
    }

    // Contextual mandatory source evidence enrichment
    if (isMandatory && sourceEvidence) {
      if (evalResult.status === "MATCHED") {
        evalResult.evidence = `Verified alignment with mandatory requirement ("${sourceEvidence}"): ${evalResult.evidence}`;
      } else if (!evalResult.failureReason) {
        evalResult.failureReason = `Candidate lacks verified evidence for mandatory requirement: "${sourceEvidence}".`;
      }
    }

    const statusScore = STATUS_SCORE_MAP[evalResult.status] ?? 0.0;
    const score = Math.round(statusScore * 100);

    // Track Mandatory vs Preferred
    if (isMandatory) {
      mandatoryCount++;
      mandatoryWeightTotal += weight;
      mandatoryWeightEarned += statusScore * weight;

      if (evalResult.status === "MATCHED") {
        mandatoryMetCount++;
      } else {
        const failureReason =
          evalResult.failureReason ||
          evalResult.evidence ||
          `Mandatory requirement "${reqText}" not met.`;
        mandatoryFailures.push({
          requirement: reqText,
          reason: failureReason,
          category: reqCategory,
        });
        warnings.push(
          `MANDATORY REQUIREMENT FAILED: "${reqText}" (${failureReason})`,
        );
      }
    } else {
      preferredCount++;
      preferredWeightTotal += weight;
      preferredWeightEarned += statusScore * weight;
    }

    if (evalResult.status === "MATCHED") {
      strengths.push(`${reqText}: ${evalResult.evidence}`);
    } else if (evalResult.status === "PARTIAL") {
      gaps.push(`${reqText}: Partially satisfied (${evalResult.evidence})`);
    } else if (evalResult.status === "NOT_MATCHED") {
      gaps.push(
        `${reqText}: Not matched (${evalResult.failureReason || "No credible evidence in CV"})`,
      );
    }

    reqResults.push({
      id: reqId,
      requirement: reqText,
      category: reqCategory,
      mandatory: isMandatory,
      isMandatory,
      weight,
      status: evalResult.status,
      statusScore,
      score,
      candidateEvidence: evalResult.evidence,
      evidence: evalResult.evidence,
      evidenceSource: evalResult.source,
      evidenceType: evalResult.confidence,
      confidence:
        evalResult.confidence === "EXPLICIT"
          ? "High"
          : evalResult.confidence === "STRONG_SEMANTIC"
            ? "Medium"
            : "Low",
      failureReason: evalResult.failureReason,
      ...(capturedExpDetails ? { experienceDetails: capturedExpDetails } : {}),
    });
  }

  // ==========================================================================
  // CALCULATE CONFIGURABLE 6-PARAMETER WEIGHTED SCORE (TOTAL = 100%)
  // Weights: 30% Skills, 25% Relevant Exp, 20% JD Match, 10% Work History, 5% Edu/Certs, 10% Profile Relevance
  // ==========================================================================
  const configuredWeights: ScoringWeightsConfig = getConfigurableScoringWeights();

  // 1. TECHNICAL SKILLS MATCH (30%)
  let skillsMatch: number;
  if (skillWeightTotal > 0) {
    skillsMatch = Math.round((skillWeightEarned / skillWeightTotal) * 100);
  } else {
    const candSkills = normalizedCandidate.skills || [];
    skillsMatch = candSkills.length >= 6 ? 70 : candSkills.length >= 2 ? 50 : 20;
  }
  skillsMatch = Math.min(100, Math.max(0, skillsMatch));

  // Non-overlapping verified candidate tenure
  const nonOverlap = Array.isArray(normalizedCandidate.experience) && normalizedCandidate.experience.length > 0
    ? calculateNonOverlappingExperienceMonths(
        normalizedCandidate.experience.map((e) => ({
          title: e.title || "",
          company: e.company || "",
          startDate: e.startDate,
          endDate: e.endDate,
          duration: e.duration || "",
        }))
      )
    : { totalMonths: 0 };
  const verifiedCareerYears = Math.max(
    normalizedCandidate.totalExperienceYears || 0,
    parseFloat((nonOverlap.totalMonths / 12).toFixed(1)),
    calculateProfessionalTenure(normalizedCandidate)
  );

  // 2. RELEVANT EXPERIENCE (25%)
  let experienceMatch: number;
  if (expWeightTotal > 0) {
    experienceMatch = Math.round((expWeightEarned / expWeightTotal) * 100);
  } else {
    warnings.push(
      "No explicit numeric experience requirement was extracted from the JD. Evaluated from verified career tenure."
    );
    experienceMatch = verifiedCareerYears >= 3 ? 75 : verifiedCareerYears >= 1 ? 55 : verifiedCareerYears > 0 ? 40 : 20;
  }
  experienceMatch = Math.min(100, Math.max(0, experienceMatch));

  // 3. JOB DESCRIPTION MATCH (20%)
  let jobDescriptionMatch = 0;
  if (hasDomainMismatch) {
    jobDescriptionMatch = 10;
  } else {
    const jdKeywords = `${jobPosition} ${job.jd_text || ""}`
      .split(/\s+/)
      .map((w) => w.replace(/[^a-zA-Z0-9]/g, "").toLowerCase())
      .filter((w) => w.length > 3 && !GENERIC_STOP_WORDS.has(w));
    const uniqueJdKeywords = Array.from(new Set(jdKeywords));
    const candFullText = `${normalizedCandidate.currentTitle || ""} ${normalizedCandidate.summary || ""} ${normalizedCandidate.rawText || ""} ${(normalizedCandidate.skills || []).join(" ")}`.toLowerCase();

    let kwRatioPct = 0;
    if (uniqueJdKeywords.length > 0) {
      let overlapCount = 0;
      for (const kw of uniqueJdKeywords) {
        if (new RegExp(`\\b${kw.replace(/[\-\[\]\/\{\}\(\)\*\+\?\.\\\^\$\|]/g, "\\$&")}\\b`, "i").test(candFullText)) {
          overlapCount++;
        }
      }
      kwRatioPct = Math.round((overlapCount / uniqueJdKeywords.length) * 100);
    } else {
      kwRatioPct = reqResults.length > 0
        ? Math.round((reqResults.filter((r) => r.status === "MATCHED").length / reqResults.length) * 100)
        : 40;
    }
    const reqCoveragePct = reqResults.length > 0
      ? Math.round(reqResults.reduce((acc, r) => acc + r.score, 0) / reqResults.length)
      : kwRatioPct;
    jobDescriptionMatch = Math.min(100, Math.max(0, Math.round(kwRatioPct * 0.45 + reqCoveragePct * 0.55)));
  }

  // 4. PREVIOUS WORK EXPERIENCE QUALITY (10%)
  const expEntries = Array.isArray(normalizedCandidate.experience) ? normalizedCandidate.experience : [];
  let workExperienceMatch = 25;
  if (expEntries.length > 0) {
    const jobTokens = jobPosition.toLowerCase().split(/\W+/).filter((t) => t.length > 2 && !GENERIC_STOP_WORDS.has(t));
    const roleMatches = expEntries.filter((ex) => {
      const hay = `${ex.title || ""} ${ex.description || ""}`.toLowerCase();
      return jobTokens.some((tok) => hay.includes(tok));
    }).length;
    const baseHistory = Math.min(70, 35 + expEntries.length * 12);
    const alignmentBonus = roleMatches > 0 ? Math.min(30, Math.round((roleMatches / expEntries.length) * 30)) : 0;
    workExperienceMatch = Math.min(100, baseHistory + alignmentBonus);
  } else if (verifiedCareerYears > 0) {
    workExperienceMatch = Math.min(75, 35 + Math.round(verifiedCareerYears * 10));
  }

  // 5. EDUCATION & CERTIFICATIONS (5%)
  let educationMatch: number;
  if (eduWeightTotal > 0) {
    educationMatch = Math.round((eduWeightEarned / eduWeightTotal) * 100);
  } else {
    const hasEdu = (normalizedCandidate.education || []).length > 0;
    const hasCert = (normalizedCandidate.certifications || []).length > 0;
    educationMatch = hasEdu && hasCert ? 85 : hasEdu ? 70 : hasCert ? 60 : 30;
  }
  educationMatch = Math.min(100, Math.max(0, educationMatch));

  // 6. OVERALL PROFILE RELEVANCE (10%)
  const titleWords = `${normalizedCandidate.currentTitle || ""} ${normalizedCandidate.summary || ""}`.toLowerCase();
  const jdPosTokens = jobPosition.toLowerCase().split(/\W+/).filter((t) => t.length > 2 && !GENERIC_STOP_WORDS.has(t));
  const titleMatchCount = jdPosTokens.filter((t) => titleWords.includes(t)).length;
  const titleAlignmentPct = jdPosTokens.length > 0 ? Math.round((titleMatchCount / jdPosTokens.length) * 100) : 50;
  const mandatoryCompliancePct = mandatoryCount > 0 ? Math.round((mandatoryMetCount / mandatoryCount) * 100) : Math.round((skillsMatch + experienceMatch) / 2);
  const profileRelevance = hasDomainMismatch
    ? 5
    : Math.min(100, Math.max(0, Math.round(titleAlignmentPct * 0.4 + mandatoryCompliancePct * 0.6)));

  const mandatoryScore = mandatoryCount > 0
    ? Math.min(100, Math.max(0, Math.round((mandatoryWeightEarned / mandatoryWeightTotal) * 100)))
    : Math.round((skillsMatch + experienceMatch) / 2);

  const preferredScore = preferredCount > 0
    ? Math.min(100, Math.max(0, Math.round((preferredWeightEarned / preferredWeightTotal) * 100)))
    : 100;

  // Relevant Experience Extraction strictly from non-fabricated CV employment entries
  const jdExpRoleTokens = `${jobPosition} ${job.jd_text || ""}`
    .toLowerCase()
    .split(/\W+/)
    .filter((t) => t.length > 2 && !GENERIC_STOP_WORDS.has(t));
  const relevantRoleEntries = expEntries.filter((ex) => {
    const roleText = `${ex.title || ""} ${ex.description || ""}`.toLowerCase();
    return jdExpRoleTokens.some((tok) => roleText.includes(tok));
  });
  const relevantExpCalc = relevantRoleEntries.length > 0
    ? calculateNonOverlappingExperienceMonths(
        relevantRoleEntries.map((e) => ({
          title: e.title || "",
          company: e.company || "",
          startDate: e.startDate,
          endDate: e.endDate,
          duration: e.duration || "",
        }))
      )
    : { totalMonths: 0 };
  const relevantYearsNumeric = relevantRoleEntries.length > 0 && relevantExpCalc.totalMonths > 0
    ? parseFloat((relevantExpCalc.totalMonths / 12).toFixed(1))
    : hasDomainMismatch
    ? 0
    : relevantRoleEntries.length > 0
    ? verifiedCareerYears
    : 0;
  const relevantExperienceDetails = {
    totalYears: verifiedCareerYears,
    relevantYears: relevantYearsNumeric,
    relevantRoles: relevantRoleEntries.slice(0, 6).map((e) => ({
      title: e.title || "Role",
      company: e.company || "Company",
      duration: e.duration || [e.startDate, e.endDate].filter(Boolean).join(" - ") || "Period verified",
    })),
    summary:
      relevantRoleEntries.length > 0
        ? `${relevantYearsNumeric} yrs relevant across ${relevantRoleEntries.length} matching role(s) out of ${verifiedCareerYears} yrs total verified experience.`
        : `${verifiedCareerYears} yrs total verified experience (no direct title match extracted for ${jobPosition}).`,
  };

  const coreSkillsScore = skillsMatch;
  const experienceScore = experienceMatch;
  const educationScore = educationMatch;
  const semanticScore = jobDescriptionMatch;
  const preferredBonus = 0;

  // ==========================================================================
  // CENTRAL SCORE FORMULA (Configurable Weights Totaling 100%)
  // ==========================================================================
  const rawWeightedScore =
    (skillsMatch * configuredWeights.technicalSkills +
      experienceMatch * configuredWeights.relevantExperience +
      jobDescriptionMatch * configuredWeights.jobDescriptionMatch +
      workExperienceMatch * configuredWeights.previousWorkExperience +
      educationMatch * configuredWeights.educationAndCertifications +
      profileRelevance * configuredWeights.overallProfileRelevance) /
    100;

  let finalScore = Math.min(100, Math.max(0, Math.round(rawWeightedScore)));

  // Knockout Criteria & Domain Mismatch Flagging
  const mandatoryRequirementFailed =
    (mandatoryCount > 0 && mandatoryMetCount < mandatoryCount) ||
    hasDomainMismatch;

  if (hasDomainMismatch) {
    finalScore = Math.min(finalScore, 15);
  }

  // ==========================================================================
  // DETERMINISTIC MATCH TIER & RECOMMENDATION
  // ==========================================================================
  let matchLevel: MatchTier;
  if (finalScore >= 85) matchLevel = "EXCELLENT MATCH";
  else if (finalScore >= 70) matchLevel = "STRONG MATCH";
  else if (finalScore >= 50) matchLevel = "MODERATE MATCH";
  else if (finalScore >= 35) matchLevel = "LOW MATCH";
  else matchLevel = "MINIMAL MATCH";

  let recommendation: "SUBMIT" | "REVIEW" | "DO NOT SUBMIT";
  let recommendationReason: string;

  if (finalScore >= 75 && !mandatoryRequirementFailed) {
    recommendation = "SUBMIT";
    recommendationReason =
      finalScore >= 90
        ? "Outstanding candidate profile demonstrating exceptional alignment across core skills, experience, and mandatory competencies."
        : "Strong overall candidate profile meeting core competencies, verified experience, and mandatory criteria.";
  } else if (finalScore >= 50 && !mandatoryRequirementFailed) {
    recommendation = "REVIEW";
    recommendationReason =
      "Moderate match meeting baseline mandatory criteria. Review specific gaps and skill depth before client submission.";
  } else {
    recommendation = "DO NOT SUBMIT";
    recommendationReason = mandatoryRequirementFailed
      ? `Mandatory criteria gap: ${mandatoryFailures.length} mandatory requirement(s) failed or role domain misalignment detected.`
      : "Candidate score falls below the required threshold for requisition submission.";
  }

  const parameterExplanations = {
    skillsMatch: `${matchedSkills.length} matched requirement skills and ${missingSkills.length} missing skills based on extracted CV evidence.`,
    experienceMatch: `${verifiedCareerYears} yrs verified non-overlapping tenure (${expWeightTotal > 0 ? `${experienceMatch}% against JD experience thresholds` : "assessed against role depth"}).`,
    jobDescriptionMatch: `${jobDescriptionMatch}% alignment between extracted CV responsibilities/competencies and ${jobPosition} JD text.`,
    workExperienceMatch: `${expEntries.length} employment history entries evaluated for role progression and domain relevance.`,
    educationMatch: `${(normalizedCandidate.education || []).length} education entries and ${(normalizedCandidate.certifications || []).length} certifications verified.`,
    profileRelevance: hasDomainMismatch ? domainMismatchReason : `Holistic title, industry, and mandatory compliance fit (${mandatoryCompliancePct}% mandatory satisfied).`,
  };

  const summaryText = `${matchLevel} (${finalScore}% ATS) for ${jobPosition}. Verified ${verifiedCareerYears} yrs experience with ${matchedSkills.length} matched skills${missingSkills.length > 0 ? ` and gaps in ${missingSkills.slice(0, 3).join(", ")}` : ""}.`;

  // Pillar scores for backward compatibility
  const pillarScores: PillarScores = {
    technicalSkills: skillsMatch,
    experience: experienceMatch,
    education: educationMatch,
    genAI: jobDescriptionMatch,
    semanticRelevance: profileRelevance,
    mandatoryCompliance: mandatoryCompliancePct,
    relevantExperience: experienceMatch,
    responsibilities: jobDescriptionMatch,
    semanticSimilarity: jobDescriptionMatch,
    domainFit: profileRelevance,
  };

  const categoryScores = {
    coreSkills: skillsMatch,
    experience: experienceMatch,
    education: educationMatch,
    mandatoryRequirements: mandatoryScore,
    semanticMatch: jobDescriptionMatch,
  };

  const scoreBreakdown = {
    mandatory: {
      score: mandatoryScore,
      max: 100,
      pct: mandatoryScore,
      label:
        mandatoryCount > 0
          ? `Mandatory Compliance (${mandatoryMetCount}/${mandatoryCount})`
          : "Mandatory Compliance",
    },
    skills: {
      score: skillsMatch,
      max: 100,
      pct: skillsMatch,
      label: `Technical Skills Match (${configuredWeights.technicalSkills}%)`,
    },
    experience: {
      score: experienceMatch,
      max: 100,
      pct: experienceMatch,
      label: `Relevant Experience (${configuredWeights.relevantExperience}%)`,
    },
    responsibilities: {
      score: jobDescriptionMatch,
      max: 100,
      pct: jobDescriptionMatch,
      label: `Job Description Match (${configuredWeights.jobDescriptionMatch}%)`,
    },
    preferred: {
      score: preferredScore,
      max: 100,
      pct: preferredScore,
      label:
        preferredCount > 0
          ? `Preferred Criteria (${preferredMatchedSkills.length}/${preferredMatchedSkills.length + preferredMissingSkills.length})`
          : "Preferred Criteria",
    },
    education: {
      score: educationMatch,
      max: 100,
      pct: educationMatch,
      label: `Education & Certifications (${configuredWeights.educationAndCertifications}%)`,
    },
    workHistory: {
      score: workExperienceMatch,
      max: 100,
      pct: workExperienceMatch,
      label: `Previous Work Experience (${configuredWeights.previousWorkExperience}%)`,
    },
    profileRelevance: {
      score: profileRelevance,
      max: 100,
      pct: profileRelevance,
      label: `Overall Profile Relevance (${configuredWeights.overallProfileRelevance}%)`,
    },
  };

  return {
    evaluationId: `eval-${candidate.id}-${Date.now()}`,
    candidateId: candidate.id,
    jobId: job.id,
    atsScore: finalScore,
    overallScore: finalScore,
    finalScore,
    overallMatch: finalScore,
    rawScore: Math.round(rawWeightedScore),
    skillsMatch,
    experienceMatch,
    jobDescriptionMatch,
    workExperienceMatch,
    educationMatch,
    profileRelevance,
    matchedSkills: Array.from(new Set(matchedSkills)),
    missingSkills: Array.from(new Set(missingSkills)),
    mandatoryMatchedSkills: Array.from(new Set(mandatoryMatchedSkills)),
    mandatoryMissingSkills: Array.from(new Set(mandatoryMissingSkills)),
    preferredMatchedSkills: Array.from(new Set(preferredMatchedSkills)),
    preferredMissingSkills: Array.from(new Set(preferredMissingSkills)),
    mandatorySkillCompliance: {
      matched: Array.from(new Set(mandatoryMatchedSkills)).length,
      total: Array.from(new Set([...mandatoryMatchedSkills, ...mandatoryMissingSkills])).length,
      pct:
        mandatoryMatchedSkills.length + mandatoryMissingSkills.length > 0
          ? Math.round((mandatoryMatchedSkills.length / (mandatoryMatchedSkills.length + mandatoryMissingSkills.length)) * 100)
          : 100,
    },
    preferredSkillCompliance: {
      matched: Array.from(new Set(preferredMatchedSkills)).length,
      total: Array.from(new Set([...preferredMatchedSkills, ...preferredMissingSkills])).length,
      pct:
        preferredMatchedSkills.length + preferredMissingSkills.length > 0
          ? Math.round((preferredMatchedSkills.length / (preferredMatchedSkills.length + preferredMissingSkills.length)) * 100)
          : 100,
    },
    experienceGaps: Array.from(new Set(experienceGaps)),
    relevantExperience: `${verifiedCareerYears} yrs`,
    relevantExperienceDetails,
    parameterExplanations,
    summary: summaryText,
    status: "completed",
    matchLevel,
    categoryScores,
    mandatoryCompliance: {
      total: mandatoryCount,
      matched: mandatoryMetCount,
      met: mandatoryMetCount,
      failed: mandatoryCount - mandatoryMetCount,
      percentage: mandatoryCompliancePct,
      passed: !mandatoryRequirementFailed,
    },
    mandatoryComplianceScore: mandatoryCompliancePct,
    mandatoryRequirementFailed,
    mandatoryFailures,
    preferredBonus,
    requirements: reqResults,
    requirementResults: reqResults,
    strengths: Array.from(new Set(strengths)),
    gaps: Array.from(new Set(gaps)),
    warnings,
    recommendation,
    recommendationReason,
    scoringConfigVersion: CENTRALIZED_ATS_SCORING_VERSION,
    evaluatedAt: now,
    pillarScores,
    pillars: pillarScores,
    scoreBreakdown,
    auditData: {
      version: CENTRALIZED_ATS_SCORING_VERSION,
      weights: ATS_WEIGHTS,
      categoryScores: {
        coreSkills: skillsMatch,
        experience: experienceMatch,
        education: educationMatch,
        mandatory: mandatoryScore,
        semantic: jobDescriptionMatch,
      },
      preferredBonus,
      finalScore,
      evaluatedAt: now,
    },
  };
}
