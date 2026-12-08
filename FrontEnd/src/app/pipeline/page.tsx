'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Header from '@/components/Header';
import { useAuth } from '@/context/AuthContext';
import { atsStore } from '@/lib/atsStore';
import { fetchApi } from '@/lib/api';
import { getResolvedBackendUrl } from '@/lib/backendUrl';
import ClientSubmissionDossierModal, { SubmissionDossierData } from '@/components/ClientSubmissionDossierModal';

type PipelineStage =
  | 'Screened'
  | 'Shortlisted'
  | 'Round 1'
  | 'Round 2'
  | 'Round 3'
  | 'Selected'
  | 'Offered'
  | 'Joined';

type InterviewRound =
  | 'Recruiter Screen'
  | 'Technical Interview'
  | 'Technical Interview (Round 1)'
  | 'Technical Interview (Round 2)'
  | 'Managerial / System Design'
  | 'Leadership / HR Round'
  | 'HR Interview'
  | string;

interface PipelineCandidate {
  id: string;
  name: string;
  role: string;
  score: number;
  stage: PipelineStage;
  requisitionId: string;
  requisitionTitle?: string;
  decision?: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT';
  recruiterName?: string;

  // The 30 submission fields filled by recruiter
  submissionDate?: string;
  jdName?: string;
  clientName?: string;
  candidateName?: string;
  emailId?: string;
  phoneNumber?: string;
  currentLocation?: string;
  currentDesignation?: string;
  totalWorkExperience?: string;
  relevantWorkExperience?: string;
  noticePeriod?: string;
  currentCtc?: string;
  expectedCtc?: string;
  cvLink?: string;
  atsScoreDisplay?: string;
  candidateStatus?: string;
  screeningStatus?: string;
  recruiterRemarks?: string;
  interviewRound1?: string;
  interviewRound2?: string;
  finalInterview?: string;
  offerStatus?: string;
  joiningDate?: string;
  joiningStatus?: string;
  rejectionReason?: string;
  lastFollowUpDate?: string;
  nextFollowUpDate?: string;
  response?: string;
  overallStatus?: string;

  // Recruiter Verification & Client Approval Gate
  isRecruiterApproved?: boolean;
  recruiterApprovalStatus?: 'APPROVED' | 'PENDING_APPROVAL';
  recruiterApprovedBy?: string;
  recruiterApprovedAt?: string;
  recruiterApprovalNotes?: string;
}

interface ScheduleForm {
  round: InterviewRound;
  startAt: string;
  interviewer: string;
  meetingPlace: string;
  notes: string;
}

export interface InterviewFeedbackRatings {
  technicalKnowledge: number;
  communication: number;
  problemSolving: number;
  roleSpecificSkills: number;
  experience: number;
}

export interface CandidateRoundOutcome {
  id: string;
  round: string;
  when: string;
  outcome: string;
  finalRecommendation?: string;
  averageRating?: number;
  ratings?: InterviewFeedbackRatings;
  comments: string;
  interviewer?: string;
}

function isRound1(roundName?: string) {
  if (!roundName) return false;
  const lower = roundName.toLowerCase();
  return lower.includes('round 1') || lower.includes('(round 1)') || lower.includes('phase 1') || lower.includes('recruiter screen');
}

function isRound2(roundName?: string) {
  if (!roundName) return false;
  const lower = roundName.toLowerCase();
  return lower.includes('round 2') || lower.includes('(round 2)') || lower.includes('phase 2') || lower.includes('managerial');
}

function isRound3(roundName?: string) {
  if (!roundName) return false;
  const lower = roundName.toLowerCase();
  return lower.includes('round 3') || lower.includes('(round 3)') || lower.includes('phase 3') || lower.includes('leadership') || lower.includes('final');
}

const defaultFeedbackRatings: InterviewFeedbackRatings = {
  technicalKnowledge: 4,
  communication: 4,
  problemSolving: 4,
  roleSpecificSkills: 4,
  experience: 4,
};

const STORAGE_KEY = 'tasknera_recruitment_pipeline_v1';
const INTERVIEW_STORAGE_KEY = 'tasknera_interviews_frontend_v1';

const stages: PipelineStage[] = [
  'Screened',
  'Shortlisted',
  'Round 1',
  'Round 2',
  'Round 3',
  'Selected',
  'Offered',
  'Joined',
];

// Explicit list of dummy IDs to purge permanently
const DUMMY_IDS = new Set([
  'meera-iyer',
  'arjun-deshpande',
  'karthik-subramanian',
  'priya-raman',
  'michael-chen',
  'ananya-bose',
  'rahul-menon',
  'sarah-mitchell',
  'elena-petrova',
  'daniel-okafor',
  'jennifer-lopez',
  'cand-1',
  'cand-2',
  'cand-3',
  'cand-4',
  'cand-5',
  'cand-6',
]);

const DUMMY_NAMES = new Set([
  'meera iyer',
  'arjun deshpande',
  'karthik subramanian',
  'priya raman',
  'michael chen',
  'ananya bose',
  'rahul menon',
  'sarah mitchell',
  'elena petrova',
  'daniel okafor',
  'jennifer lopez',
]);

const isDummyCandidate = (c: any): boolean => {
  const id = String(c?.id || '').trim().toLowerCase();
  const name = String(c?.name || '').trim().toLowerCase();
  return DUMMY_IDS.has(id) || DUMMY_NAMES.has(name);
};

