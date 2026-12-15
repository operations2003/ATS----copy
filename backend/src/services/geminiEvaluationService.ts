import { getOrderedGeminiCandidateModels } from './geminiService';
import { geminiRateLimiter } from './geminiCvService';
import { CandidateRecord } from '../controllers/candidateController';

export interface ScoringWeightsConfig {
  technicalSkills: number;
  relevantExperience: number;
  jobDescriptionMatch: number;
  previousWorkExperience: number;
  educationAndCertifications: number;
  overallProfileRelevance: number;
}

export const DEFAULT_SCORING_WEIGHTS: ScoringWeightsConfig = {
  technicalSkills: 30,
  relevantExperience: 25,
  jobDescriptionMatch: 20,
  previousWorkExperience: 10,
  educationAndCertifications: 5,
  overallProfileRelevance: 10,
};

/**
 * Loads configurable 6-parameter ATS weights (default 30/25/20/10/5/10),
 * validating that non-negative percentages sum cleanly to 100.
 */
export function getConfigurableScoringWeights(override?: Partial<ScoringWeightsConfig>): ScoringWeightsConfig {
  let envConfig: Partial<ScoringWeightsConfig> = {};
  if (process.env.ATS_WEIGHTS_JSON) {
    try {
      envConfig = JSON.parse(process.env.ATS_WEIGHTS_JSON);
    } catch { }
  }

  const merged: ScoringWeightsConfig = {
    technicalSkills: Number(override?.technicalSkills ?? envConfig.technicalSkills ?? DEFAULT_SCORING_WEIGHTS.technicalSkills),
    relevantExperience: Number(override?.relevantExperience ?? envConfig.relevantExperience ?? DEFAULT_SCORING_WEIGHTS.relevantExperience),
    jobDescriptionMatch: Number(override?.jobDescriptionMatch ?? envConfig.jobDescriptionMatch ?? DEFAULT_SCORING_WEIGHTS.jobDescriptionMatch),
    previousWorkExperience: Number(override?.previousWorkExperience ?? envConfig.previousWorkExperience ?? DEFAULT_SCORING_WEIGHTS.previousWorkExperience),
    educationAndCertifications: Number(override?.educationAndCertifications ?? envConfig.educationAndCertifications ?? DEFAULT_SCORING_WEIGHTS.educationAndCertifications),
    overallProfileRelevance: Number(override?.overallProfileRelevance ?? envConfig.overallProfileRelevance ?? DEFAULT_SCORING_WEIGHTS.overallProfileRelevance),
  };

  const values = Object.values(merged);
  const sum = values.reduce((acc, v) => acc + (Number.isFinite(v) && v >= 0 ? v : 0), 0);
  if (Math.abs(sum - 100) > 0.01) {
    console.warn(`[ATS Weights] Custom weights sum to ${sum} instead of 100. Reverting to validated 30/25/20/10/5/10 defaults.`);
    return { ...DEFAULT_SCORING_WEIGHTS };
  }
  return merged;
}

export interface GeminiEvaluationOutput {
  success: boolean;
  status: 'completed' | 'failed';
  modelUsed?: string;
  isQuotaExhausted?: boolean;
  retryable?: boolean;
  error?: string;
  weights: ScoringWeightsConfig;
  candidateName: string;
  overallScore?: number;
  skillsMatch?: number;
  experienceMatch?: number;
  jobDescriptionMatch?: number;
  workExperienceMatch?: number;
  educationMatch?: number;
  profileRelevance?: number;
  parameterExplanations?: {
    skillsMatch: string;
    experienceMatch: string;
    jobDescriptionMatch: string;
    workExperienceMatch: string;
    educationMatch: string;
    profileRelevance: string;
  };
  matchedSkills?: string[];
  missingSkills?: string[];
  relevantExperienceSummary?: string;
  experienceGaps?: string[];
  summary?: string;
  mandatoryRequirementFailed?: boolean;
  recommendation?: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT';
  requirementAssessments?: Array<{
    requirement: string;
    category: string;
    mandatory: boolean;
    status: 'MATCHED' | 'PARTIAL' | 'NOT_MATCHED';
    evidence: string;
    failureReason?: string;
  }>;
}

const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const EVAL_TIMEOUT_MS = parseInt(process.env.GEMINI_EVAL_TIMEOUT_MS || (IS_SERVERLESS ? '16000' : '24000'), 10);
const EVAL_MAX_RETRIES = parseInt(process.env.GEMINI_MAX_RETRIES || (IS_SERVERLESS ? '1' : '2'), 10);
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function clampPct(n: any): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.round(n)));
}

