import prisma from '../config/prisma';
import { CandidateRecord } from '../controllers/candidateController';
import {
  MatchStatus,
  EvidenceConfidence,
  MatchTier,
  MandatoryFailureDetail,
  PillarScores
} from './atsScoringEngine';
import {
  calculateCentralizedATSScore,
  CENTRALIZED_ATS_SCORING_VERSION
} from './centralizedATSScoringService';
import {
  evaluateCandidateWithGemini,
  getConfigurableScoringWeights,
} from './geminiEvaluationService';
import {
  evaluateLocationCompatibility,
  LocationCompatibilityResult,
} from '../utils/locationUtils';

export class AiScoringFailedError extends Error {
  public readonly retryable: boolean;
  public readonly isQuotaExhausted: boolean;
  constructor(message: string, retryable = true, isQuotaExhausted = false) {
    super(message);
    this.name = 'AiScoringFailedError';
    this.retryable = retryable;
    this.isQuotaExhausted = isQuotaExhausted;
  }
}

export type EvaluationStatus =
  | 'MATCHED'
  | 'PARTIAL'
  | 'NOT_MATCHED'
  | 'UNKNOWN'
  | 'FULLY MET'
  | 'PARTIALLY MET'
  | 'NOT MET'
  | 'NOT FOUND';

export interface RequirementEvaluationResult {
  id: string;
  requirement: string;
  category: string;
  mandatory: boolean;
  isMandatory: boolean;
  evidence: string;
  candidateEvidence: string;
  evidenceSource: string;
  status: MatchStatus;
  confidence: 'High' | 'Medium' | 'Low';
  weight: number;
  score: number;
  failureReason?: string;
  verificationNote?: string;
  evidenceType?: EvidenceConfidence;
  // Controlled AI Fields
  aiMatchState?: 'MATCH' | 'NO_MATCH' | 'UNCERTAIN';
  aiEvidence?: string;
  aiConfidence?: 'HIGH' | 'MEDIUM' | 'LOW';
  aiMatchType?: string;
  isInferred?: boolean;
  sourceEvidence?: string;
}

export interface CandidateEvaluationPayload {
  evaluationId?: string;
  candidateId: string;
  candidateName: string;
  candidateRole: string;
  candidateCompany: string;
  candidateEmail: string;
  candidatePhone: string;
  candidateLocation: string;
  jobId: string;
  jobTitle: string;
  jobClient: string;
  jobLocation?: string;
  jobWorkMode?: string;
  locationMatch?: LocationCompatibilityResult;
  rawScore?: number;
  baseDeterministicScore?: number;
  aiSemanticAdjustment?: number;
  aiAssistanceEnabled?: boolean;
  inferredRequirementsCount?: number;
  overallMatch: number;
  atsScore: number;
  overallScore: number;
  skillsMatch: number;
  experienceMatch: number;
  jobDescriptionMatch: number;
  workExperienceMatch: number;
  educationMatch: number;
  profileRelevance: number;
  matchedSkills: string[];
  missingSkills: string[];
  mandatoryMatchedSkills?: string[];
  mandatoryMissingSkills?: string[];
  preferredMatchedSkills?: string[];
  preferredMissingSkills?: string[];
  mandatorySkillCompliance?: { matched: number; total: number; pct: number };
  preferredSkillCompliance?: { matched: number; total: number; pct: number };
  experienceGaps: string[];
  relevantExperience?: string;
  relevantExperienceDetails?: {
    totalYears: number;
    relevantYears: number;
    relevantRoles: Array<{ title: string; company: string; duration: string }>;
    summary: string;
  };
  parameterExplanations?: Record<string, string>;
  summary?: string;
  status: 'completed' | 'failed';
  matchLevel: MatchTier;
  mandatoryRequirementFailed: boolean;
  mandatoryComplianceScore: number;
  mandatoryFailures: MandatoryFailureDetail[];
  mandatoryCompliance: {
    total: number;
    met: number;
    failed: number;
    passed: boolean;
  };
  recommendation: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT';
  recommendationReason: string;
  pillarScores: PillarScores;
  pillars: PillarScores;
  scoreBreakdown: {
    mandatory: { score: number; max: number; pct: number; label: string };
    skills: { score: number; max: number; pct: number; label: string };
    experience: { score: number; max: number; pct: number; label: string };
    responsibilities: { score: number; max: number; pct: number; label: string };
    preferred: { score: number; max: number; pct: number; label: string };
    education?: { score: number; max: number; pct: number; label: string };
    workHistory?: { score: number; max: number; pct: number; label: string };
    profileRelevance?: { score: number; max: number; pct: number; label: string };
  };
  summaryCounts: {
    mandatoryTotal: number;
    preferredTotal: number;
    matched: number;
    partial: number;
    notMatched: number;
    unknown: number;
    // Compatibility fields
    fullyMet: number;
    partiallyMet: number;
    notMet: number;
    needsVerification: number;
    notFound: number;
  };
  requirements: RequirementEvaluationResult[];
  requirementResults: RequirementEvaluationResult[];
  explanation: {
    summary: string;
    strengths: string[];
    gaps: string[];
    mandatoryStatus: string;
  };
  strengths: string[];
  gaps: string[];
  warnings: string[];
  scoringConfigVersion: string;
  evaluatedAt: string;
  evaluator: string;
}