function getDefaultStartAt(): string {
  const target = new Date();
  target.setDate(target.getDate() + 1);
  target.setHours(15, 0, 0, 0);
  const local = new Date(target.getTime() - target.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function getMatchPresentation(candidate: PipelineCandidate) {
  if (candidate.decision === 'DO NOT SUBMIT' || candidate.score < 60) {
    return { label: 'DO NOT SUBMIT', className: 'border-rose-200 bg-rose-50 text-rose-600', dot: true };
  }
  if (candidate.score < 70) {
    return { label: 'BORDERLINE', className: 'border-amber-200 bg-amber-50 text-amber-700', dot: false };
  }
  if (candidate.score < 85) {
    return { label: 'MATCH', className: 'border-sky-200 bg-sky-50 text-sky-600', dot: false };
  }
  return { label: 'STRONG MATCH', className: 'border-emerald-200 bg-emerald-50 text-emerald-700', dot: false };
}

export default function PipelinePage() {
  const { user } = useAuth();
  const canManageStages = useMemo(() => {
    const role = String(user?.role || '').toUpperCase().trim();
    const email = String(user?.email || '').toLowerCase().trim();
    return (
      role === 'SUPER_ADMIN' ||
      role === 'CLIENT_ADMIN' ||
      role === 'ADMIN' ||
      email === 'admin@gmail.com' ||
      email === 'operations@tasknera.com'
    );
  }, [user]);
  const [candidates, setCandidates] = useState<PipelineCandidate[]>([]);
  const [requisitions, setRequisitions] = useState<Array<{ id: string; label: string }>>([
    { id: 'all', label: 'All requisitions' },
  ]);
  const [requisitionFilter, setRequisitionFilter] = useState('all');
  const [isLoading, setIsLoading] = useState(true);

  // Schedule Interview Modal State
  const [isScheduleOpen, setIsScheduleOpen] = useState(false);
  const [schedulingCandidate, setSchedulingCandidate] = useState<PipelineCandidate | null>(null);
  const [schedulingTargetStage, setSchedulingTargetStage] = useState<PipelineStage>('Round 1');
  const [scheduleError, setScheduleError] = useState('');
  const [scheduleForm, setScheduleForm] = useState<ScheduleForm>({
    round: 'Round 1',
    startAt: getDefaultStartAt(),
    interviewer: '',
    meetingPlace: '',
    notes: '',
  });

  // Interviewer Feedback & Multi-Round History State (Round 1, Round 2 & Round 3 tracking)
  const [feedbackCandidate, setFeedbackCandidate] = useState<PipelineCandidate | null>(null);
  const [feedbackRound, setFeedbackRound] = useState<string>('Round 1');
  const [feedbackRatings, setFeedbackRatings] = useState<InterviewFeedbackRatings>(defaultFeedbackRatings);
  const [feedbackRecommendation, setFeedbackRecommendation] = useState<'Strong Hire' | 'Hire' | 'Hold' | 'Do Not Hire'>('Hire');
  const [feedbackComments, setFeedbackComments] = useState('');
  const [feedbackOutcomesMap, setFeedbackOutcomesMap] = useState<Record<string, { averageRating: number; recommendation: string; round: string }>>({});
  const [candidateRoundHistory, setCandidateRoundHistory] = useState<Record<string, CandidateRoundOutcome[]>>({});
  const [candidateInterviewsMap, setCandidateInterviewsMap] = useState<Record<string, any[]>>({});
  const [selectedHistoryCandidate, setSelectedHistoryCandidate] = useState<PipelineCandidate | null>(null);

  // Submission Dossier Modal State (Assigned Recruiter fills 30 fields)
  const [dossierCandidate, setDossierCandidate] = useState<PipelineCandidate | null>(null);
  const [dossierTargetStage, setDossierTargetStage] = useState<PipelineStage | null>(null);
  const [isDossierOpen, setIsDossierOpen] = useState(false);
  const [pipelineRefreshKey, setPipelineRefreshKey] = useState(0);

  // Live real-time listener: auto-refresh pipeline when candidate status/interviews are updated in the client portal
  useEffect(() => {
    const handleSync = () => {
      setPipelineRefreshKey(prev => prev + 1);
    };
    window.addEventListener('storage', handleSync);
    window.addEventListener('tasknera_portal_sync', handleSync);
    window.addEventListener('tasknera_pipeline_sync', handleSync);
    return () => {
      window.removeEventListener('storage', handleSync);
      window.removeEventListener('tasknera_portal_sync', handleSync);
      window.removeEventListener('tasknera_pipeline_sync', handleSync);
    };
  }, []);

  // Load real requisitions and parsed candidates
  useEffect(() => {
    let isMounted = true;

    async function loadData() {
      setIsLoading(true);
      const backendUrl = getResolvedBackendUrl();
      const token = typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };

      const currentOrgId = user?.organizationId || 'org-tasknera';
      const isSuperAdmin =
        user?.role === 'SUPER_ADMIN' ||
        user?.email?.toLowerCase().trim() === 'operations@tasknera.com' ||
        user?.email?.toLowerCase().trim() === 'admin@gmail.com';

      // 0. Fast PostgreSQL hydration of pipeline candidates, dossiers, interviews & feedback
      if (token) {
        try {
          const pipeRes = await fetchApi<{
            success?: boolean;
            requisitions?: Array<{ id: string; label: string }>;
            candidates?: PipelineCandidate[];
            interviews?: any[];
            outcomes?: any[];
          }>('/pipeline/candidates', {}, token);

          if (pipeRes?.success && Array.isArray(pipeRes.candidates)) {
            const normalizeStageName = (s?: string | null): PipelineStage => {
              if (!s || s === 'Screening' || s === 'Sourced') return 'Screened';
              if (s === 'Round 1 Phase' || s === 'Recruiter Name' || s === 'Recruiter Screen') return 'Round 1';
              if (s === 'Round 2 Phase') return 'Round 2';
              if (s === 'Round 3 Phase') return 'Round 3';
              return (stages.includes(s as PipelineStage) ? s : 'Screened') as PipelineStage;
            };
            const cleanedPipeCandidates = pipeRes.candidates
              .filter((c) => !isDummyCandidate(c))
              .map((c) => ({
                ...c,
                stage: normalizeStageName(c.stage),
              }));
            const cleanedPipeIds = new Set(cleanedPipeCandidates.map((c) => String(c.id).toLowerCase()));

            // Purge any stale/dummy records from browser localStorage
            if (typeof window !== 'undefined') {
              try {
                const rawPipe = localStorage.getItem(STORAGE_KEY);
                if (rawPipe) {
                  const parsed = JSON.parse(rawPipe);
                  if (Array.isArray(parsed)) {
                    const filteredLocal = parsed.filter((item) => !isDummyCandidate(item) && (!item?.id || cleanedPipeIds.has(String(item.id).toLowerCase())));
                    localStorage.setItem(STORAGE_KEY, JSON.stringify(filteredLocal));
                  }
                }
              } catch { }
            }

            const dbReqOptions: Array<{ id: string; label: string }> = [
              { id: 'all', label: 'All requisitions' },
              ...(Array.isArray(pipeRes.requisitions) ? pipeRes.requisitions : []),
            ];

            const outMap: Record<string, { averageRating: number; recommendation: string; round: string }> = {};
            const historyMap: Record<string, CandidateRoundOutcome[]> = {};
            const interviewsMap: Record<string, any[]> = {};

            for (const o of (pipeRes.outcomes || [])) {
              if (!o || isDummyCandidate({ id: o.candidateId, name: o.candidateName })) continue;
              const entry: CandidateRoundOutcome = {
                id: String(o.id || `outcome-${Math.random()}`),
                round: String(o.round || 'Interview Round'),
                when: String(o.when || new Date().toISOString()),
                outcome: String(o.outcome || 'Yes'),
                finalRecommendation: o.finalRecommendation,
                averageRating: typeof o.averageRating === 'number' ? o.averageRating : 4.0,
                ratings: o.ratings,
                comments: String(o.comments || ''),
                interviewer: o.interviewer,
              };
              const keys = [
                o.candidateId ? String(o.candidateId).toLowerCase() : null,
                o.candidateName ? String(o.candidateName).toLowerCase() : null,
              ].filter(Boolean) as string[];
              for (const k of keys) {
                if (!historyMap[k]) historyMap[k] = [];
                if (!historyMap[k].some(it => it.id === entry.id)) historyMap[k].push(entry);
                outMap[k] = {
                  averageRating: entry.averageRating || 4.0,
                  recommendation: entry.finalRecommendation || entry.outcome || 'Hire',
                  round: entry.round,
                };
              }
            }

            for (const inv of (pipeRes.interviews || [])) {
              if (!inv) continue;
              const keys = [
                inv.candidateId ? String(inv.candidateId).toLowerCase() : null,
                inv.candidateName ? String(inv.candidateName).toLowerCase() : null,
              ].filter(Boolean) as string[];
              for (const k of keys) {
                if (!interviewsMap[k]) interviewsMap[k] = [];
                if (!interviewsMap[k].some((it: any) => it.id === inv.id)) interviewsMap[k].push(inv);
              }
            }

            if (isMounted) {
              setRequisitions(dbReqOptions);
              setCandidates(cleanedPipeCandidates);
              setFeedbackOutcomesMap(outMap);
              setCandidateRoundHistory(historyMap);
              setCandidateInterviewsMap(interviewsMap);
              setIsLoading(false);
            }
            return;
          }
        } catch (err) {
          console.warn('[Pipeline] /pipeline/candidates DB fetch notice, falling back:', err);
        }
      }

      // 1. Fetch Real Requisitions (Jobs)
      const jobMap = new Map<string, string>();
      try {
        const res = await fetch(`${backendUrl}/jobs`, { headers }).catch(() => null);
        if (res && res.ok) {
          const data = await res.json().catch(() => ({}));
          const list = Array.isArray(data.jobs) ? data.jobs : Array.isArray(data.data) ? data.data : [];
          for (const j of list) {
            const id = String(j.id);
            const title = String(j.position || j.title || j.client || 'Untitled Requisition');
            jobMap.set(id, title);
          }
        }
      } catch (err) {
        console.warn('[Pipeline] Could not fetch jobs from API:', err);
      }

      // Merge local storage jobs
      if (typeof window !== 'undefined') {
        try {
          const localJobs = JSON.parse(localStorage.getItem('tasknera_created_jobs') || '[]');
          if (Array.isArray(localJobs)) {
            for (const j of localJobs) {
              if (j && j.id && !jobMap.has(j.id)) {
                jobMap.set(j.id, j.position || j.title || 'Untitled Requisition');
              }
            }
          }
        } catch { }

        try {
          const atsJobs = atsStore.getJobs();
          for (const j of atsJobs) {
            if (j && j.id && !jobMap.has(j.id)) {
              jobMap.set(j.id, j.title || j.client || 'Untitled Requisition');
            }
          }
        } catch { }
      }

      const reqOptions: Array<{ id: string; label: string }> = [
        { id: 'all', label: 'All requisitions' },
      ];
      for (const [id, label] of jobMap.entries()) {
        reqOptions.push({ id, label });
      }

      // 2. Fetch Parsed Candidates
      let rawCandidates: any[] = [];
      try {
        let res = await fetch(`${backendUrl}/jobs/all/candidates`, { headers }).catch(() => null);
        if (!res || !res.ok) {
          res = await fetch(`${backendUrl}/candidates`, { headers }).catch(() => null);
        }
        if (res && res.ok) {
          const data = await res.json().catch(() => ({}));
          rawCandidates = Array.isArray(data.candidates) ? data.candidates : Array.isArray(data.data) ? data.data : [];
        }
      } catch (err) {
        console.warn('[Pipeline] Could not fetch candidates from API:', err);
      }

      // Merge candidates saved in browser localStorage across jobs and pool
      const genericPipeNames = new Set(['candidate', 'candidate profile', 'applicant', 'unknown', 'resume', 'cv', 'cv.pdf']);
      const normPipeFile = (f?: string | null) => {
        const v = String(f || '').trim().toLowerCase().replace(/â€“|â€”/g, '-').replace(/[^a-z0-9.]+/g, ' ').trim();
        return v && v !== 'cv.pdf' ? v : '';
      };
      const normPipePhone = (p?: string | null) => {
        const d = String(p || '').replace(/\D+/g, '');
        return d.length >= 7 ? d.slice(-10) : '';
      };
      const isDuplicateRawCand = (cand: any) => {
        const cId = cand?.id ? String(cand.id).trim() : '';
        const cHash = cand?.fileHash ? String(cand.fileHash).trim().toLowerCase() : '';
        const cEmail = cand?.email && String(cand.email).includes('@') ? String(cand.email).trim().toLowerCase() : '';
        const cPhone = normPipePhone(cand?.phone);
        const cIsLocalOnly = cId.startsWith('local-') || cId.startsWith('cand-');
        const cFile = cIsLocalOnly ? normPipeFile(cand?.fileName || cand?.resume_file_url) : '';
        return rawCandidates.some((r: any) =>
          (cId && r.id && String(r.id).trim() === cId) ||
          (cHash && r.fileHash && String(r.fileHash).trim().toLowerCase() === cHash) ||
          (cEmail && r.email && String(r.email).trim().toLowerCase() === cEmail) ||
          (cPhone && normPipePhone(r.phone) === cPhone) ||
          (cFile && normPipeFile(r.fileName || r.resume_file_url) === cFile)
        );
      };

      if (typeof window !== 'undefined') {
        try {
          const localPool = JSON.parse(localStorage.getItem('tasknera_candidates_pool') || '[]');
          if (Array.isArray(localPool)) {
            for (const lc of localPool) {
              const lcOrgId = lc.organizationId || 'org-tasknera';
              if (!isSuperAdmin && lcOrgId !== currentOrgId) continue;
              if (!isDuplicateRawCand(lc)) {
                rawCandidates.unshift(lc);
              }
            }
          }

          // Scan all job-specific storage keys
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith('tasknera_candidates_') && key !== 'tasknera_candidates_pool' && !key.startsWith('tasknera_candidates_count_')) {
              try {
                const jobCands = JSON.parse(localStorage.getItem(key) || '[]');
                if (Array.isArray(jobCands)) {
                  for (const jc of jobCands) {
                    const jcOrgId = jc.organizationId || 'org-tasknera';
                    if (!isSuperAdmin && jcOrgId !== currentOrgId) continue;
                    if (!isDuplicateRawCand(jc)) {
                      rawCandidates.push(jc);
                    }
                  }
                }
              } catch { }
            }
          }

          // Ingest from atsStore
          const storeCands = atsStore.getCandidates();
          for (const sc of storeCands) {
            if (!isDuplicateRawCand(sc)) {
              rawCandidates.push(sc);
            }
          }

          // Ingest any candidates saved in STORAGE_KEY (e.g. from portal sync)
          const savedPipeRaw = localStorage.getItem(STORAGE_KEY);
          if (savedPipeRaw) {
            try {
              const savedList = JSON.parse(savedPipeRaw);
              if (Array.isArray(savedList)) {
                for (const sc of savedList) {
                  if (sc && (sc.id || sc.name) && !isDuplicateRawCand(sc)) {
                    rawCandidates.push(sc);
                  }
                }
              }
            } catch { }
          }
        } catch { }
      }

      // 3. Load Saved Stage Overrides from LocalStorage
      const stageOverrides: Record<string, PipelineStage> = {};
      let savedPipelineCandidatesList: any[] = [];
      if (typeof window !== 'undefined') {
        try {
          const saved = localStorage.getItem(STORAGE_KEY);
          if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed)) {
              savedPipelineCandidatesList = parsed;
              for (const c of parsed) {
                if (c && (c.id || c.name) && !DUMMY_IDS.has(c.id)) {
                  // Legacy migrations: 'Sourced' / 'Screening' -> 'Screened', 'Recruiter Screen' -> 'Recruiter Name'
                  const mappedStage =
                    c.stage === 'Sourced' || c.stage === 'Screening'
                      ? 'Screened'
                      : c.stage === 'Recruiter Screen' || c.stage === 'Recruiter Name' || c.stage === 'Round 1 Phase'
                        ? 'Round 1'
                        : c.stage === 'Round 2 Phase'
                          ? 'Round 2'
                          : c.stage === 'Round 3 Phase'
                            ? 'Round 3'
                            : c.stage;
                  if (stages.includes(mappedStage)) {
                    if (c.id) stageOverrides[c.id] = mappedStage;
                    if (c.name) stageOverrides[c.name.toLowerCase().trim()] = mappedStage;
                  }
                }
              }
            } else if (parsed && typeof parsed === 'object') {
              for (const [cId, cStage] of Object.entries(parsed)) {
                if (!DUMMY_IDS.has(cId)) {
                  const mappedStage =
                    cStage === 'Sourced' || cStage === 'Screening'
                      ? 'Screened'
                      : cStage === 'Recruiter Screen' || cStage === 'Recruiter Name' || cStage === 'Round 1 Phase'
                        ? 'Round 1'
                        : cStage === 'Round 2 Phase'
                          ? 'Round 2'
                          : cStage === 'Round 3 Phase'
                            ? 'Round 3'
                            : (cStage as PipelineStage);
                  if (stages.includes(mappedStage)) {
                    stageOverrides[cId] = mappedStage;
                  }
                }
              }
            }
          }
        } catch { }
      }

      // 4. Map Parsed Candidates & Assign Initial Stages
      // Rule: Sourced section removed - all parsed candidates start directly in "Screening"
      const mappedCandidates: PipelineCandidate[] = [];
      const seenIds = new Set<string>();

      for (const c of rawCandidates) {
        const id = String(c.id || '');
        if (!id || seenIds.has(id) || isDummyCandidate(c)) continue;
        seenIds.add(id);

        const name = String(c.name || c.fileName || 'Candidate Profile').trim();
        const role = String(c.current_title || c.currentTitle || c.role || c.jobTitle || '').trim();

        // Calculate score
        let score = 0;
        if (typeof c.atsScore === 'number') {
          score = Math.round(c.atsScore * 10) / 10;
        } else if (typeof c.matchScore === 'number') {
          score = Math.round(c.matchScore * 10) / 10;
        } else if (typeof c.match === 'number') {
          score = Math.round(c.match * 10) / 10;
        } else if (typeof c.score === 'number') {
          score = Math.round(c.score * 10) / 10;
        }

        // Only reflect explicit human decisions; never auto-submit based on score alone
        const rawDecision = String(c.decision || '').toUpperCase().trim();
        let decision: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT' = 'REVIEW';
        if (rawDecision === 'SUBMIT' || rawDecision === 'ACCEPT' || rawDecision === 'TL_APPROVED') {
          decision = 'SUBMIT';
        } else if (rawDecision === 'REJECT' || rawDecision === 'DO NOT SUBMIT' || rawDecision === 'REJECTED') {
          decision = 'DO NOT SUBMIT';
        }

        // Requisition assignment
        const requisitionId = String(c.job_id || c.jobId || 'all');
        const requisitionTitle = jobMap.get(requisitionId) || c.jobTitle || undefined;

        // Stage placement rule:
        // - Honored if explicitly updated by client in portal or moved by admin
        // - All newly submitted candidates from Jobs & Requisitions start in "Screened"
        const savedStage = stageOverrides[id] || (name ? stageOverrides[name.toLowerCase().trim()] : undefined);
        const normalizedCandidateStage =
          (c.stage as string) === 'Screening' || (c.stage as string) === 'Sourced'
            ? 'Screened'
            : (c.stage as string) === 'Round 1 Phase' || (c.stage as string) === 'Recruiter Name' || (c.stage as string) === 'Recruiter Screen'
              ? 'Round 1'
              : (c.stage as string) === 'Round 2 Phase'
                ? 'Round 2'
                : (c.stage as string) === 'Round 3 Phase'
                  ? 'Round 3'
                  : c.stage;
        let stage: PipelineStage = 'Screened';
        if (savedStage && savedStage !== 'Screened') {
          stage = savedStage;
        } else if (normalizedCandidateStage && stages.includes(normalizedCandidateStage) && normalizedCandidateStage !== 'Screened') {
          stage = normalizedCandidateStage;
        } else if (savedStage) {
          stage = savedStage;
        } else {
          stage = 'Screened';
        }

        // Also merge any updated 30-field submission attributes saved from client portal or recruiter review
        const savedCandidateRecord = savedPipelineCandidatesList.find(
          (sp: any) => sp.id === id || (sp.name && name && sp.name.toLowerCase().trim() === name.toLowerCase().trim())
        );
        const eff = { ...c, ...(savedCandidateRecord || {}) };

        // Resolve Recruiter Name who added / parsed this candidate
        const isUuid = (val?: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val || '');
        let recruiterName =
          eff.recruiterName ||
          eff.user?.name ||
          eff.uploadedByName ||
          eff.assignedRecruiter ||
          eff.recruiter ||
          eff.screenedBy;
        if (!recruiterName && eff.user?.email) {
          recruiterName = eff.user.email;
        }
        if (!recruiterName || isUuid(recruiterName)) {
          if (eff.uploadedBy && !isUuid(eff.uploadedBy)) {
            recruiterName = eff.uploadedBy;
          } else if (eff.createdBy && !isUuid(eff.createdBy)) {
            recruiterName = eff.createdBy;
          } else {
            recruiterName = user?.name || user?.email || 'Recruiter';
          }
        }

        mappedCandidates.push({
          id,
          name,
          role,
          score,
          stage,
          requisitionId,
          requisitionTitle,
          decision,
          recruiterName,
          submissionDate: eff.submissionDate,
          jdName: eff.jdName,
          clientName: eff.clientName,
          candidateName: eff.candidateName,
          emailId: eff.emailId || eff.email,
          phoneNumber: eff.phoneNumber || eff.phone,
          currentLocation: eff.currentLocation || eff.location,
          currentDesignation: eff.currentDesignation || eff.role || eff.currentTitle,
          totalWorkExperience: eff.totalWorkExperience || eff.exp || eff.totalExperience,
          relevantWorkExperience: eff.relevantWorkExperience,
          noticePeriod: eff.noticePeriod,
          currentCtc: eff.currentCtc,
          expectedCtc: eff.expectedCtc,
          cvLink: eff.cvLink,
          atsScoreDisplay: eff.atsScoreDisplay,
          candidateStatus: eff.candidateStatus,
          screeningStatus: eff.screeningStatus,
          recruiterRemarks: eff.recruiterRemarks,
          interviewRound1: eff.interviewRound1,
          interviewRound2: eff.interviewRound2,
          finalInterview: eff.finalInterview,
          offerStatus: eff.offerStatus,
          joiningDate: eff.joiningDate,
          joiningStatus: eff.joiningStatus,
          rejectionReason: eff.rejectionReason,
          lastFollowUpDate: eff.lastFollowUpDate,
          nextFollowUpDate: eff.nextFollowUpDate,
          response: eff.response,
          overallStatus: eff.overallStatus,
          isRecruiterApproved: eff.isRecruiterApproved === true,
          recruiterApprovalStatus: eff.recruiterApprovalStatus || (eff.isRecruiterApproved ? 'APPROVED' : 'PENDING_APPROVAL'),
          recruiterApprovedBy: eff.recruiterApprovedBy,
          recruiterApprovedAt: eff.recruiterApprovedAt,
          recruiterApprovalNotes: eff.recruiterApprovalNotes,
        });
      }

      // 5. Ingest existing interview outcomes & history across rounds
      const outMap: Record<string, { averageRating: number; recommendation: string; round: string }> = {};
      const historyMap: Record<string, CandidateRoundOutcome[]> = {};
      const interviewsMap: Record<string, any[]> = {};

      if (typeof window !== 'undefined') {
        try {
          const rawStore = localStorage.getItem(INTERVIEW_STORAGE_KEY);
          if (rawStore) {
            const parsedStore = JSON.parse(rawStore);
            if (parsedStore && Array.isArray(parsedStore.outcomes)) {
              for (const o of parsedStore.outcomes) {
                if (o) {
                  const entry: CandidateRoundOutcome = {
                    id: String(o.id || `outcome-${Math.random()}`),
                    round: String(o.round || 'Interview Round'),
                    when: String(o.when || new Date().toISOString()),
                    outcome: String(o.outcome || 'Yes'),
                    finalRecommendation: o.finalRecommendation,
                    averageRating: typeof o.averageRating === 'number' ? o.averageRating : 4.0,
                    ratings: o.ratings,
                    comments: String(o.comments || ''),
                    interviewer: o.interviewer,
                  };

                  const keys = [
                    o.candidateId ? String(o.candidateId).toLowerCase() : null,
                    o.candidateName ? String(o.candidateName).toLowerCase() : null,
                  ].filter(Boolean) as string[];

                  for (const k of keys) {
                    if (!historyMap[k]) historyMap[k] = [];
                    if (!historyMap[k].some(it => it.id === entry.id)) {
                      historyMap[k].push(entry);
                    }
                    outMap[k] = {
                      averageRating: entry.averageRating || 4.0,
                      recommendation: entry.finalRecommendation || entry.outcome || 'Hire',
                      round: entry.round,
                    };
                  }
                }
              }
            }

            if (parsedStore && Array.isArray(parsedStore.interviews)) {
              for (const inv of parsedStore.interviews) {
                if (inv) {
                  const keys = [
                    inv.candidateId ? String(inv.candidateId).toLowerCase() : null,
                    inv.candidateName ? String(inv.candidateName).toLowerCase() : null,
                  ].filter(Boolean) as string[];

                  for (const k of keys) {
                    if (!interviewsMap[k]) interviewsMap[k] = [];
                    if (!interviewsMap[k].some((it: any) => it.id === inv.id)) {
                      interviewsMap[k].push(inv);
                    }
                  }
                }
              }
            }
          }
        } catch { }
      }

      if (isMounted) {
        setRequisitions(reqOptions);
        setCandidates(mappedCandidates);
        setFeedbackOutcomesMap(outMap);
        setCandidateRoundHistory(historyMap);
        setCandidateInterviewsMap(interviewsMap);
        setIsLoading(false);
      }
    }

    loadData();

    return () => {
      isMounted = false;
    };
  }, [user, pipelineRefreshKey]);

  // Filter candidates by requisition
  const filteredCandidates = useMemo(
    () =>
      candidates.filter(
        candidate => requisitionFilter === 'all' || candidate.requisitionId === requisitionFilter
      ),
    [candidates, requisitionFilter]
  );

  // Helper to synchronize candidate stage transitions with the client portal
  const syncCandidateToClientPortal = (
    candidate: PipelineCandidate,
    newStage: PipelineStage,
    recruiterName?: string,
    extraInterviewInfo?: { round?: string; startAt?: string; interviewer?: string; meetingPlace?: string }
  ) => {
    if (typeof window === 'undefined') return;

    try {
      // 1. Resolve client name and requisition details
      let clientName = '';
      let requisitionTitle = candidate.requisitionTitle || '';
      let jobId = candidate.requisitionId || '';

      // Check atsStore jobs
      try {
        const atsJobs = atsStore.getJobs();
        const match = atsJobs.find(j =>
          (jobId && jobId !== 'all' && j.id === jobId) ||
          (requisitionTitle && j.title?.toLowerCase().trim() === requisitionTitle.toLowerCase().trim())
        );
        if (match && match.client?.trim()) {
          clientName = match.client.trim();
          if (!requisitionTitle) requisitionTitle = match.title;
          if (!jobId || jobId === 'all') jobId = match.id;
        }
      } catch { }

      // Check tasknera_created_jobs
      if (!clientName) {
        try {
          const rawCreated = localStorage.getItem('tasknera_created_jobs');
          if (rawCreated) {
            const parsed = JSON.parse(rawCreated);
            if (Array.isArray(parsed)) {
              const match = parsed.find((j: any) =>
                (jobId && jobId !== 'all' && j.id === jobId) ||
                (requisitionTitle && (
                  j.title?.toLowerCase().trim() === requisitionTitle.toLowerCase().trim() ||
                  j.position?.toLowerCase().trim() === requisitionTitle.toLowerCase().trim()
                ))
              );
              if (match && (match.client || match.company)) {
                clientName = (match.client || match.company).trim();
                if (!requisitionTitle) requisitionTitle = match.title || match.position;
                if (!jobId || jobId === 'all') jobId = match.id;
              }
            }
          }
        } catch { }
      }

      // Check tasknera_client_portal_shares_v1
      if (!clientName) {
        try {
          const sharesRaw = localStorage.getItem('tasknera_client_portal_shares_v1');
          if (sharesRaw) {
            const shares = JSON.parse(sharesRaw);
            if (Array.isArray(shares)) {
              for (const s of shares) {
                if (!s.clientName) continue;
                const rawClientJds = localStorage.getItem(`tasknera_client_jds_${s.clientName.replace(/\s+/g, '_')}`);
                if (rawClientJds) {
                  const jds = JSON.parse(rawClientJds);
                  if (Array.isArray(jds)) {
                    const match = jds.find((j: any) =>
                      (jobId && jobId !== 'all' && j.id === jobId) ||
                      (requisitionTitle && j.title?.toLowerCase().trim() === requisitionTitle.toLowerCase().trim())
                    );
                    if (match) {
                      clientName = s.clientName.trim();
                      if (!requisitionTitle) requisitionTitle = match.title;
                      if (!jobId || jobId === 'all') jobId = match.id;
                      break;
                    }
                  }
                }
              }
            }
          }
        } catch { }
      }

      // Check atsStore.getCandidate
      if (!clientName) {
        try {
          const sc = atsStore.getCandidate(candidate.id);
          if (sc && sc.client?.trim()) {
            clientName = sc.client.trim();
            if (!requisitionTitle) requisitionTitle = sc.jobTitle;
            if (!jobId || jobId === 'all') jobId = sc.jobId;
          }
        } catch { }
      }

      // Check candidate pool or job-specific candidates
      if (!clientName && jobId && jobId !== 'all') {
        try {
          const rawCands = localStorage.getItem(`tasknera_candidates_${jobId}`);
          if (rawCands) {
            const cands = JSON.parse(rawCands);
            const found = Array.isArray(cands) ? cands.find((c: any) => c.id === candidate.id) : null;
            if (found && (found.client || found.company)) {
              clientName = (found.client || found.company).trim();
            }
          }
        } catch { }
      }

      // If still no client resolved, check active shares for single client fallback
      if (!clientName) {
        try {
          const sharesRaw = localStorage.getItem('tasknera_client_portal_shares_v1');
          if (sharesRaw) {
            const shares = JSON.parse(sharesRaw);
            if (Array.isArray(shares) && shares.length > 0) {
              const matchedShare = shares.find(s =>
                requisitionTitle && s.clientName && requisitionTitle.toLowerCase().includes(s.clientName.toLowerCase())
              );
              if (matchedShare?.clientName) {
                clientName = matchedShare.clientName.trim();
              } else if (shares.length === 1 && shares[0].clientName) {
                clientName = shares[0].clientName.trim();
              }
            }
          }
        } catch { }
      }

      if (!clientName) {
        return;
      }

      const clientKey = clientName.replace(/\s+/g, '_');
      const portalCandsStorageKey = `tasknera_portal_cands_${clientKey}`;
      const portalActsStorageKey = `tasknera_portal_activities_${clientKey}`;

      // 2. Fetch full candidate details for richest presentation
      let fullCand: any = null;
      if (jobId && jobId !== 'all') {
        try {
          const raw = localStorage.getItem(`tasknera_candidates_${jobId}`);
          if (raw) {
            const list = JSON.parse(raw);
            fullCand = Array.isArray(list) ? list.find((c: any) => c.id === candidate.id || c.name === candidate.name) : null;
          }
        } catch { }
      }
      if (!fullCand) {
        try {
          fullCand = atsStore.getCandidate(candidate.id);
        } catch { }
      }
      if (!fullCand) {
        try {
          const rawPool = localStorage.getItem('tasknera_candidates_pool');
          if (rawPool) {
            const list = JSON.parse(rawPool);
            fullCand = Array.isArray(list) ? list.find((c: any) => c.id === candidate.id || c.name === candidate.name) : null;
          }
        } catch { }
      }

      // 3. Determine client portal status based on newStage
      const isShortlisted = [
        'Shortlisted',
        'Round 1',
        'Round 2',
        'Round 3',
        'Selected',
        'Offered',
        'Joined',
      ].includes(newStage);

      let portalStatus = 'Active Screening';
      if (newStage === 'Shortlisted') {
        portalStatus = 'Shared with Client';
      } else if (newStage === 'Round 1') {
        portalStatus = 'Interview Scheduled (Round 1)';
      } else if (newStage === 'Round 2') {
        portalStatus = 'Interview Scheduled (Round 2)';
      } else if (newStage === 'Round 3') {
        portalStatus = 'Interview Scheduled (Round 3)';
      } else if (newStage === 'Selected') {
        portalStatus = 'Selected';
      } else if (newStage === 'Offered') {
        portalStatus = 'Offered';
      } else if (newStage === 'Joined') {
        portalStatus = 'Joined';
      }

      // 4. Update tasknera_portal_cands_${clientKey}
      let portalCands: any[] = [];
      try {
        const rawStored = localStorage.getItem(portalCandsStorageKey);
        if (rawStored) {
          portalCands = JSON.parse(rawStored);
          if (!Array.isArray(portalCands)) portalCands = [];
        }
      } catch { }

      const existingIndex = portalCands.findIndex(
        c => c.id === candidate.id || c.name?.toLowerCase().trim() === candidate.name?.toLowerCase().trim()
      );

      let candidateEntry: any = null;

      if (isShortlisted) {
        const totalExp = candidate.totalWorkExperience || fullCand?.exp || fullCand?.totalExperience || fullCand?.total_experience || '';
        const relExp = candidate.relevantWorkExperience || fullCand?.relevantWorkExperience || 'Pending Recruiter Input';
        const curCtc = candidate.currentCtc || fullCand?.currentCtc || fullCand?.currentSalary || 'Pending Recruiter Input';
        const expCtc = candidate.expectedCtc || fullCand?.expectedCtc || fullCand?.expectedSalary || 'Pending Recruiter Input';
        const notice = candidate.noticePeriod || fullCand?.noticePeriod || fullCand?.notice || 'Pending Recruiter Input';
        const submissionDate = candidate.submissionDate || new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        const yesterday = candidate.lastFollowUpDate || new Date(Date.now() - 24 * 60 * 60 * 1000).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        const nextThreeDays = candidate.nextFollowUpDate || '';
        const recruiter = recruiterName || candidate.recruiterName || user?.name || user?.email || 'Agency Recruiter';
        const remarks = candidate.recruiterRemarks || fullCand?.screeningInfo?.notes || 'Pending Recruiter Remarks';
        const candidateResp = candidate.response || 'Pending Recruiter Follow-up';
        const cvFileName = candidate.cvLink || fullCand?.fileName || fullCand?.resumeFileName || `${candidate.name.replace(/\s+/g, '_')}_CV.pdf`;

        const isApproved = candidate.isRecruiterApproved === true;
        const approvalStatus = isApproved ? 'APPROVED' : 'PENDING_APPROVAL';

        candidateEntry = {
          id: candidate.id,
          name: candidate.name,
          email: fullCand?.email || candidate.emailId || '',
          phone: fullCand?.phone || candidate.phoneNumber || '',
          currentTitle: candidate.role || fullCand?.currentTitle || fullCand?.current_title || '',
          currentCompany: fullCand?.currentCompany || fullCand?.current_company || '',
          totalExperience: totalExp,
          location: fullCand?.location || candidate.currentLocation || '',
          summary: fullCand?.summary || fullCand?.profile_summary || `ATS Match Score: ${candidate.score}%.`,
          skills: (fullCand?.skills && Array.isArray(fullCand.skills) && fullCand.skills.length > 0)
            ? fullCand.skills
            : [],
          atsScore: candidate.score,
          matchLevel: candidate.score >= 85 ? 'EXCELLENT MATCH' : (candidate.score >= 70 ? 'STRONG MATCH' : 'MATCH'),
          mandatoryPassed: fullCand?.mandatoryFailed !== undefined ? !fullCand.mandatoryFailed : true,
          currentStatus: portalStatus,
          lastUpdatedDate: 'Just now',
          hasResume: true,
          resumeFileName: cvFileName,
          screeningNote: remarks,
          jobId: jobId || 'client-job',
          jobTitle: requisitionTitle || 'Requisition Role',
          decision: 'SUBMIT',
          screeningEvidence: fullCand?.evidenceSnippets || fullCand?.screeningEvidence || [],

          // Recruiter Verification & Client Approval Gate
          isRecruiterApproved: isApproved,
          recruiterApprovalStatus: approvalStatus,
          recruiterApprovedBy: candidate.recruiterApprovedBy || recruiter,
          recruiterApprovedAt: candidate.recruiterApprovedAt || submissionDate,

          // The 30 executive fields filled by assigned recruiter
          submissionDate,
          jdName: candidate.jdName || requisitionTitle || 'Requisition Role',
          clientName: candidate.clientName || clientName,
          recruiterName: recruiter,
          candidateName: candidate.candidateName || candidate.name,
          emailId: candidate.emailId || fullCand?.email || '',
          phoneNumber: candidate.phoneNumber || fullCand?.phone || '',
          currentLocation: candidate.currentLocation || fullCand?.location || 'Remote / Hybrid',
          currentDesignation: candidate.currentDesignation || candidate.role || fullCand?.currentTitle || 'Software Engineer',
          totalWorkExperience: totalExp,
          relevantWorkExperience: relExp,
          noticePeriod: notice,
          currentCtc: curCtc,
          expectedCtc: expCtc,
          cvLink: cvFileName,
          atsScoreDisplay: candidate.atsScoreDisplay || `${candidate.score}% Match`,
          candidateStatus: candidate.candidateStatus || portalStatus,
          screeningStatus: candidate.screeningStatus || 'Verified (100% Mandatory Criteria Met)',
          recruiterRemarks: remarks,
          interviewRound1: candidate.interviewRound1 || (extraInterviewInfo?.round === 'Round 1' && extraInterviewInfo?.startAt
            ? `Scheduled: ${new Date(extraInterviewInfo.startAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} with ${extraInterviewInfo.interviewer || recruiter}`
            : (newStage === 'Round 1' ? 'Round 1 Scheduled' : 'Ready for Client Scheduling')),
          interviewRound2: candidate.interviewRound2 || (extraInterviewInfo?.round === 'Round 2' && extraInterviewInfo?.startAt
            ? `Scheduled: ${new Date(extraInterviewInfo.startAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} with ${extraInterviewInfo.interviewer || recruiter}`
            : (newStage === 'Round 2' ? 'Round 2 Scheduled' : 'Pending Round 1')),
          finalInterview: candidate.finalInterview || (newStage === 'Selected' ? 'Completed & Recommended' : 'Pending'),
          offerStatus: candidate.offerStatus || (newStage === 'Offered' ? 'Offer Extended' : newStage === 'Selected' ? 'Selected / Offer Formulation' : 'Pending Client Shortlist Review'),
          joiningDate: candidate.joiningDate || (newStage === 'Joined' ? 'Joined' : 'Pending Offer Acceptance'),
          joiningStatus: candidate.joiningStatus || (newStage === 'Joined' ? 'Joined' : 'Pending Offer Acceptance'),
          rejectionReason: candidate.rejectionReason || 'None',
          lastFollowUpDate: yesterday,
          nextFollowUpDate: nextThreeDays,
          response: candidateResp,
          overallStatus: candidate.overallStatus || portalStatus,
        };

        if (existingIndex >= 0) {
          portalCands[existingIndex] = {
            ...portalCands[existingIndex],
            ...candidateEntry,
            currentStatus: portalStatus,
            lastUpdatedDate: 'Just now',
          };
        } else {
          portalCands.unshift(candidateEntry);
        }
      } else {
        // If candidate moved back to Screening, mark as Active Screening so client only sees shortlisted candidates
        if (existingIndex >= 0) {
          portalCands[existingIndex] = {
            ...portalCands[existingIndex],
            currentStatus: 'Active Screening',
            lastUpdatedDate: 'Just now',
          };
        }
      }

      localStorage.setItem(portalCandsStorageKey, JSON.stringify(portalCands));

      // Also synchronize to matching active client shares
      try {
        const sharesRaw = localStorage.getItem('tasknera_client_portal_shares_v1') || localStorage.getItem('tasknera_client_shares');
        if (sharesRaw) {
          const shares = JSON.parse(sharesRaw);
          if (Array.isArray(shares)) {
            for (const s of shares) {
              if (!s.clientName) continue;
              const sKey = `tasknera_portal_cands_${s.clientName.replace(/\s+/g, '_')}`;
              if (sKey !== portalCandsStorageKey) {
                const sClientLower = s.clientName.toLowerCase().trim();
                const cClientLower = clientName.toLowerCase().trim();
                const isMatch = sClientLower === cClientLower ||
                  sClientLower.includes(cClientLower) ||
                  cClientLower.includes(sClientLower) ||
                  (requisitionTitle && s.clientName && requisitionTitle.toLowerCase().includes(sClientLower));

                if (isMatch) {
                  const rawS = localStorage.getItem(sKey);
                  let sCands = rawS ? JSON.parse(rawS) : [];
                  if (!Array.isArray(sCands)) sCands = [];
                  const sIdx = sCands.findIndex((c: any) => c.id === candidate.id || c.name === candidate.name);
                  if (isShortlisted && candidateEntry) {
                    if (sIdx >= 0) {
                      sCands[sIdx] = { ...sCands[sIdx], ...candidateEntry, currentStatus: portalStatus };
                    } else {
                      sCands.unshift(candidateEntry);
                    }
                  } else if (sIdx >= 0) {
                    sCands[sIdx] = { ...sCands[sIdx], currentStatus: 'Active Screening' };
                  }
                  localStorage.setItem(sKey, JSON.stringify(sCands));
                }
              }
            }
          }
        }
      } catch { }

      // 5. Add Transparency Activity Feed Item for Client Portal
      let portalActivities: any[] = [];
      try {
        const rawActs = localStorage.getItem(portalActsStorageKey);
        if (rawActs) {
          portalActivities = JSON.parse(rawActs);
          if (!Array.isArray(portalActivities)) portalActivities = [];
        }
      } catch { }

      const actor = recruiterName || candidate.recruiterName || 'Agency Recruiter';
      let activityTitle = '';
      let activityDetail = '';
      let activityBadge = '';

      if (newStage === 'Shortlisted') {
        activityTitle = `Candidate Shortlisted: ${candidate.name}`;
        activityDetail = `${actor} shortlisted ${candidate.name} (${candidate.role}) for ${requisitionTitle || 'requisition'} with ATS Score ${candidate.score}%. Profile and deterministic scorecard submitted for client review.`;
        activityBadge = 'Shortlisted';
      } else if (newStage === 'Round 1') {
        activityTitle = `Round 1 Interview Initiated: ${candidate.name}`;
        activityDetail = extraInterviewInfo?.startAt
          ? `Round 1 interview scheduled for ${new Date(extraInterviewInfo.startAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} with ${extraInterviewInfo.interviewer || actor}.`
          : `Candidate ${candidate.name} moved to Round 1 for ${requisitionTitle || 'position'}.`;
        activityBadge = 'Round 1';
      } else if (newStage === 'Round 2') {
        activityTitle = `Round 2 Interview Initiated: ${candidate.name}`;
        activityDetail = extraInterviewInfo?.startAt
          ? `Round 2 interview scheduled for ${new Date(extraInterviewInfo.startAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} with ${extraInterviewInfo.interviewer || actor}.`
          : `Candidate ${candidate.name} moved to Round 2 for ${requisitionTitle || 'position'}.`;
        activityBadge = 'Round 2';
      } else if (newStage === 'Round 3') {
        activityTitle = `Round 3 Interview Initiated: ${candidate.name}`;
        activityDetail = extraInterviewInfo?.startAt
          ? `Round 3 interview scheduled for ${new Date(extraInterviewInfo.startAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} with ${extraInterviewInfo.interviewer || actor}.`
          : `Candidate ${candidate.name} moved to Round 3 for ${requisitionTitle || 'position'}.`;
        activityBadge = 'Round 3';
      } else if (newStage === 'Selected') {
        activityTitle = `Candidate Selected: ${candidate.name}`;
        activityDetail = `${candidate.name} marked as Selected for ${requisitionTitle || 'position'}. Final hiring steps initiated.`;
        activityBadge = 'Selected';
      } else if (newStage === 'Offered') {
        activityTitle = `Offer Extended: ${candidate.name}`;
        activityDetail = `Offer package extended to ${candidate.name} for ${requisitionTitle || 'position'}.`;
        activityBadge = 'Offered';
      } else if (newStage === 'Joined') {
        activityTitle = `Candidate Joined: ${candidate.name}`;
        activityDetail = `${candidate.name} confirmed as Joined the team. Requisition successfully fulfilled.`;
        activityBadge = 'Joined';
      }

      if (activityTitle) {
        const newAct = {
          id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title: activityTitle,
          detail: activityDetail,
          actor: actor,
          actorRole: 'AGENCY',
          timestamp: 'Just now',
          badge: activityBadge,
        };
        portalActivities = [newAct, ...portalActivities].slice(0, 40);
        localStorage.setItem(portalActsStorageKey, JSON.stringify(portalActivities));
      }

      // 6. Update atsStore
      try {
        if (newStage === 'Shortlisted') {
          atsStore.shortlistCandidate(candidate.id, actor);
        }
      } catch { }

      // 7. Update tasknera_candidates_${jobId}
      if (jobId && jobId !== 'all') {
        try {
          const raw = localStorage.getItem(`tasknera_candidates_${jobId}`);
          if (raw) {
            const list = JSON.parse(raw);
            if (Array.isArray(list)) {
              const updatedJobCands = list.map((c: any) => {
                if (c.id === candidate.id || c.name === candidate.name) {
                  return {
                    ...c,
                    stage: newStage,
                    decision: isShortlisted ? 'SUBMIT' : c.decision,
                    decisionTag: isShortlisted ? 'SHORTLIST' : c.decisionTag,
                    isRecruiterApproved: candidate.isRecruiterApproved === true,
                    recruiterApprovalStatus: candidate.isRecruiterApproved === true ? 'APPROVED' : 'PENDING_APPROVAL',
                    recruiterApprovedBy: candidate.recruiterApprovedBy || recruiterName || 'Agency Recruiter',
                    recruiterApprovedAt: candidate.recruiterApprovedAt,
                  };
                }
                return c;
              });
              localStorage.setItem(`tasknera_candidates_${jobId}`, JSON.stringify(updatedJobCands));
            }
          }
        } catch { }
      }

      // 8. Dispatch real-time live sync events across tabs/windows
      try {
        window.dispatchEvent(
          new CustomEvent('tasknera_portal_sync', {
            detail: { candidateId: candidate.id, stage: newStage, client: clientName },
          })
        );
        localStorage.setItem('tasknera_portal_last_sync', String(Date.now()));
      } catch { }
    } catch (err) {
      console.warn('[Pipeline] Error syncing candidate to client portal:', err);
    }
  };

  // Core helper to commit a stage move to state and localStorage, and sync to client portal
  const applyStageMove = async (
    candidateId: string,
    newStage: PipelineStage,
    extraInterviewInfo?: { round?: string; startAt?: string; interviewer?: string; meetingPlace?: string }
  ) => {
    const existingCandidate = candidates.find(c => c.id === candidateId);
    let movedCandidate: PipelineCandidate | undefined;
    if (existingCandidate) {
      const newDecision: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT' =
        ['Shortlisted', 'Round 1', 'Round 2', 'Round 3', 'Selected', 'Offered', 'Joined'].includes(newStage)
          ? 'SUBMIT'
          : (existingCandidate.decision || 'REVIEW');
      movedCandidate = { ...existingCandidate, stage: newStage, decision: newDecision };
    }

    setCandidates(current => {
      const updated = current.map(candidate => {
        if (candidate.id !== candidateId) return candidate;
        const newDecision: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT' =
          ['Shortlisted', 'Round 1', 'Round 2', 'Round 3', 'Selected', 'Offered', 'Joined'].includes(newStage)
            ? 'SUBMIT'
            : (candidate.decision || 'REVIEW');
        const nextCand = { ...candidate, stage: newStage, decision: newDecision };
        movedCandidate = nextCand;
        return nextCand;
      });

      try {
        const cleanedForStorage = updated.filter(c => !DUMMY_IDS.has(c.id));
        localStorage.setItem(STORAGE_KEY, JSON.stringify(cleanedForStorage));
      } catch (e) {
        console.warn('[Pipeline] Could not save stage:', e);
      }

      return updated;
    });

    // Persist permanently to PostgreSQL
    const activeToken = typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null;
    if (activeToken) {
      try {
        await fetchApi('/pipeline/stage', {
          method: 'POST',
          body: JSON.stringify({
            candidateId,
            requisitionId: movedCandidate?.requisitionId,
            stage: newStage,
            interviewInfo: extraInterviewInfo,
          }),
        }, activeToken);
      } catch (err) {
        console.warn('[Pipeline] Failed to persist stage to DB:', err);
      }
    }

    // Synchronize to Client Portal and ATS Store
    if (movedCandidate) {
      await syncCandidateToClientPortal(
        movedCandidate,
        newStage,
        user?.name || user?.email || 'Recruiter',
        extraInterviewInfo
      );
    }
  };

  // Open 30-point submission dossier modal for assigned recruiter data entry
  const handleOpenDossierModal = (candidate: PipelineCandidate, targetStage?: PipelineStage) => {
    setDossierCandidate(candidate);
    setDossierTargetStage(targetStage || null);
    setIsDossierOpen(true);
  };

  // Save 30-point submission dossier filled by assigned recruiter (no automatic stage promotion)
  const handleSaveDossier = (data: SubmissionDossierData) => {
    if (!dossierCandidate) return;

    const nextStage: PipelineStage = dossierTargetStage || dossierCandidate.stage;
    const assignedRecruiter = data.recruiterName || user?.name || user?.email || 'Agency Recruiter';

    const updatedCandidate: PipelineCandidate = {
      ...dossierCandidate,
      ...data,
      stage: nextStage,
      recruiterName: assignedRecruiter,
      decision: 'SUBMIT',
    };

    setCandidates(prev =>
      prev.map(c => (c.id === dossierCandidate.id ? updatedCandidate : c))
    );

    // Persist to pipeline localStorage
    if (typeof window !== 'undefined') {
      try {
        const rawPipe = localStorage.getItem(STORAGE_KEY);
        let pipeList = rawPipe ? JSON.parse(rawPipe) : [];
        if (Array.isArray(pipeList)) {
          const idx = pipeList.findIndex((c: any) => c.id === dossierCandidate.id);
          if (idx >= 0) {
            pipeList[idx] = { ...pipeList[idx], ...updatedCandidate };
          } else {
            pipeList.push(updatedCandidate);
          }
          localStorage.setItem(STORAGE_KEY, JSON.stringify(pipeList));
        }
      } catch { }
    }

    // Sync recruiter-filled 30 fields to client preview portal
    syncCandidateToClientPortal(
      updatedCandidate,
      nextStage,
      assignedRecruiter
    );

    const activeToken = typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null;
    if (activeToken) {
      fetchApi('/pipeline/stage', {
        method: 'POST',
        body: JSON.stringify({
          candidateId: dossierCandidate.id,
          requisitionId: updatedCandidate.requisitionId,
          stage: nextStage,
          dossier: updatedCandidate,
        }),
      }, activeToken).catch(err => console.warn('[Pipeline] Failed to persist dossier to DB:', err));
    }

    setIsDossierOpen(false);
    setDossierCandidate(null);
    setDossierTargetStage(null);
  };

  // Manual Admin-only stage advancement across the pipeline (no automated transitions)
  const moveCandidate = (candidateId: string, direction: -1 | 1) => {
    if (!canManageStages) {
      alert('Only admins can move candidates across recruitment pipeline stages.');
      return;
    }

    const candidate = candidates.find(c => c.id === candidateId);
    if (!candidate) return;

    const currentIndex = stages.indexOf(candidate.stage);
    const nextStage = stages[currentIndex + direction];
    if (!nextStage) return;

    applyStageMove(candidateId, nextStage);
  };

  // Handle interview scheduling form submit
  const handleConfirmSchedule = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!schedulingCandidate) return;

    if (!scheduleForm.interviewer.trim()) {
      setScheduleError('Please provide interviewer name or email.');
      return;
    }

    if (!scheduleForm.startAt) {
      setScheduleError('Please select interview date & time.');
      return;
    }

    if (!scheduleForm.meetingPlace.trim()) {
      setScheduleError('Please provide interview meeting link or location.');
      return;
    }

    try {
      // 1. Create interview entry
      const interviewId = `interview-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const newInterview = {
        id: interviewId,
        candidateId: schedulingCandidate.id,
        candidateName: schedulingCandidate.name,
        role: schedulingCandidate.role,
        requisitionId: schedulingCandidate.requisitionId,
        round: scheduleForm.round as any,
        startAt: new Date(scheduleForm.startAt).toISOString(),
        interviewer: scheduleForm.interviewer.trim(),
        meetingPlace: scheduleForm.meetingPlace.trim(),
        notes: scheduleForm.notes.trim(),
        status: 'scheduled' as const,
      };

      const roundLabel = schedulingTargetStage === 'Round 3' ? 'Round 3' : schedulingTargetStage === 'Round 2' ? 'Round 2' : 'Round 1';
      const activityItem = {
        id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        title: `${roundLabel} Interview scheduled`,
        detail: `${schedulingCandidate.name} • ${scheduleForm.round} • ${new Date(scheduleForm.startAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`,
        at: new Date().toISOString(),
      };

      // 2. Persist to tasknera_interviews_frontend_v1
      const rawStore = localStorage.getItem(INTERVIEW_STORAGE_KEY);
      let store: any = { interviews: [], outcomes: [], activity: [] };
      if (rawStore) {
        try {
          store = JSON.parse(rawStore);
        } catch { }
      }

      store.interviews = [newInterview, ...(store.interviews || [])];
      store.activity = [activityItem, ...(store.activity || [])].slice(0, 25);
      localStorage.setItem(INTERVIEW_STORAGE_KEY, JSON.stringify(store));

      const cid = schedulingCandidate.id.toLowerCase();
      const cname = schedulingCandidate.name.toLowerCase();
      setCandidateInterviewsMap(prev => {
        const updated = { ...prev };
        for (const k of [cid, cname]) {
          const list = updated[k] ? [...updated[k]] : [];
          list.unshift(newInterview);
          updated[k] = list;
        }
        return updated;
      });

      const activeToken = typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null;
      if (activeToken) {
        fetchApi('/interviews', {
          method: 'POST',
          body: JSON.stringify({
            ...newInterview,
            activityTitle: activityItem.title,
            activityDetail: activityItem.detail,
          }),
        }, activeToken).catch(err => console.warn('[Pipeline] Failed to persist scheduled interview to DB:', err));
      }
    } catch (saveErr) {
      console.warn('[Pipeline] Could not save scheduled interview:', saveErr);
    }

    // 3. Move candidate to targeted stage (Round 1 Phase or Round 2 Phase)
    applyStageMove(schedulingCandidate.id, schedulingTargetStage, {
      round: scheduleForm.round,
      startAt: scheduleForm.startAt,
      interviewer: scheduleForm.interviewer,
      meetingPlace: scheduleForm.meetingPlace,
    });

    // 4. Close modal
    setIsScheduleOpen(false);
    setSchedulingCandidate(null);
  };

  // Handle Interviewer Feedback form submit
  const handleSavePipelineFeedback = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!feedbackCandidate) return;

    const sum =
      feedbackRatings.technicalKnowledge +
      feedbackRatings.communication +
      feedbackRatings.problemSolving +
      feedbackRatings.roleSpecificSkills +
      feedbackRatings.experience;
    const avgScore = Math.round((sum / 5) * 10) / 10;

    const outcome = {
      id: `outcome-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      candidateId: feedbackCandidate.id,
      candidateName: feedbackCandidate.name,
      role: feedbackCandidate.role,
      requisitionId: feedbackCandidate.requisitionId,
      round: feedbackRound,
      when: new Date().toISOString(),
      outcome:
        feedbackRecommendation === 'Strong Hire'
          ? 'Strong Yes'
          : feedbackRecommendation === 'Hire'
            ? 'Yes'
            : feedbackRecommendation === 'Hold'
              ? 'Maybe'
              : 'No',
      finalRecommendation: feedbackRecommendation,
      ratings: feedbackRatings,
      averageRating: avgScore,
      comments: feedbackComments.trim(),
    };

    try {
      const rawStore = localStorage.getItem(INTERVIEW_STORAGE_KEY);
      let store: any = { interviews: [], outcomes: [], activity: [] };
      if (rawStore) {
        try {
          store = JSON.parse(rawStore);
        } catch { }
      }

      store.outcomes = [outcome, ...(store.outcomes || [])];
      if (Array.isArray(store.interviews)) {
        store.interviews = store.interviews.map((item: any) =>
          item.candidateId === feedbackCandidate.id || item.candidateName === feedbackCandidate.name
            ? { ...item, status: 'completed' }
            : item
        );
      }

      const activityItem = {
        id: `act-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        title: `${feedbackRound} feedback recorded`,
        detail: `${feedbackCandidate.name} • ${feedbackRecommendation} (★ ${avgScore})`,
        at: new Date().toISOString(),
      };
      store.activity = [activityItem, ...(store.activity || [])].slice(0, 25);
      localStorage.setItem(INTERVIEW_STORAGE_KEY, JSON.stringify(store));

      const cid = feedbackCandidate.id.toLowerCase();
      const cname = feedbackCandidate.name.toLowerCase();
      setFeedbackOutcomesMap(prev => ({
        ...prev,
        [cid]: { averageRating: avgScore, recommendation: feedbackRecommendation, round: feedbackRound },
        [cname]: { averageRating: avgScore, recommendation: feedbackRecommendation, round: feedbackRound },
      }));

      setCandidateRoundHistory(prev => {
        const updated = { ...prev };
        for (const k of [cid, cname]) {
          const list = updated[k] ? [...updated[k]] : [];
          const existingIdx = list.findIndex(it => it.round === feedbackRound);
          if (existingIdx >= 0) {
            list[existingIdx] = outcome;
          } else {
            list.push(outcome);
          }
          updated[k] = list;
        }
        return updated;
      });

      const activeToken = typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null;
      if (activeToken) {
        const linkedInterviews = candidateInterviewsMap[cid] || candidateInterviewsMap[cname] || [];
        const targetInterviewId = linkedInterviews[0]?.id;
        if (targetInterviewId) {
          fetchApi(`/interviews/${encodeURIComponent(targetInterviewId)}/feedback`, {
            method: 'POST',
            body: JSON.stringify(outcome),
          }, activeToken).catch(err => console.warn('[Pipeline] Failed to persist feedback outcome to DB:', err));
        }
      }
    } catch (saveErr) {
      console.warn('[Pipeline] Could not save feedback:', saveErr);
    }

    setFeedbackCandidate(null);
    setFeedbackComments('');
  };

  return (
    <>
      <Header />
      <main className="min-h-screen bg-[#F7F8FC] px-5 pb-10 pt-24 sm:px-7 lg:px-8">
        <div className="mb-7 flex flex-col gap-5 xl:flex-row xl:items-end xl:justify-between">
          <div>
            <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.18em] text-slate-500">Pipeline</p>
            <h1 className="text-3xl font-bold tracking-tight text-[#172033] sm:text-[34px]">Recruitment pipeline</h1>
            <p className="mt-1.5 text-sm text-slate-500 sm:text-base">
              Move candidates through the hiring stages. All parsed CVs start directly in Screening.
            </p>
          </div>
          <label className="block w-full xl:w-[325px]">
            <span className="sr-only">Filter by requisition</span>
            <select
              value={requisitionFilter}
              onChange={event => setRequisitionFilter(event.target.value)}
              className="w-full appearance-none rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium text-slate-700 shadow-sm outline-none transition focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/15"
            >
              {requisitions.map(requisition => (
                <option key={requisition.id} value={requisition.id}>{requisition.label}</option>
              ))}
            </select>
          </label>
        </div>

        {isLoading ? (
          <div className="flex h-64 items-center justify-center">
            <div className="flex items-center gap-3 text-sm font-medium text-slate-500">
              <svg className="h-5 w-5 animate-spin text-brand-orange" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
              </svg>
              Loading recruitment pipeline...
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto pb-4">
            <div className="grid w-max grid-flow-col auto-cols-[292px] gap-4">
              {stages.map((stage, stageIndex) => {
                const stageCandidates = filteredCandidates.filter(candidate => candidate.stage === stage);
                return (
                  <section key={stage} aria-label={`${stage} stage`} className="min-w-0">
                    <div className="mb-3 flex h-7 items-center justify-between gap-2 px-1">
                      <h2 className="truncate text-[12px] font-bold uppercase tracking-[0.12em] text-slate-500">{stage}</h2>
                      <span className="flex h-6 min-w-6 items-center justify-center rounded-full bg-slate-100 px-2 text-[11px] font-bold text-slate-600">
                        {stageCandidates.length}
                      </span>
                    </div>

                    <div className="space-y-2.5">
                      {stageCandidates.length === 0 ? (
                        <div className="flex h-[102px] items-center justify-center rounded-2xl bg-slate-100/75 text-xs font-medium text-slate-400">
                          Empty
                        </div>
                      ) : stageCandidates.map(candidate => {
                        const match = getMatchPresentation(candidate);
                        return (
                          <article key={candidate.id} className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-[0_2px_7px_rgba(15,23,42,0.05)] transition hover:-translate-y-0.5 hover:shadow-md">
                            <h3 className="truncate text-[14px] font-bold leading-5 text-[#172033]" title={candidate.name}>{candidate.name}</h3>
                            <p className="mt-1 truncate text-[12px] text-slate-500" title={candidate.role}>{candidate.role}</p>

                            <div className="mt-1.5 flex items-center gap-1 text-[11px] text-slate-400">
                              <svg className="h-3 w-3 shrink-0 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                              </svg>
                              <span className="truncate">{candidate.recruiterName || user?.name || 'Recruiter'}</span>
                            </div>

                            <div className="mt-2.5 flex items-center justify-between gap-2">
                              <span className={`inline-flex max-w-[205px] items-center gap-1.5 truncate rounded-full border px-2.5 py-1 text-[10px] font-bold tracking-[0.08em] ${match.className}`}>
                                {match.dot && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500" />}
                                {match.label}
                              </span>
                              <span className="shrink-0 text-[13px] font-bold tabular-nums text-slate-800">{candidate.score}</span>
                            </div>

                            {/* ── Multi-Round Progress Tracker & History Trigger ── */}
                            {['Round 1', 'Round 2', 'Round 3', 'Selected', 'Offered', 'Joined'].includes(stage) && (() => {
                              const cid = candidate.id.toLowerCase();
                              const cname = candidate.name.toLowerCase();
                              const history = candidateRoundHistory[cid] || candidateRoundHistory[cname] || [];
                              const interviews = candidateInterviewsMap[cid] || candidateInterviewsMap[cname] || [];

                              const r1Outcome = history.find(o => isRound1(o.round));
                              const r2Outcome = history.find(o => isRound2(o.round));
                              const r3Outcome = history.find(o => isRound3(o.round));

                              const r1Interview = interviews.find(i => isRound1(i.round));
                              const r2Interview = interviews.find(i => isRound2(i.round));
                              const r3Interview = interviews.find(i => isRound3(i.round));

                              const isPastR1 = ['Round 2', 'Round 3', 'Selected', 'Offered', 'Joined'].includes(stage);
                              const isPastR2 = ['Round 3', 'Selected', 'Offered', 'Joined'].includes(stage);
                              const isPastR3 = ['Selected', 'Offered', 'Joined'].includes(stage);
                              const hasHistory = history.length > 0;

                              return (
                                <div className="mt-2.5 rounded-2xl border border-slate-200/90 bg-slate-50/70 p-2.5">
                                  <div className="flex items-center justify-between mb-1.5">
                                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Rounds Progress</span>
                                    {hasHistory && (
                                      <button
                                        type="button"
                                        onClick={() => setSelectedHistoryCandidate(candidate)}
                                        className="text-[10px] font-bold text-[#3563E9] hover:underline inline-flex items-center gap-0.5"
                                      >
                                        <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                                        </svg>
                                        History ({history.length})
                                      </button>
                                    )}
                                  </div>

                                  <div className="grid grid-cols-3 gap-1.5 text-xs">
                                    {/* Round 1 pill */}
                                    <div className={`rounded-xl border p-1.5 flex flex-col justify-between transition-all ${r1Outcome
                                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                      : r1Interview
                                        ? 'border-violet-200 bg-violet-50 text-violet-800'
                                        : (stage === 'Round 1' || isPastR1)
                                          ? 'border-amber-200 bg-amber-50 text-amber-800'
                                          : 'border-slate-200 bg-white text-slate-400'
                                      }`}>
                                      <div className="flex items-center justify-between">
                                        <span className="text-[10px] font-bold">Round 1</span>
                                        {r1Outcome && <span className="text-[10px] text-amber-500 font-bold">★ {r1Outcome.averageRating?.toFixed(1)}</span>}
                                      </div>
                                      <span className="text-[10px] font-medium truncate mt-0.5">
                                        {r1Outcome
                                          ? (r1Outcome.finalRecommendation || r1Outcome.outcome)
                                          : r1Interview
                                            ? (r1Interview.status === 'completed' ? 'Completed' : 'Booked')
                                            : stage === 'Round 1'
                                              ? 'In Progress'
                                              : 'Completed'}
                                      </span>
                                    </div>

                                    {/* Round 2 pill */}
                                    <div className={`rounded-xl border p-1.5 flex flex-col justify-between transition-all ${r2Outcome
                                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                      : r2Interview
                                        ? 'border-violet-200 bg-violet-50 text-violet-800'
                                        : (stage === 'Round 2' || isPastR2)
                                          ? 'border-amber-200 bg-amber-50 text-amber-800'
                                          : 'border-slate-200 bg-white text-slate-400'
                                      }`}>
                                      <div className="flex items-center justify-between">
                                        <span className="text-[10px] font-bold">Round 2</span>
                                        {r2Outcome && <span className="text-[10px] text-amber-500 font-bold">★ {r2Outcome.averageRating?.toFixed(1)}</span>}
                                      </div>
                                      <span className="text-[10px] font-medium truncate mt-0.5">
                                        {r2Outcome
                                          ? (r2Outcome.finalRecommendation || r2Outcome.outcome)
                                          : r2Interview
                                            ? (r2Interview.status === 'completed' ? 'Completed' : 'Booked')
                                            : stage === 'Round 2'
                                              ? 'In Progress'
                                              : isPastR2
                                                ? 'Completed'
                                                : 'Pending'}
                                      </span>
                                    </div>

                                    {/* Round 3 pill */}
                                    <div className={`rounded-xl border p-1.5 flex flex-col justify-between transition-all ${r3Outcome
                                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                      : r3Interview
                                        ? 'border-violet-200 bg-violet-50 text-violet-800'
                                        : (stage === 'Round 3' || isPastR3)
                                          ? 'border-amber-200 bg-amber-50 text-amber-800'
                                          : 'border-slate-200 bg-white text-slate-400'
                                      }`}>
                                      <div className="flex items-center justify-between">
                                        <span className="text-[10px] font-bold">Round 3</span>
                                        {r3Outcome && <span className="text-[10px] text-amber-500 font-bold">★ {r3Outcome.averageRating?.toFixed(1)}</span>}
                                      </div>
                                      <span className="text-[10px] font-medium truncate mt-0.5">
                                        {r3Outcome
                                          ? (r3Outcome.finalRecommendation || r3Outcome.outcome)
                                          : r3Interview
                                            ? (r3Interview.status === 'completed' ? 'Completed' : 'Booked')
                                            : stage === 'Round 3'
                                              ? 'In Progress'
                                              : isPastR3
                                                ? 'Completed'
                                                : 'Pending'}
                                      </span>
                                    </div>
                                  </div>

                                  {/* Action button if currently in Round 1, Round 2, or Round 3 */}
                                  {(stage === 'Round 1' || stage === 'Round 2' || stage === 'Round 3') && (
                                    <div className="mt-2 pt-2 border-t border-slate-200/60 flex items-center justify-between">
                                      <span className="text-[10px] text-slate-500">
                                        {stage === 'Round 1'
                                          ? (r1Outcome ? 'R1 Rated' : 'R1 Feedback due')
                                          : stage === 'Round 2'
                                            ? (r2Outcome ? 'R2 Rated' : 'R2 Feedback due')
                                            : (r3Outcome ? 'R3 Rated' : 'R3 Feedback due')}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setFeedbackCandidate(candidate);
                                          const targetRound = stage;
                                          setFeedbackRound(targetRound);
                                          setFeedbackRatings(defaultFeedbackRatings);
                                          const currOutcome = stage === 'Round 3' ? r3Outcome : stage === 'Round 2' ? r2Outcome : r1Outcome;
                                          setFeedbackRecommendation(currOutcome?.finalRecommendation === 'Strong Hire' || currOutcome?.finalRecommendation === 'Hire' || currOutcome?.finalRecommendation === 'Hold' || currOutcome?.finalRecommendation === 'Do Not Hire' ? currOutcome.finalRecommendation : 'Hire');
                                          setFeedbackComments(currOutcome?.comments || '');
                                        }}
                                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:border-slate-300 hover:bg-slate-50 transition shadow-2xs"
                                      >
                                        <svg className="h-3 w-3 text-[#3563E9]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                        </svg>
                                        {(stage === 'Round 3' ? r3Outcome : stage === 'Round 2' ? r2Outcome : r1Outcome) ? 'Edit feedback' : 'Record feedback'}
                                      </button>
                                    </div>
                                  )}
                                </div>
                              );
                            })()}

                            <div className="mt-2.5 flex items-center justify-between gap-1.5">
                              <button
                                type="button"
                                onClick={() => moveCandidate(candidate.id, -1)}
                                disabled={!canManageStages || stageIndex === 0}
                                aria-label={`Move ${candidate.name} to previous stage`}
                                title={canManageStages ? 'Move to previous stage' : 'Only admin can move candidates'}
                                className="flex h-7 w-7 items-center justify-center rounded-full border border-slate-200 text-slate-500 transition hover:border-slate-400 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-35 shrink-0 cursor-pointer"
                              >
                                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M19 12H5m0 0 6 6m-6-6 6-6" />
                                </svg>
                              </button>

                              <button
                                type="button"
                                onClick={() => moveCandidate(candidate.id, 1)}
                                disabled={!canManageStages || stageIndex === stages.length - 1}
                                aria-label={`Move ${candidate.name} to next stage`}
                                title={canManageStages ? 'Move to next stage' : 'Only admin can move candidates'}
                                className="flex h-7 w-7 items-center justify-center rounded-full border border-slate-200 text-slate-500 transition hover:border-slate-400 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-35 shrink-0 cursor-pointer"
                              >
                                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M5 12h14m0 0-6-6m6 6-6 6" />
                                </svg>
                              </button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        )}
      </main>

      {/* ── SCHEDULE INTERVIEW MODAL (ON MOVE TO ROUND 1 PHASE) ── */}
      {isScheduleOpen && schedulingCandidate && (
        <div
          className="fixed inset-0 z-[300] flex items-center justify-center overflow-y-auto bg-slate-950/50 p-4"
          onMouseDown={event => {
            if (event.target === event.currentTarget) {
              setIsScheduleOpen(false);
              setSchedulingCandidate(null);
            }
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="schedule-interview-title"
            className="my-auto w-full max-w-xl rounded-3xl bg-white p-5 shadow-2xl sm:p-7"
          >
            <div className="mb-5 flex items-start justify-between gap-4">
              <div>
                <h2 id="schedule-interview-title" className="text-xl font-bold text-[#172033]">
                  {schedulingTargetStage === 'Round 3'
                    ? 'Schedule Round 3 interview'
                    : schedulingTargetStage === 'Round 2'
                      ? 'Schedule Round 2 interview'
                      : 'Schedule interview'}
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                  {schedulingTargetStage === 'Round 3'
                    ? 'Add the round 3 details, date & time, and meeting link.'
                    : schedulingTargetStage === 'Round 2'
                      ? 'Add the round 2 details, new date & time, and meeting link.'
                      : 'Add the round details for the candidate and interview team.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsScheduleOpen(false);
                  setSchedulingCandidate(null);
                }}
                aria-label="Close"
                className="rounded-lg p-1 text-xl leading-none text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                ×
              </button>
            </div>

            <form className="space-y-4" onSubmit={handleConfirmSchedule}>
              <label className="block text-xs font-semibold text-slate-700">
                Candidate
                <div className="mt-1.5 flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50/80 px-3.5 py-3 text-sm font-bold text-slate-800">
                  <span>{schedulingCandidate.name}</span>
                  <span className="text-xs font-medium text-slate-500">{schedulingCandidate.role}</span>
                </div>
              </label>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label className="block text-xs font-semibold text-slate-700">
                  Round
                  <select
                    value={scheduleForm.round}
                    onChange={event =>
                      setScheduleForm(current => ({
                        ...current,
                        round: event.target.value as InterviewRound,
                      }))
                    }
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-3 text-sm outline-none focus:border-[#3563E9] focus:ring-2 focus:ring-[#3563E9]/15"
                  >
                    <option value="Round 1">Round 1</option>
                    <option value="Round 2">Round 2</option>
                    <option value="Round 3">Round 3</option>
                  </select>
                </label>

                <label className="block text-xs font-semibold text-slate-700">
                  Date &amp; time
                  <input
                    required
                    type="datetime-local"
                    value={scheduleForm.startAt}
                    onChange={event =>
                      setScheduleForm(current => ({ ...current, startAt: event.target.value }))
                    }
                    className="mt-1.5 w-full rounded-xl border border-slate-200 px-3 py-3 text-sm outline-none focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/15"
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <label className="block text-xs font-semibold text-slate-700">
                  Interviewer
                  <input
                    required
                    value={scheduleForm.interviewer}
                    onChange={event =>
                      setScheduleForm(current => ({ ...current, interviewer: event.target.value }))
                    }
                    placeholder="Name or email"
                    className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-3 text-sm outline-none focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/15"
                  />
                </label>

                <label className="block text-xs font-semibold text-slate-700">
                  Meeting link or location
                  <input
                    required
                    value={scheduleForm.meetingPlace}
                    onChange={event =>
                      setScheduleForm(current => ({ ...current, meetingPlace: event.target.value }))
                    }
                    placeholder="Video link (e.g. Google Meet / Zoom) or office"
                    className="mt-1.5 w-full rounded-xl border border-slate-200 px-3.5 py-3 text-sm outline-none focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/15"
                  />
                </label>
              </div>

              <label className="block text-xs font-semibold text-slate-700">
                Notes
                <textarea
                  rows={3}
                  value={scheduleForm.notes}
                  onChange={event =>
                    setScheduleForm(current => ({ ...current, notes: event.target.value }))
                  }
                  placeholder="Optional details for the interview team"
                  className="mt-1.5 w-full resize-y rounded-xl border border-slate-200 px-3.5 py-3 text-sm outline-none focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/15"
                />
              </label>

              {scheduleError && (
                <p role="alert" className="text-xs font-medium text-rose-600">
                  {scheduleError}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    // Option to advance to target stage directly without booking interview
                    applyStageMove(schedulingCandidate.id, schedulingTargetStage);
                    setIsScheduleOpen(false);
                    setSchedulingCandidate(null);
                  }}
                  className="text-xs font-medium text-slate-500 hover:text-slate-700"
                >
                  Move without scheduling
                </button>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsScheduleOpen(false);
                      setSchedulingCandidate(null);
                    }}
                    className="rounded-xl bg-slate-100 px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-200"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-xl bg-[#3563E9] px-4 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-[#2851D6]"
                  >
                    {schedulingTargetStage === 'Round 3'
                      ? 'Confirm Round 3 interview'
                      : schedulingTargetStage === 'Round 2'
                        ? 'Confirm Round 2 interview'
                        : 'Confirm interview'}
                  </button>
                </div>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* ── INTERVIEWER FEEDBACK MODAL (FOR ROUND 1 & ROUND 2) ── */}
      {feedbackCandidate && (() => {
        const sum =
          feedbackRatings.technicalKnowledge +
          feedbackRatings.communication +
          feedbackRatings.problemSolving +
          feedbackRatings.roleSpecificSkills +
          feedbackRatings.experience;
        const avgScore = Math.round((sum / 5) * 10) / 10;
        const kpis = [
          { key: 'technicalKnowledge' as const, label: 'Technical knowledge rating', desc: 'Understanding of core architecture, concepts, and technical depth' },
          { key: 'communication' as const, label: 'Communication rating', desc: 'Clarity of articulation, active listening, and structured delivery' },
          { key: 'problemSolving' as const, label: 'Problem-solving rating', desc: 'Analytical thinking, handling edge-cases, and logical reasoning' },
          { key: 'roleSpecificSkills' as const, label: 'Role-specific skills rating', desc: 'Hands-on competency with required tools, domain knowledge & tasks' },
          { key: 'experience' as const, label: 'Experience rating', desc: 'Depth of relevant track record, seniority, and demonstrated impact' },
        ];

        return (
          <div
            className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/50 p-3 sm:p-4"
            onMouseDown={event => {
              if (event.target === event.currentTarget) {
                setFeedbackCandidate(null);
              }
            }}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="pipeline-feedback-title"
              className="flex flex-col w-full max-w-2xl max-h-[90vh] rounded-3xl bg-white shadow-2xl overflow-hidden"
            >
              {/* Pinned Header */}
              <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-6 py-4 sm:px-7 sm:py-4 bg-white shrink-0">
                <div>
                  <div className="inline-flex items-center gap-1.5 rounded-full bg-[#EFF4FF] px-2.5 py-0.5 text-[11px] font-bold text-[#3563E9]">
                    Interviewer Feedback Form
                  </div>
                  <h2 id="pipeline-feedback-title" className="mt-1 text-xl font-bold text-[#172033]">
                    {feedbackCandidate.name} — {feedbackRound}
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {feedbackCandidate.role} · Current Stage: {feedbackCandidate.stage}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setFeedbackCandidate(null)}
                  aria-label="Close"
                  className="rounded-lg p-1.5 text-xl leading-none text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  ×
                </button>
              </div>

              {/* Scrollable Form Body with Visible Scrollbar */}
              <form
                id="pipeline-feedback-form"
                className="flex-1 overflow-y-auto px-6 py-4 sm:px-7 space-y-4"
                style={{
                  scrollbarWidth: 'thin',
                  scrollbarColor: '#CBD5E1 #F8FAFC',
                }}
                onSubmit={handleSavePipelineFeedback}
              >
                {/* Previous Round History Context (Round 1 -> Round 2 tracking) */}
                {(() => {
                  const cid = feedbackCandidate.id.toLowerCase();
                  const cname = feedbackCandidate.name.toLowerCase();
                  const history = candidateRoundHistory[cid] || candidateRoundHistory[cname] || [];
                  const priorEvaluations = history.filter(h => h.round !== feedbackRound);

                  if (priorEvaluations.length === 0) return null;

                  return (
                    <div className="rounded-2xl border border-blue-100 bg-gradient-to-br from-blue-50/60 to-indigo-50/40 p-3.5 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-blue-900">
                          <svg className="h-4 w-4 text-blue-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                          </svg>
                          Previous Round Evaluation History ({priorEvaluations.length})
                        </span>
                        <span className="text-[11px] font-medium text-blue-700">Reference for Round 2</span>
                      </div>

                      <div className="space-y-2">
                        {priorEvaluations.map(prev => (
                          <div key={prev.id} className="rounded-xl border border-blue-200/80 bg-white/90 p-3 shadow-2xs space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <div>
                                <span className="text-xs font-bold text-slate-800">{prev.round}</span>
                                <div className="text-[11px] text-slate-500">
                                  {prev.interviewer ? `Evaluated by ${prev.interviewer} · ` : ''}
                                  {new Date(prev.when).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}
                                </div>
                              </div>
                              <div className="flex items-center gap-2">
                                {typeof prev.averageRating === 'number' && (
                                  <span className="text-xs font-bold text-amber-600">
                                    ★ {prev.averageRating.toFixed(1)} / 5.0
                                  </span>
                                )}
                                <span className={`inline-flex rounded-lg px-2 py-0.5 text-xs font-bold ${prev.finalRecommendation === 'Strong Hire' || prev.outcome === 'Strong Yes'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : prev.finalRecommendation === 'Hire' || prev.outcome === 'Yes'
                                    ? 'bg-teal-100 text-teal-800'
                                    : prev.finalRecommendation === 'Hold' || prev.outcome === 'Maybe'
                                      ? 'bg-amber-100 text-amber-800'
                                      : 'bg-rose-100 text-rose-800'
                                  }`}>
                                  {prev.finalRecommendation || prev.outcome}
                                </span>
                              </div>
                            </div>

                            {/* KPI chips */}
                            {prev.ratings && (
                              <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 pt-1 text-[11px]">
                                <div className="rounded-lg bg-slate-50 px-2 py-1 border border-slate-100">
                                  <span className="text-slate-500 block text-[10px]">Technical</span>
                                  <span className="font-bold text-slate-800">{prev.ratings.technicalKnowledge}/5</span>
                                </div>
                                <div className="rounded-lg bg-slate-50 px-2 py-1 border border-slate-100">
                                  <span className="text-slate-500 block text-[10px]">Communication</span>
                                  <span className="font-bold text-slate-800">{prev.ratings.communication}/5</span>
                                </div>
                                <div className="rounded-lg bg-slate-50 px-2 py-1 border border-slate-100">
                                  <span className="text-slate-500 block text-[10px]">Problem-solving</span>
                                  <span className="font-bold text-slate-800">{prev.ratings.problemSolving}/5</span>
                                </div>
                                <div className="rounded-lg bg-slate-50 px-2 py-1 border border-slate-100">
                                  <span className="text-slate-500 block text-[10px]">Role skills</span>
                                  <span className="font-bold text-slate-800">{prev.ratings.roleSpecificSkills}/5</span>
                                </div>
                                <div className="rounded-lg bg-slate-50 px-2 py-1 border border-slate-100">
                                  <span className="text-slate-500 block text-[10px]">Experience</span>
                                  <span className="font-bold text-slate-800">{prev.ratings.experience}/5</span>
                                </div>
                              </div>
                            )}

                            {prev.comments && (
                              <p className="text-xs text-slate-600 bg-slate-50 rounded-lg p-2 italic border border-slate-100">
                                &ldquo;{prev.comments}&rdquo;
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}

                {/* Round selection */}
                <label className="block text-xs font-bold text-slate-700">
                  Interview Round
                  <select
                    value={feedbackRound}
                    onChange={e => setFeedbackRound(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-medium outline-none focus:border-[#3563E9] focus:ring-2 focus:ring-[#3563E9]/15"
                  >
                    <option value="Round 1">Round 1</option>
                    <option value="Round 2">Round 2</option>
                    <option value="Round 3">Round 3</option>
                  </select>
                </label>

                {/* 1. KPIs Section */}
                <div>
                  <div className="flex items-center justify-between mb-2.5">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">Evaluation KPIs</h3>
                    <span className="inline-flex items-center gap-1.5 rounded-xl bg-[#EFF4FF] px-2.5 py-0.5 text-xs font-bold text-[#3563E9] border border-[#D1E0FF]">
                      Overall KPI Average: {avgScore.toFixed(1)} / 5.0
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    {kpis.map(kpi => {
                      const currentValue = feedbackRatings[kpi.key];
                      return (
                        <div key={kpi.key} className="rounded-2xl border border-slate-200 bg-slate-50/50 p-3 sm:py-2.5 sm:px-3.5 transition hover:border-slate-300">
                          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                            <div className="min-w-0">
                              <label className="text-xs font-bold text-slate-800">{kpi.label}</label>
                              <p className="text-[11px] text-slate-500 leading-tight">{kpi.desc}</p>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {[1, 2, 3, 4, 5].map(num => {
                                const isSelected = currentValue === num;
                                return (
                                  <button
                                    key={num}
                                    type="button"
                                    onClick={() => setFeedbackRatings(prev => ({ ...prev, [kpi.key]: num }))}
                                    className={`flex h-8 w-8 items-center justify-center rounded-xl text-xs font-bold transition-all ${isSelected
                                      ? 'bg-[#3563E9] text-white shadow-sm ring-2 ring-[#3563E9]/20 scale-105'
                                      : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-100'
                                      }`}
                                  >
                                    {num}
                                  </button>
                                );
                              })}
                              <span className="ml-1 text-[11px] font-semibold text-slate-600 w-16 text-right">
                                {currentValue === 1 ? 'Poor' : currentValue === 2 ? 'Fair' : currentValue === 3 ? 'Good' : currentValue === 4 ? 'Very Good' : 'Excellent'}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 2. Comments */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    Comments &amp; interviewer notes
                  </label>
                  <textarea
                    rows={3}
                    value={feedbackComments}
                    onChange={event => setFeedbackComments(event.target.value)}
                    placeholder="Provide specific observations, candidate strengths, potential concerns, and next steps..."
                    className="w-full resize-y rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-sm outline-none focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/15 placeholder:text-slate-400"
                  />
                </div>

                {/* 3. Final Recommendation */}
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1.5">
                    Final recommendation
                  </label>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {[
                      { val: 'Strong Hire', label: 'Strong Hire', sub: 'Strong Yes', bg: 'border-emerald-300 bg-emerald-50/70 text-emerald-800' },
                      { val: 'Hire', label: 'Hire', sub: 'Yes / Meets Bar', bg: 'border-teal-300 bg-teal-50/70 text-teal-800' },
                      { val: 'Hold', label: 'Hold', sub: 'Maybe / Borderline', bg: 'border-amber-300 bg-amber-50/70 text-amber-800' },
                      { val: 'Do Not Hire', label: 'Do Not Hire', sub: 'No', bg: 'border-rose-300 bg-rose-50/70 text-rose-800' },
                    ].map(rec => {
                      const isSelected = feedbackRecommendation === rec.val;
                      return (
                        <button
                          key={rec.val}
                          type="button"
                          onClick={() => setFeedbackRecommendation(rec.val as any)}
                          className={`flex flex-col items-center justify-center rounded-2xl border p-2.5 text-center transition-all ${isSelected
                            ? `${rec.bg} ring-2 ring-brand-orange shadow-sm font-bold`
                            : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                            }`}
                        >
                          <span className="text-xs font-bold leading-tight">{rec.label}</span>
                          <span className="text-[10px] opacity-75 mt-0.5">{rec.sub}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </form>

              {/* Pinned Footer */}
              <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-6 py-3.5 sm:px-7 bg-white shrink-0 shadow-[0_-4px_16px_rgba(0,0,0,0.03)]">
                <div className="text-xs font-semibold text-slate-500">
                  Overall: <span className="text-sm font-bold text-[#3563E9]">★ {avgScore.toFixed(1)}</span> <span className="text-[11px] text-slate-400">/ 5.0</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setFeedbackCandidate(null)}
                    className="rounded-xl bg-slate-100 px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-200"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    form="pipeline-feedback-form"
                    className="rounded-xl bg-[#3563E9] px-5 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-[#2851D6]"
                  >
                    Save round feedback
                  </button>
                </div>
              </div>
            </section>
          </div>
        );
      })()}

      {/* ── CANDIDATE ROUND HISTORY MODAL (TRACK CANDIDATE PROGRESS ACROSS ROUNDS) ── */}
      {selectedHistoryCandidate && (() => {
        const cid = selectedHistoryCandidate.id.toLowerCase();
        const cname = selectedHistoryCandidate.name.toLowerCase();
        const historyOutcomes = candidateRoundHistory[cid] || candidateRoundHistory[cname] || [];
        const historyInterviews = candidateInterviewsMap[cid] || candidateInterviewsMap[cname] || [];

        const r1Outcome = historyOutcomes.find(o => isRound1(o.round));
        const r2Outcome = historyOutcomes.find(o => isRound2(o.round));
        const r3Outcome = historyOutcomes.find(o => isRound3(o.round));
        const r1Interview = historyInterviews.find(i => isRound1(i.round));
        const r2Interview = historyInterviews.find(i => isRound2(i.round));
        const r3Interview = historyInterviews.find(i => isRound3(i.round));

        const isPastR1 = ['Round 2', 'Round 3', 'Selected', 'Offered', 'Joined'].includes(selectedHistoryCandidate.stage);
        const isPastR2 = ['Round 3', 'Selected', 'Offered', 'Joined'].includes(selectedHistoryCandidate.stage);
        const isPastR3 = ['Selected', 'Offered', 'Joined'].includes(selectedHistoryCandidate.stage);

        return (
          <div
            className="fixed inset-0 z-[330] flex items-center justify-center bg-slate-950/50 p-3 sm:p-4"
            onMouseDown={event => {
              if (event.target === event.currentTarget) {
                setSelectedHistoryCandidate(null);
              }
            }}
          >
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="candidate-history-title"
              className="flex flex-col w-full max-w-2xl max-h-[90vh] rounded-3xl bg-white shadow-2xl overflow-hidden"
            >
              {/* Pinned Header */}
              <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-6 py-4 sm:px-7 sm:py-4 bg-white shrink-0">
                <div>
                  <div className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
                    <svg className="h-3.5 w-3.5 text-[#3563E9]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    Candidate Progress &amp; Round History
                  </div>
                  <h2 id="candidate-history-title" className="mt-1 text-xl font-bold text-[#172033]">
                    {selectedHistoryCandidate.name}
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    {selectedHistoryCandidate.role} · Current Stage: <span className="font-semibold text-slate-700">{selectedHistoryCandidate.stage}</span>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedHistoryCandidate(null)}
                  aria-label="Close"
                  className="rounded-lg p-1.5 text-xl leading-none text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  ×
                </button>
              </div>

              {/* Scrollable Body */}
              <div
                className="flex-1 overflow-y-auto px-6 py-4 sm:px-7 space-y-5"
                style={{
                  scrollbarWidth: 'thin',
                  scrollbarColor: '#CBD5E1 #F8FAFC',
                }}
              >
                {/* 1. Track candidate progress across rounds */}
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2.5">
                    Interview Rounds Progress
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {/* Round 1 Card */}
                    <div className={`rounded-2xl border p-3.5 flex flex-col justify-between transition-all ${r1Outcome
                      ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                      : r1Interview
                        ? 'border-violet-200 bg-violet-50/70 text-violet-900'
                        : (selectedHistoryCandidate.stage === 'Round 1' || isPastR1)
                          ? 'border-amber-200 bg-amber-50/70 text-amber-900'
                          : 'border-slate-200 bg-slate-50/70 text-slate-500'
                      }`}>
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wider">Round 1</span>
                        {r1Outcome && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-white/90 px-2 py-0.5 text-xs font-bold text-amber-600 shadow-2xs">
                            ★ {r1Outcome.averageRating?.toFixed(1)} / 5.0
                          </span>
                        )}
                      </div>
                      <div className="mt-2 text-sm font-bold">
                        {r1Outcome ? 'Evaluation Recorded' : r1Interview ? 'Interview Scheduled' : selectedHistoryCandidate.stage === 'Round 1' ? 'In Round 1' : isPastR1 ? 'Completed' : 'Pending'}
                      </div>
                      <div className="mt-1 text-xs opacity-80">
                        {r1Outcome
                          ? `Recommendation: ${r1Outcome.finalRecommendation || r1Outcome.outcome}`
                          : r1Interview
                            ? `Date: ${new Date(r1Interview.startAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`
                            : 'Not scheduled yet'}
                      </div>
                    </div>

                    {/* Round 2 Card */}
                    <div className={`rounded-2xl border p-3.5 flex flex-col justify-between transition-all ${r2Outcome
                      ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                      : r2Interview
                        ? 'border-violet-200 bg-violet-50/70 text-violet-900'
                        : (selectedHistoryCandidate.stage === 'Round 2' || isPastR2)
                          ? 'border-amber-200 bg-amber-50/70 text-amber-900'
                          : 'border-slate-200 bg-slate-50/70 text-slate-500'
                      }`}>
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wider">Round 2</span>
                        {r2Outcome && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-white/90 px-2 py-0.5 text-xs font-bold text-amber-600 shadow-2xs">
                            ★ {r2Outcome.averageRating?.toFixed(1)} / 5.0
                          </span>
                        )}
                      </div>
                      <div className="mt-2 text-sm font-bold">
                        {r2Outcome ? 'Evaluation Recorded' : r2Interview ? 'Interview Scheduled' : selectedHistoryCandidate.stage === 'Round 2' ? 'In Round 2' : isPastR2 ? 'Completed' : 'Pending'}
                      </div>
                      <div className="mt-1 text-xs opacity-80">
                        {r2Outcome
                          ? `Recommendation: ${r2Outcome.finalRecommendation || r2Outcome.outcome}`
                          : r2Interview
                            ? `Date: ${new Date(r2Interview.startAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`
                            : 'Awaiting Round 1 completion'}
                      </div>
                    </div>

                    {/* Round 3 Card */}
                    <div className={`rounded-2xl border p-3.5 flex flex-col justify-between transition-all ${r3Outcome
                      ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                      : r3Interview
                        ? 'border-violet-200 bg-violet-50/70 text-violet-900'
                        : (selectedHistoryCandidate.stage === 'Round 3' || isPastR3)
                          ? 'border-amber-200 bg-amber-50/70 text-amber-900'
                          : 'border-slate-200 bg-slate-50/70 text-slate-500'
                      }`}>
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold uppercase tracking-wider">Round 3</span>
                        {r3Outcome && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-white/90 px-2 py-0.5 text-xs font-bold text-amber-600 shadow-2xs">
                            ★ {r3Outcome.averageRating?.toFixed(1)} / 5.0
                          </span>
                        )}
                      </div>
                      <div className="mt-2 text-sm font-bold">
                        {r3Outcome ? 'Evaluation Recorded' : r3Interview ? 'Interview Scheduled' : selectedHistoryCandidate.stage === 'Round 3' ? 'In Round 3' : isPastR3 ? 'Completed' : 'Pending'}
                      </div>
                      <div className="mt-1 text-xs opacity-80">
                        {r3Outcome
                          ? `Recommendation: ${r3Outcome.finalRecommendation || r3Outcome.outcome}`
                          : r3Interview
                            ? `Date: ${new Date(r3Interview.startAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`
                            : 'Awaiting Round 2 completion'}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 2. Detailed History across rounds */}
                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2.5">
                    Evaluations &amp; Feedback History ({historyOutcomes.length})
                  </h3>

                  {historyOutcomes.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                      No interview feedback has been recorded for this candidate yet.
                    </div>
                  ) : (
                    <div className="space-y-3.5">
                      {historyOutcomes.map((item, idx) => (
                        <div key={item.id || idx} className="rounded-2xl border border-slate-200 bg-slate-50/40 p-4 space-y-3">
                          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-200/60 pb-2.5">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="inline-flex rounded-md bg-[#EFF4FF] px-2 py-0.5 text-[11px] font-bold text-[#3563E9]">
                                  {isRound1(item.round) ? 'Round 1' : isRound2(item.round) ? 'Round 2' : isRound3(item.round) ? 'Round 3' : 'Interview Round'}
                                </span>
                                <span className="text-sm font-bold text-slate-800">{item.round}</span>
                              </div>
                              <div className="mt-0.5 text-[11px] text-slate-500">
                                {item.interviewer ? `Evaluated by ${item.interviewer} · ` : ''}
                                {new Date(item.when).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
                              </div>
                            </div>
                            <div className="flex items-center gap-2">
                              {typeof item.averageRating === 'number' && (
                                <span className="text-xs font-bold text-amber-600">
                                  ★ {item.averageRating.toFixed(1)} / 5.0
                                </span>
                              )}
                              <span className={`inline-flex rounded-lg px-2.5 py-1 text-xs font-bold ${item.finalRecommendation === 'Strong Hire' || item.outcome === 'Strong Yes'
                                ? 'bg-emerald-100 text-emerald-800'
                                : item.finalRecommendation === 'Hire' || item.outcome === 'Yes'
                                  ? 'bg-teal-100 text-teal-800'
                                  : item.finalRecommendation === 'Hold' || item.outcome === 'Maybe'
                                    ? 'bg-amber-100 text-amber-800'
                                    : 'bg-rose-100 text-rose-800'
                                }`}>
                                {item.finalRecommendation || item.outcome}
                              </span>
                            </div>
                          </div>

                          {/* 5 KPIs Breakdown */}
                          {item.ratings && (
                            <div className="space-y-1.5">
                              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">KPI Breakdown</span>
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                                {[
                                  { label: 'Technical knowledge', val: item.ratings.technicalKnowledge },
                                  { label: 'Communication', val: item.ratings.communication },
                                  { label: 'Problem-solving', val: item.ratings.problemSolving },
                                  { label: 'Role-specific skills', val: item.ratings.roleSpecificSkills },
                                  { label: 'Experience', val: item.ratings.experience },
                                ].map(kpi => (
                                  <div key={kpi.label} className="flex items-center justify-between rounded-xl bg-white border border-slate-200/80 px-2.5 py-1.5">
                                    <span className="text-slate-600 text-[11px]">{kpi.label}</span>
                                    <div className="flex items-center gap-1 font-bold text-slate-800">
                                      <span className="text-amber-500">★</span>
                                      <span>{kpi.val} / 5</span>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Comments */}
                          {item.comments && (
                            <div>
                              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Interviewer Comments</span>
                              <p className="mt-1 rounded-xl bg-white border border-slate-200/80 p-3 text-xs text-slate-700 italic">
                                &ldquo;{item.comments}&rdquo;
                              </p>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* 3. Scheduled Interviews for this candidate */}
                {historyInterviews.length > 0 && (
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2.5">
                      Scheduled Sessions ({historyInterviews.length})
                    </h3>
                    <div className="space-y-2">
                      {historyInterviews.map((interview, i) => (
                        <div key={interview.id || i} className="rounded-xl border border-slate-200 bg-white p-3 text-xs flex items-center justify-between gap-3">
                          <div>
                            <span className="font-bold text-slate-800">{interview.round}</span>
                            <div className="text-[11px] text-slate-500">
                              {new Date(interview.startAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })} · Interviewer: {interview.interviewer}
                            </div>
                            {interview.meetingPlace && (
                              <div className="text-[11px] text-blue-600 font-medium truncate max-w-sm mt-0.5">
                                Link: {interview.meetingPlace}
                              </div>
                            )}
                          </div>
                          <span className={`rounded-lg px-2 py-0.5 text-[10px] font-bold uppercase shrink-0 ${interview.status === 'completed'
                            ? 'bg-slate-100 text-slate-600'
                            : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                            }`}>
                            {interview.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Pinned Footer */}
              <div className="flex items-center justify-between gap-3 border-t border-slate-100 px-6 py-3.5 sm:px-7 bg-white shrink-0">
                <div className="text-xs text-slate-500">
                  Total rounds evaluated: <span className="font-bold text-slate-800">{historyOutcomes.length}</span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const cand = selectedHistoryCandidate;
                      setSelectedHistoryCandidate(null);
                      setFeedbackCandidate(cand);
                      const targetRound = cand.stage === 'Round 3' ? 'Round 3' : cand.stage === 'Round 2' ? 'Round 2' : 'Round 1';
                      setFeedbackRound(targetRound);
                      setFeedbackRatings(defaultFeedbackRatings);
                      setFeedbackRecommendation('Hire');
                      setFeedbackComments('');
                    }}
                    className="rounded-xl bg-[#EFF4FF] px-4 py-2 text-xs font-bold text-[#3563E9] hover:bg-[#D1E0FF] transition"
                  >
                    + Add round feedback
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedHistoryCandidate(null)}
                    className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 transition"
                  >
                    Close
                  </button>
                </div>
              </div>
            </section>
          </div>
        );
      })()}

      {/* ── CLIENT SUBMISSION DOSSIER MODAL (ASSIGNED RECRUITER 30 DATA POINTS) ── */}
      {isDossierOpen && dossierCandidate && (
        <ClientSubmissionDossierModal
          isOpen={isDossierOpen}
          onClose={() => {
            setIsDossierOpen(false);
            setDossierCandidate(null);
            setDossierTargetStage(null);
          }}
          candidate={dossierCandidate}
          targetStage={dossierTargetStage}
          onSave={handleSaveDossier}
          assignedRecruiterName={dossierCandidate.recruiterName || user?.name || user?.email || 'Agency Recruiter'}
          defaultClientName={
            dossierCandidate.clientName ||
            (dossierCandidate as any).client ||
            (() => {
              const reqId = dossierCandidate.requisitionId;
              const reqTitle = (dossierCandidate.requisitionTitle || dossierCandidate.jdName || '').toLowerCase().trim();
              const storeJob = atsStore.getJobs().find(j => (reqId && reqId !== 'all' && j.id === reqId) || (reqTitle && j.title.toLowerCase().trim() === reqTitle));
              if (storeJob?.client) return storeJob.client.trim();
              try {
                const created = JSON.parse(localStorage.getItem('tasknera_created_jobs') || '[]');
                const found = created.find((j: any) => (reqId && reqId !== 'all' && String(j.id) === String(reqId)) || (reqTitle && (j.title || j.position)?.toLowerCase().trim() === reqTitle));
                if (found?.client || found?.company) return (found.client || found.company).trim();
              } catch { }
              try {
                const shares = JSON.parse(localStorage.getItem('tasknera_client_portal_shares_v1') || '[]');
                if (Array.isArray(shares) && shares.length > 0) {
                  const match = shares.find((s: any) => reqTitle && s.clientName && reqTitle.includes(s.clientName.toLowerCase()));
                  if (match?.clientName) return match.clientName.trim();
                  if (shares.length === 1 && shares[0]?.clientName) return shares[0].clientName.trim();
                }
              } catch { }
              return 'Client Partner';
            })()
          }
          defaultJdName={dossierCandidate.requisitionTitle || dossierCandidate.jdName || 'Requisition Role'}
        />
      )}
    </>
  );
}