/**
 * Verifies that a skill string is actually evidenced in the extracted candidate profile or resume text.
 * Prevents the AI model from awarding ungrounded skills not present in CV evidence.
 */
export function isSkillSupportedByCvEvidence(skill: string, candidate: CandidateRecord): boolean {
  const clean = String(skill || '').trim().toLowerCase();
  if (!clean || clean.length < 2) return false;

  const extractedSkillSet = new Set(
    [
      ...(candidate.skills || []),
      ...(candidate.technologies || []),
      ...(candidate.tools || []),
    ].map((s) => String(s || '').trim().toLowerCase())
  );

  if (extractedSkillSet.has(clean)) return true;

  const corpus = [
    candidate.rawText || '',
    candidate.summary || '',
    candidate.currentTitle || '',
    ...(candidate.skills || []),
    ...(candidate.technologies || []),
    ...(candidate.tools || []),
    ...(candidate.experience || []).map((e) => `${e.title || ''} ${e.company || ''} ${e.description || ''}`),
    ...(candidate.projects || []).map((p) => `${p.name || ''} ${p.description || ''} ${(p.technologies || []).join(' ')}`),
    ...(candidate.certifications || []).map((c: any) => (typeof c === 'string' ? c : c?.name || '')),
  ]
    .join('\n')
    .toLowerCase();

  // Check whole-token / normalized alphanumeric phrase presence in CV corpus
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (clean.length <= 2) {
    return new RegExp(`(?:^|[^a-z0-9+#.])${escaped}(?:$|[^a-z0-9+#.])`, 'i').test(corpus);
  }
  if (corpus.includes(clean)) return true;

  // Check alias stripped punctuation (e.g., Node.js vs nodejs)
  const stripped = clean.replace(/[^a-z0-9]/g, '');
  if (stripped.length >= 3 && corpus.replace(/[^a-z0-9]/g, '').includes(stripped)) {
    return true;
  }

  return false;
}

const AI_SCORING_SYSTEM_PROMPT = `You are a Principal ATS Evaluator & Technical Recruiter.
Evaluate the candidate's EXTRACTED CV profile strictly against the Job Description (JD) and its requirements.

STRICT EVIDENCE RULES:
1. NEVER hallucinate or award skills, years of experience, companies, degrees, or certifications that do not appear in the provided Candidate Profile or Resume Text.
2. Score each of the 6 independent parameters on a 0 to 100 scale based ONLY on factual CV evidence:
   - "skillsMatch" (Weight 30%): Match between candidate's verified technical/domain skills and JD required skills/tools.
   - "experienceMatch" (Weight 25%): Relevant years & domain depth compared to JD required experience.
   - "jobDescriptionMatch" (Weight 20%): Direct alignment of candidate's responsibilities, projects, and competencies with core JD duties.
   - "workExperienceMatch" (Weight 10%): Quality, progression, stability, and relevance of previous organizations/roles.
   - "educationMatch" (Weight 5%): Alignment of degrees & verified certifications with JD requirements (if none specified in JD, score ~70 for complete standard degree, higher if degree/cert matches domain, lower if incomplete).
   - "profileRelevance" (Weight 10%): Overall holistic fit for the target role (title seniority, industry, location/communication fit).
3. "matchedSkills": List ONLY skills explicitly required or relevant to the JD that ARE directly supported by the candidate's CV.
4. "missingSkills": List required/important JD skills NOT found in the candidate's CV.
5. "experienceGaps": Explicitly state tenure shortfalls, missing domain exposure, or missing career continuity (or [] if none).
6. For each requirement provided, assess "MATCHED", "PARTIAL", or "NOT_MATCHED" with verbatim CV evidence (or "Not found in CV").
7. "summary": 2-3 concise, factual sentences summarizing strengths and gaps. Do NOT copy generic filler templates.

RETURN ONLY STRICT VALID JSON matching:
{
  "skillsMatch": 0,
  "experienceMatch": 0,
  "jobDescriptionMatch": 0,
  "workExperienceMatch": 0,
  "educationMatch": 0,
  "profileRelevance": 0,
  "parameterExplanations": {
    "skillsMatch": "string",
    "experienceMatch": "string",
    "jobDescriptionMatch": "string",
    "workExperienceMatch": "string",
    "educationMatch": "string",
    "profileRelevance": "string"
  },
  "matchedSkills": ["string"],
  "missingSkills": ["string"],
  "relevantExperienceSummary": "string",
  "experienceGaps": ["string"],
  "summary": "string",
  "mandatoryRequirementFailed": false,
  "requirementAssessments": [
    {
      "requirement": "string",
      "category": "string",
      "mandatory": true,
      "status": "MATCHED | PARTIAL | NOT_MATCHED",
      "evidence": "string",
      "failureReason": "string or empty"
    }
  ]
}`;