const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const getPythonServiceUrls = (): string[] => {
  const configured = (process.env.DOCUMENT_PROCESSOR_URL || '').trim().replace(/\/+$/, '');
  const remote = (process.env.REMOTE_DOCUMENT_PROCESSOR_URL || '').trim().replace(/\/+$/, '');
  const isProd = process.env.NODE_ENV === 'production';
  const local = 'http://127.0.0.1:8000';
  const isLoopbackUrl = (u: string) => {
    try {
      const parsed = new URL(u);
      return /^(127\.0\.0\.1|localhost|0\.0\.0\.0|::1)$/i.test(parsed.hostname);
    } catch {
      return false;
    }
  };
  const urls: string[] = [];
  if (configured && !(IS_SERVERLESS && isLoopbackUrl(configured))) urls.push(configured);
  if (remote && !urls.includes(remote) && !(IS_SERVERLESS && isLoopbackUrl(remote))) urls.push(remote);
  if (!isProd && !IS_SERVERLESS && !urls.includes(local)) urls.push(local);
  return urls;
};

const EVAL_TIMEOUT_MS = parseInt(process.env.PYTHON_EVAL_TIMEOUT_MS || process.env.PYTHON_TIMEOUT_MS || (IS_SERVERLESS ? '8000' : '15000'), 10);

let lastEvaluationHealthCheck = 0;
let evaluationServiceHealthyUrl: string | null = null;

async function getHealthyEvaluationServiceUrl(): Promise<string | null> {
  const now = Date.now();
  const cacheDuration = evaluationServiceHealthyUrl ? 30000 : 5000;
  if (now - lastEvaluationHealthCheck < cacheDuration) {
    return evaluationServiceHealthyUrl;
  }
  const urls = getPythonServiceUrls();
  for (const url of urls) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), IS_SERVERLESS ? 2000 : 5000);
      const res = await fetch(`${url}/health`, { signal: controller.signal }).catch(() => null);
      clearTimeout(timeoutId);
      if (res && res.ok) {
        evaluationServiceHealthyUrl = url;
        lastEvaluationHealthCheck = now;
        return url;
      }
    } catch {}
  }
  evaluationServiceHealthyUrl = null;
  lastEvaluationHealthCheck = now;
  return null;
}

/**
 * Evaluates a single candidate against a job's confirmed requirements
 * Prioritizes Local Free AI Semantic Matching (all-MiniLM-L6-v2) with robust fallback
 */
export async function evaluateCandidateAgainstRequirements(
  candidate: CandidateRecord,
  job: { id: string; position?: string; title?: string; client?: string; company?: string; location?: string; workMode?: string; work_mode?: string; jd_text?: string; normalized_jd?: any },
  requirements: Array<{
    id: string;
    requirement: string;
    category?: string | null;
    weight?: number;
    is_mandatory?: boolean;
    isMandatory?: boolean;
    needs_verification?: boolean;
    source_evidence?: string | null;
    aliases?: string[];
    context?: string | null;
  }>
): Promise<CandidateEvaluationPayload> {
  // Guard: Do NOT execute scoring before CV text extraction completes
  if (candidate.parsingStatus === 'FAILED' || !candidate.rawText || candidate.rawText.trim().length < 20) {
    throw new AiScoringFailedError(
      'Cannot evaluate candidate before CV text extraction completes cleanly.',
      false,
      false
    );
  }

  // Enrich requirements with aliases from job.normalized_jd if present
  const aliasLookup = new Map<string, string[]>();
  if (job.normalized_jd) {
    const allNormReqs = [
      ...(job.normalized_jd.mandatory_requirements || []),
      ...(job.normalized_jd.preferred_requirements || [])
    ];
    for (const nr of allNormReqs) {
      if (nr.name && Array.isArray(nr.aliases) && nr.aliases.length > 0) {
        aliasLookup.set(nr.name.toLowerCase().trim(), nr.aliases);
      }
    }
  }

  const enrichedRequirements = requirements.map(r => {
    const reqLower = r.requirement.toLowerCase();
    let aliases = r.aliases || [];
    if (aliases.length === 0) {
      for (const [name, aList] of aliasLookup.entries()) {
        if (reqLower.includes(name) || name.includes(reqLower)) {
          aliases = aList;
          break;
        }
      }
    }
    return {
      ...r,
      aliases
    };
  });

  const configuredWeights = getConfigurableScoringWeights();

  // 1. Optional Python Semantic Evidence Extraction + Authoritative Gemini AI Scoring (parallel/guarded)
  let aiSemanticEvidence: any[] = [];
  let evaluator = 'TaskNera Gemini AI + Evidence Scoring Engine v7.0.0';
  const serviceUrl = await getHealthyEvaluationServiceUrl();

  const pythonPromise = serviceUrl
    ? (async () => {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), EVAL_TIMEOUT_MS);
          const response = await fetch(`${serviceUrl}/evaluate-ai`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              candidate,
              job,
              requirements: enrichedRequirements
            }),
            signal: controller.signal
          });
          clearTimeout(timeoutId);
          if (response.ok) {
            const aiResult: any = await response.json();
            if (aiResult && Array.isArray(aiResult.requirements)) {
              aiSemanticEvidence = aiResult.requirements;
            }
          }
        } catch (err: any) {
          console.warn(`[EvaluationService] Python semantic service (${serviceUrl}) unavailable:`, err.message);
        }
      })()
    : Promise.resolve();

  const aiEvalPromise = evaluateCandidateWithGemini({
    candidate,
    job,
    requirements: enrichedRequirements,
    weights: configuredWeights,
  });

  const [, aiEval] = await Promise.all([pythonPromise, aiEvalPromise]);

  // Strict AI failure rule: if AI scoring fails, do NOT invent a fake score unless explicitly allowed
  const allowDeterministicFallback = process.env.ALLOW_DETERMINISTIC_FALLBACK_ON_AI_ERROR === 'true';
  if (!aiEval.success && !allowDeterministicFallback) {
    throw new AiScoringFailedError(
      aiEval.error || 'AI evaluation model failed to produce a valid candidate score.',
      aiEval.retryable !== false,
      Boolean(aiEval.isQuotaExhausted)
    );
  }

  // Merge AI requirement assessments into semanticEvidence when available
  const combinedSemanticEvidence = [
    ...(aiSemanticEvidence || []),
    ...((aiEval.requirementAssessments || []).map((ra) => ({
      requirement: ra.requirement,
      status: ra.status,
      candidateEvidence: ra.evidence,
      evidence: ra.evidence,
      failureReason: ra.failureReason,
    }))),
  ];

  // 2. Deterministic CV Evidence Cross-Check Engine (v7.0.0)
  const centralResult = calculateCentralizedATSScore({
    candidate,
    job: {
      id: job.id,
      position: job.position || job.title,
      title: job.position || job.title,
      client: job.client || job.company,
      company: job.client || job.company,
      jd_text: job.jd_text,
      normalized_jd: job.normalized_jd
    },
    requirements: enrichedRequirements as any,
    semanticEvidence: combinedSemanticEvidence.length > 0 ? combinedSemanticEvidence : undefined
  });

  // 3. Reconcile Verified AI Scores + Evidence Checks into Unified 6-Parameter Score
  const useAiScores = Boolean(aiEval.success && typeof aiEval.overallScore === 'number');
  const skillsMatch = useAiScores ? aiEval.skillsMatch! : centralResult.skillsMatch;
  const experienceMatch = useAiScores ? aiEval.experienceMatch! : centralResult.experienceMatch;
  const jobDescriptionMatch = useAiScores ? aiEval.jobDescriptionMatch! : centralResult.jobDescriptionMatch;
  const workExperienceMatch = useAiScores ? aiEval.workExperienceMatch! : centralResult.workExperienceMatch;
  const educationMatch = useAiScores ? aiEval.educationMatch! : centralResult.educationMatch;
  const profileRelevance = useAiScores ? aiEval.profileRelevance! : centralResult.profileRelevance;

  const finalScore = Math.min(
    100,
    Math.max(
      0,
      Math.round(
        (skillsMatch * configuredWeights.technicalSkills +
          experienceMatch * configuredWeights.relevantExperience +
          jobDescriptionMatch * configuredWeights.jobDescriptionMatch +
          workExperienceMatch * configuredWeights.previousWorkExperience +
          educationMatch * configuredWeights.educationAndCertifications +
          profileRelevance * configuredWeights.overallProfileRelevance) /
          100
      )
    )
  );

  const mandatoryFailed = Boolean(centralResult.mandatoryRequirementFailed || aiEval.mandatoryRequirementFailed);
  const matchLevel =
    finalScore >= 85
      ? 'EXCELLENT MATCH'
      : finalScore >= 70
      ? 'STRONG MATCH'
      : finalScore >= 50
      ? 'MODERATE MATCH'
      : finalScore >= 35
      ? 'LOW MATCH'
      : 'MINIMAL MATCH';

  const recommendation: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT' =
    finalScore >= 75 && !mandatoryFailed
      ? 'SUBMIT'
      : finalScore >= 50 && !mandatoryFailed
      ? 'REVIEW'
      : 'DO NOT SUBMIT';

  const matchedSkills = Array.from(
    new Set([...(aiEval.matchedSkills || []), ...(centralResult.matchedSkills || [])])
  );
  const missingSkills = Array.from(
    new Set([
      ...(aiEval.missingSkills || []),
      ...(centralResult.missingSkills || []),
    ].filter((s) => !matchedSkills.some((m) => m.toLowerCase() === s.toLowerCase())))
  );
  const experienceGaps = Array.from(
    new Set([...(aiEval.experienceGaps || []), ...(centralResult.experienceGaps || [])])
  );
  const locationAnalysis = evaluateLocationCompatibility({
    jobLocation: job.location || job.normalized_jd?.location || '',
    workMode: job.workMode || job.work_mode || job.normalized_jd?.work_mode || '',
    candidateLocation: candidate.location || '',
    candidateTextFallback: candidate.rawText || candidate.summary || '',
  });
  if (
    locationAnalysis.status === 'MISMATCH' &&
    !experienceGaps.some((g) => g.toLowerCase().includes('location'))
  ) {
    experienceGaps.push(locationAnalysis.reason);
  }

  const baseSummaryText = (useAiScores && aiEval.summary) ? aiEval.summary : centralResult.summary;
  const summaryText =
    locationAnalysis.status === 'MISMATCH' &&
    baseSummaryText &&
    !baseSummaryText.toLowerCase().includes('location')
      ? `${baseSummaryText} (${locationAnalysis.reason})`
      : baseSummaryText;

  const baseParamExplanations = (useAiScores && aiEval.parameterExplanations)
    ? { ...aiEval.parameterExplanations }
    : { ...centralResult.parameterExplanations };
  if (locationAnalysis.status !== 'UNKNOWN' && locationAnalysis.reason) {
    const prevRel = String(baseParamExplanations.profileRelevance || '').trim();
    if (!prevRel.toLowerCase().includes('location') && !prevRel.toLowerCase().includes('remote')) {
      baseParamExplanations.profileRelevance = prevRel
        ? `${prevRel} Location analysis: ${locationAnalysis.reason}.`
        : `Location analysis: ${locationAnalysis.reason}.`;
    }
  }
  const parameterExplanations = baseParamExplanations;

  if (useAiScores && aiEval.modelUsed) {
    evaluator = `Gemini AI (${aiEval.modelUsed}) + Centralized Evidence Verification v${CENTRALIZED_ATS_SCORING_VERSION}`;
  }

  const mappedReqs: RequirementEvaluationResult[] = centralResult.requirements.map(r => ({
    id: r.id,
    requirement: r.requirement,
    category: r.category,
    mandatory: r.mandatory,
    isMandatory: r.mandatory,
    evidence: r.candidateEvidence || r.evidence || '',
    candidateEvidence: r.candidateEvidence || r.evidence || '',
    evidenceSource: r.evidenceSource || 'Centralized ATS Evaluation',
    status: r.status,
    confidence: r.confidence || 'High',
    weight: r.weight,
    score: r.score,
    failureReason: r.failureReason,
    evidenceType: r.evidenceType
  }));

  const reqSkillItems = mappedReqs.filter((r) => {
    const cat = String(r.category || '').toLowerCase();
    return !cat.includes('experience') && !cat.includes('education') && !cat.includes('location') && !cat.includes('notice');
  });
  const reqMandMatched = reqSkillItems.filter((r) => r.mandatory && (r.status === 'MATCHED' || r.status === 'PARTIAL')).map((r) => r.requirement);
  const reqMandMissing = reqSkillItems.filter((r) => r.mandatory && r.status !== 'MATCHED' && r.status !== 'PARTIAL').map((r) => r.requirement);
  const reqPrefMatched = reqSkillItems.filter((r) => !r.mandatory && (r.status === 'MATCHED' || r.status === 'PARTIAL')).map((r) => r.requirement);
  const reqPrefMissing = reqSkillItems.filter((r) => !r.mandatory && r.status !== 'MATCHED' && r.status !== 'PARTIAL').map((r) => r.requirement);

  const mandatoryMatchedSkills = Array.from(new Set([...(centralResult.mandatoryMatchedSkills || []), ...reqMandMatched]));
  const mandatoryMissingSkills = Array.from(new Set([...(centralResult.mandatoryMissingSkills || []), ...reqMandMissing]))
    .filter((s) => !mandatoryMatchedSkills.some((m) => m.toLowerCase() === s.toLowerCase()));
  const preferredMatchedSkills = Array.from(new Set([...(centralResult.preferredMatchedSkills || []), ...reqPrefMatched]));
  const preferredMissingSkills = Array.from(new Set([...(centralResult.preferredMissingSkills || []), ...reqPrefMissing]))
    .filter((s) => !preferredMatchedSkills.some((m) => m.toLowerCase() === s.toLowerCase()));

  return {
    evaluationId: centralResult.evaluationId,
    candidateId: candidate.id,
    candidateName: candidate.name || 'Candidate',
    candidateRole: candidate.currentTitle || job.position || job.title || 'Professional',
    candidateCompany: candidate.currentCompany || 'Organization',
    candidateEmail: candidate.email || '',
    candidatePhone: candidate.phone || '',
    candidateLocation: candidate.location || '',
    jobId: job.id,
    jobTitle: job.position || job.title || 'Job Position',
    jobClient: job.client || job.company || 'Client',
    jobLocation: job.location || job.normalized_jd?.location || '',
    jobWorkMode: job.workMode || job.work_mode || job.normalized_jd?.work_mode || '',
    locationMatch: locationAnalysis,
    rawScore: finalScore,
    baseDeterministicScore: centralResult.atsScore,
    aiSemanticAdjustment: finalScore - centralResult.atsScore,
    aiAssistanceEnabled: useAiScores || Boolean(Array.isArray(aiSemanticEvidence) && aiSemanticEvidence.length > 0),
    inferredRequirementsCount: 0,
    overallMatch: finalScore,
    atsScore: finalScore,
    overallScore: finalScore,
    skillsMatch,
    experienceMatch,
    jobDescriptionMatch,
    workExperienceMatch,
    educationMatch,
    profileRelevance,
    matchedSkills,
    missingSkills,
    mandatoryMatchedSkills,
    mandatoryMissingSkills,
    preferredMatchedSkills,
    preferredMissingSkills,
    mandatorySkillCompliance: {
      matched: mandatoryMatchedSkills.length,
      total: mandatoryMatchedSkills.length + mandatoryMissingSkills.length,
      pct:
        mandatoryMatchedSkills.length + mandatoryMissingSkills.length > 0
          ? Math.round((mandatoryMatchedSkills.length / (mandatoryMatchedSkills.length + mandatoryMissingSkills.length)) * 100)
          : 100,
    },
    preferredSkillCompliance: {
      matched: preferredMatchedSkills.length,
      total: preferredMatchedSkills.length + preferredMissingSkills.length,
      pct:
        preferredMatchedSkills.length + preferredMissingSkills.length > 0
          ? Math.round((preferredMatchedSkills.length / (preferredMatchedSkills.length + preferredMissingSkills.length)) * 100)
          : 100,
    },
    experienceGaps,
    relevantExperience: aiEval.relevantExperienceSummary || centralResult.relevantExperience,
    relevantExperienceDetails: {
      ...(centralResult.relevantExperienceDetails || {
        totalYears: 0,
        relevantYears: 0,
        relevantRoles: [],
        summary: '',
      }),
      summary:
        (useAiScores && aiEval.relevantExperienceSummary) ||
        centralResult.relevantExperienceDetails?.summary ||
        centralResult.relevantExperience,
    },
    parameterExplanations,
    summary: summaryText,
    status: 'completed',
    matchLevel,
    mandatoryRequirementFailed: mandatoryFailed,
    mandatoryComplianceScore: centralResult.mandatoryComplianceScore,
    mandatoryFailures: centralResult.mandatoryFailures,
    mandatoryCompliance: centralResult.mandatoryCompliance,
    recommendation,
    recommendationReason: summaryText,
    pillarScores: {
      ...centralResult.pillarScores,
      technicalSkills: skillsMatch,
      experience: experienceMatch,
      relevantExperience: experienceMatch,
      education: educationMatch,
      responsibilities: jobDescriptionMatch,
      semanticSimilarity: jobDescriptionMatch,
      semanticRelevance: profileRelevance,
      domainFit: profileRelevance,
    },
    pillars: {
      ...centralResult.pillars,
      technicalSkills: skillsMatch,
      experience: experienceMatch,
      relevantExperience: experienceMatch,
      education: educationMatch,
      responsibilities: jobDescriptionMatch,
      semanticSimilarity: jobDescriptionMatch,
      semanticRelevance: profileRelevance,
      domainFit: profileRelevance,
    },
    scoreBreakdown: {
      ...centralResult.scoreBreakdown,
      skills: { score: skillsMatch, max: 100, pct: skillsMatch, label: `Technical Skills Match (${configuredWeights.technicalSkills}%)` },
      experience: { score: experienceMatch, max: 100, pct: experienceMatch, label: `Relevant Experience (${configuredWeights.relevantExperience}%)` },
      responsibilities: { score: jobDescriptionMatch, max: 100, pct: jobDescriptionMatch, label: `Job Description Match (${configuredWeights.jobDescriptionMatch}%)` },
      preferred: centralResult.scoreBreakdown.preferred,
      education: { score: educationMatch, max: 100, pct: educationMatch, label: `Education & Certifications (${configuredWeights.educationAndCertifications}%)` },
      workHistory: { score: workExperienceMatch, max: 100, pct: workExperienceMatch, label: `Previous Work Experience (${configuredWeights.previousWorkExperience}%)` },
      profileRelevance: { score: profileRelevance, max: 100, pct: profileRelevance, label: `Overall Profile Relevance (${configuredWeights.overallProfileRelevance}%)` },
    },
    summaryCounts: {
      mandatoryTotal: centralResult.mandatoryCompliance.total,
      preferredTotal: mappedReqs.filter(r => !r.mandatory).length,
      matched: mappedReqs.filter(r => r.status === 'MATCHED').length,
      partial: mappedReqs.filter(r => r.status === 'PARTIAL').length,
      notMatched: mappedReqs.filter(r => r.status === 'NOT_MATCHED').length,
      unknown: mappedReqs.filter(r => r.status === 'UNKNOWN').length,
      fullyMet: mappedReqs.filter(r => r.status === 'MATCHED').length,
      partiallyMet: mappedReqs.filter(r => r.status === 'PARTIAL').length,
      notMet: mappedReqs.filter(r => r.status === 'NOT_MATCHED').length,
      needsVerification: 0,
      notFound: mappedReqs.filter(r => r.status === 'NOT_MATCHED').length
    },
    requirements: mappedReqs,
    requirementResults: mappedReqs,
    strengths: centralResult.strengths,
    gaps: Array.from(new Set([...centralResult.gaps, ...experienceGaps])),
    warnings: centralResult.warnings,
    explanation: {
      summary: summaryText,
      strengths: centralResult.strengths,
      gaps: Array.from(new Set([...centralResult.gaps, ...experienceGaps])),
      mandatoryStatus: mandatoryFailed ? 'FAILED' : 'PASSED'
    },
    scoringConfigVersion: CENTRALIZED_ATS_SCORING_VERSION,
    evaluatedAt: new Date().toISOString(),
    evaluator
  };
}