export async function evaluateCandidateWithGemini(params: {
  candidate: CandidateRecord;
  job: {
    id: string;
    position?: string;
    title?: string;
    client?: string;
    company?: string;
    location?: string;
    workMode?: string;
    work_mode?: string;
    jd_text?: string;
  };
  requirements: Array<{
    id?: string;
    requirement: string;
    category?: string | null;
    is_mandatory?: boolean;
    isMandatory?: boolean;
    weight?: number;
  }>;
  weights?: ScoringWeightsConfig;
}): Promise<GeminiEvaluationOutput> {
  const weights = getConfigurableScoringWeights(params.weights);
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  const { candidate, job, requirements } = params;

  const isDisabledApi =
    !apiKey ||
    apiKey === 'NONE' ||
    apiKey === 'DISABLED_STAGING' ||
    apiKey === 'DISABLED' ||
    process.env.STAGING_DISABLE_EXTERNAL_AI === 'true';

  if (isDisabledApi) {
    return {
      success: false,
      status: 'failed',
      retryable: true,
      error: 'GEMINI_API_KEY is not configured for AI candidate scoring.',
      weights,
      candidateName: candidate.name || 'Candidate',
    };
  }

  if (!candidate.rawText || candidate.rawText.trim().length < 25) {
    return {
      success: false,
      status: 'failed',
      retryable: false,
      error: 'Cannot execute AI scoring before CV text extraction completes.',
      weights,
      candidateName: candidate.name || 'Candidate',
    };
  }

  const candidateModels = await getOrderedGeminiCandidateModels(apiKey);

  const compactProfile = {
    name: candidate.name,
    currentTitle: candidate.currentTitle,
    currentCompany: candidate.currentCompany,
    location: candidate.location,
    totalExperience: candidate.totalExperience,
    relevantExperience: candidate.relevantExperience || candidate.totalExperience,
    summary: candidate.summary,
    skills: candidate.skills || [],
    experience: (candidate.experience || []).slice(0, 12),
    education: (candidate.education || []).slice(0, 8),
    certifications: candidate.certifications || [],
  };

  const reqLines = requirements.map((r, i) =>
    `${i + 1}. [${r.is_mandatory ?? r.isMandatory ? 'MANDATORY' : 'PREFERRED'} | ${r.category || 'General'}] ${r.requirement}`
  );

  const userPrompt = `JOB DESCRIPTION:
Title: ${job.position || job.title || 'Requisition Position'}
Client: ${job.client || job.company || 'Enterprise Client'}
Location: ${job.location || 'Not specified'}
Work Mode: ${job.workMode || job.work_mode || 'Not specified'}
JD Text:
${(job.jd_text || '').slice(0, 6000) || '(No full JD text provided; use requirements below)'}

REQUIREMENTS CHECKLIST:
${reqLines.length > 0 ? reqLines.join('\n') : '(Derive requirements strictly from JD Title and JD Text)'}

CANDIDATE EXTRACTED PROFILE:
${JSON.stringify(compactProfile, null, 2)}

EXTRACTED CV TEXT (truncated to 12000 chars):
${candidate.rawText.slice(0, 12000)}`;

  const requestBody = {
    contents: [{ parts: [{ text: userPrompt }] }],
    systemInstruction: { parts: [{ text: AI_SCORING_SYSTEM_PROMPT }] },
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1,
      topP: 0.8,
    },
  };

  let lastError = 'AI evaluation failed.';
  let quotaExhausted = false;

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const modelName = candidateModels[mIdx];
    for (let attempt = 1; attempt <= EVAL_MAX_RETRIES; attempt++) {
      let acquired = false;
      const controller = new AbortController();
      let timeoutId: NodeJS.Timeout | undefined;

      try {
        await geminiRateLimiter.acquire();
        acquired = true;
        timeoutId = setTimeout(() => controller.abort(), EVAL_TIMEOUT_MS);
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
        if (timeoutId) clearTimeout(timeoutId);

        if (!response.ok) {
          const errBody = await response.text().catch(() => '');
          lastError = `AI model ${modelName} returned HTTP ${response.status}${errBody ? `: ${errBody.slice(0, 180)}` : ''}`;
          if (response.status === 429 && /Quota exceeded|RESOURCE_EXHAUSTED|daily limit/i.test(errBody)) {
            quotaExhausted = true;
            return {
              success: false,
              status: 'failed',
              isQuotaExhausted: true,
              retryable: true,
              error: 'Gemini daily API quota exhausted during AI scoring.',
              weights,
              candidateName: candidate.name || 'Candidate',
            };
          }
          if (RETRYABLE_STATUS.has(response.status)) {
            if (response.status !== 429 && mIdx < candidateModels.length - 1) {
              break;
            }
            if (attempt < EVAL_MAX_RETRIES) {
              await new Promise((r) => setTimeout(r, 800 * attempt));
              continue;
            }
          }
          break;
        }

        const jsonRes: any = await response.json().catch(() => null);
        const rawContent = jsonRes?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawContent) {
          lastError = `AI model ${modelName} returned empty response content.`;
          break;
        }

        let parsed: any;
        try {
          parsed = JSON.parse(rawContent);
        } catch {
          const match = rawContent.match(/\{[\s\S]*\}/);
          if (!match) {
            lastError = `AI model ${modelName} returned malformed non-JSON evaluation.`;
            if (attempt < EVAL_MAX_RETRIES) continue;
            break;
          }
          parsed = JSON.parse(match[0]);
        }

        const skillsMatch = clampPct(parsed?.skillsMatch);
        const experienceMatch = clampPct(parsed?.experienceMatch);
        const jobDescriptionMatch = clampPct(parsed?.jobDescriptionMatch);
        const workExperienceMatch = clampPct(parsed?.workExperienceMatch);
        const educationMatch = clampPct(parsed?.educationMatch);
        const profileRelevance = clampPct(parsed?.profileRelevance);

        if (
          skillsMatch === null ||
          experienceMatch === null ||
          jobDescriptionMatch === null ||
          workExperienceMatch === null ||
          educationMatch === null ||
          profileRelevance === null
        ) {
          lastError = `AI model ${modelName} omitted required 6-parameter scores.`;
          if (attempt < EVAL_MAX_RETRIES) continue;
          break;
        }

        // Strict evidence grounding: filter matchedSkills against extracted CV evidence
        const rawMatched: string[] = Array.isArray(parsed.matchedSkills) ? parsed.matchedSkills.map(String) : [];
        const verifiedMatched: string[] = [];
        const demotedToMissing: string[] = [];
        for (const sk of rawMatched) {
          const clean = sk.trim();
          if (!clean) continue;
          if (isSkillSupportedByCvEvidence(clean, candidate)) {
            verifiedMatched.push(clean);
          } else {
            demotedToMissing.push(clean);
          }
        }

        const rawMissing: string[] = Array.isArray(parsed.missingSkills) ? parsed.missingSkills.map(String) : [];
        const verifiedMissing = Array.from(
          new Set(
            [...rawMissing, ...demotedToMissing]
              .map((s) => s.trim())
              .filter((s) => s && !verifiedMatched.some((m) => m.toLowerCase() === s.toLowerCase()))
          )
        );

        // Penalize skillsMatch proportionally if AI attempted to claim ungrounded skills
        let adjustedSkillsMatch = skillsMatch;
        if (rawMatched.length > 0 && demotedToMissing.length > 0) {
          const verifiedRatio = verifiedMatched.length / rawMatched.length;
          adjustedSkillsMatch = Math.min(skillsMatch, Math.round(skillsMatch * verifiedRatio));
        }

        const overallScore = Math.min(
          100,
          Math.max(
            0,
            Math.round(
              (adjustedSkillsMatch * weights.technicalSkills +
                experienceMatch * weights.relevantExperience +
                jobDescriptionMatch * weights.jobDescriptionMatch +
                workExperienceMatch * weights.previousWorkExperience +
                educationMatch * weights.educationAndCertifications +
                profileRelevance * weights.overallProfileRelevance) /
                100
            )
          )
        );

        const expGaps: string[] = Array.isArray(parsed.experienceGaps)
          ? parsed.experienceGaps.map((g: any) => String(g).trim()).filter(Boolean)
          : [];
        const summary =
          typeof parsed.summary === 'string' && parsed.summary.trim().length > 10
            ? parsed.summary.trim()
            : `Evaluated against ${job.position || job.title || 'JD'} with overall score ${overallScore}%.`;

        const mandatoryFailed = Boolean(parsed.mandatoryRequirementFailed);
        const recommendation: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT' =
          overallScore >= 75 && !mandatoryFailed
            ? 'SUBMIT'
            : overallScore >= 50 && !mandatoryFailed
            ? 'REVIEW'
            : 'DO NOT SUBMIT';

        const assessments = Array.isArray(parsed.requirementAssessments)
          ? parsed.requirementAssessments.map((ra: any) => {
              const reqLabel = String(ra?.requirement || '').trim();
              const rawEvidence = String(ra?.evidence || '').trim();
              const st = String(ra?.status || 'NOT_MATCHED').toUpperCase();
              let normalizedStatus: 'MATCHED' | 'PARTIAL' | 'NOT_MATCHED' =
                st === 'MATCHED' ? 'MATCHED' : st === 'PARTIAL' ? 'PARTIAL' : 'NOT_MATCHED';

              // Zero-fabrication guard: verify claimed matched skill/evidence actually exists in CV
              const isGenericClaim =
                !rawEvidence ||
                rawEvidence.length < 4 ||
                /^(?:mentioned|present|found|yes|not found in cv)/i.test(rawEvidence);
              if (
                normalizedStatus === 'MATCHED' &&
                String(ra?.category || '').toLowerCase().includes('skill') &&
                isGenericClaim &&
                !isSkillSupportedByCvEvidence(reqLabel, candidate)
              ) {
                normalizedStatus = 'NOT_MATCHED';
              }

              return {
                requirement: reqLabel,
                category: String(ra?.category || 'General'),
                mandatory: Boolean(ra?.mandatory),
                status: normalizedStatus,
                evidence:
                  normalizedStatus === 'NOT_MATCHED'
                    ? 'Not found in CV'
                    : rawEvidence || 'Supported in CV',
                failureReason:
                  normalizedStatus === 'NOT_MATCHED'
                    ? String(ra?.failureReason || 'No verified supporting evidence found in CV.')
                    : ra?.failureReason
                    ? String(ra.failureReason)
                    : undefined,
              };
            })
          : [];

        return {
          success: true,
          status: 'completed',
          modelUsed: modelName,
          weights,
          candidateName: candidate.name || 'Candidate',
          overallScore,
          skillsMatch: adjustedSkillsMatch,
          experienceMatch,
          jobDescriptionMatch,
          workExperienceMatch,
          educationMatch,
          profileRelevance,
          parameterExplanations: {
            skillsMatch: String(parsed?.parameterExplanations?.skillsMatch || `${verifiedMatched.length} matched skills, ${verifiedMissing.length} missing skills.`),
            experienceMatch: String(parsed?.parameterExplanations?.experienceMatch || String(parsed.relevantExperienceSummary || candidate.totalExperience || 'Evaluated against role experience criteria.')),
            jobDescriptionMatch: String(parsed?.parameterExplanations?.jobDescriptionMatch || 'Evaluated against core job description duties and requirements.'),
            workExperienceMatch: String(parsed?.parameterExplanations?.workExperienceMatch || 'Evaluated across career timeline, roles, and employers.'),
            educationMatch: String(parsed?.parameterExplanations?.educationMatch || 'Evaluated against education and certification criteria.'),
            profileRelevance: String(parsed?.parameterExplanations?.profileRelevance || 'Holistic relevance for the target requisition.'),
          },
          matchedSkills: verifiedMatched,
          missingSkills: verifiedMissing,
          relevantExperienceSummary: String(parsed.relevantExperienceSummary || candidate.relevantExperience || candidate.totalExperience || ''),
          experienceGaps: expGaps,
          summary,
          mandatoryRequirementFailed: mandatoryFailed,
          recommendation,
          requirementAssessments: assessments,
        };
      } catch (err: any) {
        if (timeoutId) clearTimeout(timeoutId);
        lastError = err?.name === 'AbortError'
          ? `AI scoring timed out after ${EVAL_TIMEOUT_MS}ms on ${modelName}.`
          : `AI scoring network/execution error on ${modelName}: ${err?.message || 'Unknown error'}`;
        if (attempt < EVAL_MAX_RETRIES) {
          const jitter = Math.floor(Math.random() * 400);
          await new Promise((r) => setTimeout(r, 1000 * attempt + jitter));
          continue;
        }
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
        if (acquired) {
          geminiRateLimiter.release();
        }
      }
    }
  }

  return {
    success: false,
    status: 'failed',
    isQuotaExhausted: quotaExhausted,
    retryable: true,
    error: lastError,
    weights,
    candidateName: candidate.name || 'Candidate',
  };
}
