'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';
import { getResolvedBackendUrl } from '@/lib/backendUrl';

export type JobPipelineStage =
  | 'Screened'
  | 'Shortlisted'
  | 'Round 1'
  | 'Round 2'
  | 'Round 3'
  | 'Selected'
  | 'Joined';

export const PIPELINE_STAGES: Array<{
  key: JobPipelineStage;
  title: string;
  description: string;
  headerBg: string;
  titleColor: string;
  descColor: string;
  badgeBg: string;
}> = [
  {
    key: 'Screened',
    title: 'Screened',
    description: 'Candidates evaluated & submitted into initial screening.',
    headerBg: 'bg-[#FDE8EC] border-b border-[#FBCFE8]',
    titleColor: 'text-[#BE123C]',
    descColor: 'text-[#9F1239]/80',
    badgeBg: 'bg-[#FECDD3] text-[#9F1239]',
  },
  {
    key: 'Shortlisted',
    title: 'Shortlisted',
    description: 'Shortlisted by admin review across client JDs.',
    headerBg: 'bg-[#E0F2FE] border-b border-[#BAE6FD]',
    titleColor: 'text-[#0369A1]',
    descColor: 'text-[#075985]/80',
    badgeBg: 'bg-[#BAE6FD] text-[#075985]',
  },
  {
    key: 'Round 1',
    title: 'Round 1',
    description: 'First technical or recruiter interview round.',
    headerBg: 'bg-[#F3E8FF] border-b border-[#E9D5FF]',
    titleColor: 'text-[#7E22CE]',
    descColor: 'text-[#6B21A8]/80',
    badgeBg: 'bg-[#E9D5FF] text-[#6B21A8]',
  },
  {
    key: 'Round 2',
    title: 'Round 2',
    description: 'Second technical or hiring manager evaluation.',
    headerBg: 'bg-[#E0E7FF] border-b border-[#C7D2FE]',
    titleColor: 'text-[#4338CA]',
    descColor: 'text-[#3730A3]/80',
    badgeBg: 'bg-[#C7D2FE] text-[#3730A3]',
  },
  {
    key: 'Round 3',
    title: 'Round 3',
    description: 'Final panel or client leadership interview.',
    headerBg: 'bg-[#CCFBF1] border-b border-[#99F6E4]',
    titleColor: 'text-[#0F766E]',
    descColor: 'text-[#115E59]/80',
    badgeBg: 'bg-[#99F6E4] text-[#115E59]',
  },
  {
    key: 'Selected',
    title: 'Selected',
    description: 'Cleared rounds and selected for role offer.',
    headerBg: 'bg-[#FEF3C7] border-b border-[#FDE68A]',
    titleColor: 'text-[#B45309]',
    descColor: 'text-[#92400E]/80',
    badgeBg: 'bg-[#FDE68A] text-[#92400E]',
  },
  {
    key: 'Joined',
    title: 'Joined',
    description: 'Candidate accepted the offer & joined.',
    headerBg: 'bg-[#DCFCE7] border-b border-[#BBF7D0]',
    titleColor: 'text-[#15803D]',
    descColor: 'text-[#166534]/80',
    badgeBg: 'bg-[#BBF7D0] text-[#166534]',
  },
];

export const normalizeBoardStage = (rawStage?: string): JobPipelineStage => {
  const s = String(rawStage || '').trim().toLowerCase();
  if (
    s === 'shortlisted' ||
    s.includes('shortlist') ||
    s.includes('submitted') ||
    s.includes('client_review') ||
    s.includes('client review')
  ) {
    return 'Shortlisted';
  }
  if (
    s.includes('round 1') ||
    s.includes('round_1') ||
    s === 'round1' ||
    s === 'recruiter name' ||
    s === 'recruiter screen'
  ) {
    return 'Round 1';
  }
  if (s.includes('round 2') || s.includes('round_2') || s === 'round2') return 'Round 2';
  if (s.includes('round 3') || s.includes('round_3') || s === 'round3') return 'Round 3';
  if (s.includes('select') || s === 'offered' || s.includes('offer')) return 'Selected';
  if (s.includes('join') || s.includes('hired')) return 'Joined';
  return 'Screened';
};

interface ClientJobSummary {
  id: string;
  jobCode?: string | null;
  position: string;
  location?: string | null;
  workMode?: string | null;
  salary?: string | null;
  status?: string;
}

interface BoardCandidate {
  cardKey: string;
  id: string;
  applicationId?: string;
  name: string;
  role: string;
  score: number;
  stage: JobPipelineStage;
  requisitionId: string;
  requisitionTitle: string;
  clientName?: string;
  recruiterName?: string;
  emailId?: string;
  phoneNumber?: string;
  totalWorkExperience?: string;
  cvLink?: string;
  screenedAt?: string;
  decision?: 'SUBMIT' | 'REVIEW' | 'DO NOT SUBMIT';
}

interface RoundOutcomeRecord {
  candidateId: string;
  requisitionId?: string;
  round: string;
  outcome: 'Pass' | 'Fail';
  reason?: string;
}

interface ClientPipelineBoardProps {
  clientId: string;
  clientName: string;
  clientJobs: ClientJobSummary[];
  onNotify: (msg: string) => void;
}

export default function ClientPipelineBoard({
  clientId,
  clientName,
  clientJobs,
  onNotify,
}: ClientPipelineBoardProps) {
  const router = useRouter();
  const { user, token, isLoading: authLoading } = useAuth();

  const [candidates, setCandidates] = useState<BoardCandidate[]>([]);
  const [outcomes, setOutcomes] = useState<RoundOutcomeRecord[]>([]);
  const [allRequisitions, setAllRequisitions] = useState<
    Array<{ id: string; label: string; client?: string }>
  >([]);
  const [selectedJobFilter, setSelectedJobFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [draggedCandidateId, setDraggedCandidateId] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<JobPipelineStage | null>(null);
  const [busyCvId, setBusyCvId] = useState<string | null>(null);

  // Shortlist (Same JD vs Different JD) Modal
  const [shortlistTarget, setShortlistTarget] = useState<BoardCandidate | null>(null);
  const [shortlistMode, setShortlistMode] = useState<'same' | 'different'>('same');
  const [shortlistJobId, setShortlistJobId] = useState<string>('');
  const [shortlistError, setShortlistError] = useState<string>('');

  // Move to Round 1 (Choose Client JD) Modal
  const [round1Target, setRound1Target] = useState<BoardCandidate | null>(null);
  const [round1JobId, setRound1JobId] = useState<string>('');
  const [round1KeepPrevious, setRound1KeepPrevious] = useState<boolean>(false);
  const [round1Error, setRound1Error] = useState<string>('');

  // Round Pass / Fail Modal
  const [feedbackTarget, setFeedbackTarget] = useState<BoardCandidate | null>(null);
  const [feedbackResult, setFeedbackResult] = useState<'Pass' | 'Fail'>('Pass');
  const [feedbackReason, setFeedbackReason] = useState('');
  const [feedbackError, setFeedbackError] = useState('');

  const hasLoadedOnceRef = useRef(false);
  const loadSeqRef = useRef(0);
  const lastSelfSyncAtRef = useRef(0);

  const [cachedRole, setCachedRole] = useState('');
  const [cachedEmail, setCachedEmail] = useState('');
  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        const raw = localStorage.getItem('tasknera_user');
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed?.role) setCachedRole(String(parsed.role));
          if (parsed?.email) setCachedEmail(String(parsed.email));
        }
      } catch {}
    }
  }, []);

  const currentRole = String(user?.role || cachedRole || '').toUpperCase().trim();
  const currentEmail = String(user?.email || cachedEmail || '').toLowerCase().trim();
  const canManageStages =
    currentRole === 'SUPER_ADMIN' ||
    currentRole === 'CLIENT_ADMIN' ||
    currentRole === 'ADMIN' ||
    currentEmail === 'operations@tasknera.com' ||
    currentEmail === 'admin@gmail.com';

  const jobLookup = useMemo(() => {
    const byId = new Map<string, ClientJobSummary>();
    const byTitle = new Map<string, ClientJobSummary>();
    for (const j of clientJobs) {
      if (j.id) byId.set(j.id.toLowerCase(), j);
      if (j.jobCode) byId.set(j.jobCode.toLowerCase(), j);
      if (j.position) byTitle.set(j.position.toLowerCase().trim(), j);
    }
    return { byId, byTitle };
  }, [clientJobs]);

  const loadCommonPipeline = useCallback(
    async (opts?: { silent?: boolean }) => {
      const activeToken =
        token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
      if (!activeToken) {
        setIsLoading(false);
        return;
      }

      const seq = ++loadSeqRef.current;
      if (!hasLoadedOnceRef.current && !opts?.silent) {
        setIsLoading(true);
      }
      setError(null);

      try {
        const pipeRes = await fetchApi<{
          candidates?: any[];
          requisitions?: Array<{ id: string; label: string; client?: string }>;
          outcomes?: any[];
        }>('/api/pipeline/candidates?includeEvaluated=true&perApplication=true', { cache: 'no-store' }, activeToken);

        if (seq !== loadSeqRef.current) return;

        const reqList = Array.isArray(pipeRes?.requisitions) ? pipeRes.requisitions : [];
        setAllRequisitions(reqList);

        const normClientName = clientName.toLowerCase().trim();
        const clientCandidates: BoardCandidate[] = [];
        const seenCandIds = new Set<string>();
        const seenCardKeys = new Set<string>();

        for (const rawC of Array.isArray(pipeRes?.candidates) ? pipeRes.candidates : []) {
          if (!rawC?.id) continue;
          const reqId = String(rawC.requisitionId || '').trim();
          const reqIdLower = reqId.toLowerCase();
          const reqTitleLower = String(rawC.requisitionTitle || '').toLowerCase().trim();
          const candClientLower = String(rawC.clientName || '').toLowerCase().trim();

          const matchedJob =
            (reqIdLower ? jobLookup.byId.get(reqIdLower) : undefined) ||
            (reqTitleLower ? jobLookup.byTitle.get(reqTitleLower) : undefined);

          const belongsToClient =
            Boolean(matchedJob) ||
            (Boolean(normClientName) && candClientLower === normClientName);

          if (!belongsToClient) continue;
          if (String(rawC.decision || '').toUpperCase() === 'DO NOT SUBMIT') continue;

          const resolvedReqId = matchedJob?.id || reqId || 'other';
          const cardKey = `${String(rawC.id)}::${resolvedReqId}`;
          if (seenCardKeys.has(cardKey)) continue;
          seenCardKeys.add(cardKey);
          seenCandIds.add(String(rawC.id));
          clientCandidates.push({
            cardKey,
            id: String(rawC.id),
            applicationId: rawC.applicationId ? String(rawC.applicationId) : undefined,
            name: String(rawC.name || 'Candidate'),
            role: String(rawC.role || matchedJob?.position || 'Role'),
            score: Number.isFinite(Number(rawC.score)) ? Math.round(Number(rawC.score)) : 0,
            stage: normalizeBoardStage(rawC.stage),
            requisitionId: resolvedReqId,
            requisitionTitle: matchedJob?.position || String(rawC.requisitionTitle || 'General Opening'),
            clientName: String(rawC.clientName || clientName),
            recruiterName: rawC.recruiterName ? String(rawC.recruiterName) : '',
            emailId: rawC.emailId ? String(rawC.emailId) : '',
            phoneNumber: rawC.phoneNumber ? String(rawC.phoneNumber) : '',
            totalWorkExperience: rawC.totalWorkExperience ? String(rawC.totalWorkExperience) : '',
            cvLink: rawC.cvLink ? String(rawC.cvLink) : '',
            screenedAt: rawC.screenedAt || rawC.createdAt || '',
            decision: rawC.decision,
          });
        }

        setCandidates(clientCandidates);

        const loadedOutcomes: RoundOutcomeRecord[] = (
          Array.isArray(pipeRes?.outcomes) ? pipeRes.outcomes : []
        )
          .filter((o: any) => o?.candidateId && seenCandIds.has(String(o.candidateId)))
          .map((o: any) => ({
            candidateId: String(o.candidateId),
            requisitionId: o.requisitionId ? String(o.requisitionId) : undefined,
            round: String(o.round || ''),
            outcome:
              String(o.finalRecommendation || o.outcome || '').toLowerCase() === 'fail'
                ? 'Fail'
                : 'Pass',
            reason: o.comments || o.feedback || '',
          }));
        setOutcomes(loadedOutcomes);
        hasLoadedOnceRef.current = true;
      } catch (err: any) {
        if (seq === loadSeqRef.current && !hasLoadedOnceRef.current) {
          setError(err?.message || 'Failed to load common client pipeline.');
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [clientName, jobLookup, token]
  );

  useEffect(() => {
    if (!authLoading) {
      void loadCommonPipeline();
    }
    const onSync = () => {
      if (Date.now() - lastSelfSyncAtRef.current < 1500) return;
      void loadCommonPipeline({ silent: true });
    };
    window.addEventListener('tasknera_pipeline_sync', onSync);
    window.addEventListener('tasknera_portal_sync', onSync);
    return () => {
      window.removeEventListener('tasknera_pipeline_sync', onSync);
      window.removeEventListener('tasknera_portal_sync', onSync);
    };
  }, [authLoading, loadCommonPipeline]);

  useEffect(() => {
    const closeMenu = () => setOpenMenuId(null);
    window.addEventListener('click', closeMenu);
    return () => window.removeEventListener('click', closeMenu);
  }, []);

  const commitStageMove = async (
    candidate: BoardCandidate,
    nextStage: JobPipelineStage,
    roleOverride?: {
      requisitionId?: string;
      requisitionTitle?: string;
      role?: string;
      clientName?: string;
      reassignFromPreviousJob?: boolean;
    }
  ) => {
    if (!canManageStages) {
      onNotify('Only admins can move candidates across pipeline stages.');
      return;
    }

    const activeToken =
      token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!activeToken) return;

    const targetReqId = roleOverride?.requisitionId || candidate.requisitionId;
    const targetReqTitle = roleOverride?.requisitionTitle || candidate.requisitionTitle;
    const targetRole = roleOverride?.role || candidate.role || targetReqTitle;
    const targetClient = roleOverride?.clientName || candidate.clientName || clientName;
    const isDifferentJob = targetReqId !== candidate.requisitionId;
    const shouldReassign = roleOverride?.reassignFromPreviousJob !== false && isDifferentJob;

    const movedToAnotherClient =
      Boolean(roleOverride?.clientName) &&
      roleOverride!.clientName!.toLowerCase().trim() !== clientName.toLowerCase().trim() &&
      !jobLookup.byId.has(String(targetReqId).toLowerCase());

    const prevCandidates = candidates;
    const nextCardKey = `${candidate.id}::${targetReqId}`;
    setCandidates((prev) => {
      if (movedToAnotherClient) {
        return prev.filter((c) => c.cardKey !== candidate.cardKey);
      }
      if (isDifferentJob && !shouldReassign) {
        const existsTarget = prev.some((c) => c.cardKey === nextCardKey);
        if (existsTarget) {
          return prev.map((c) =>
            c.cardKey === nextCardKey
              ? {
                  ...c,
                  stage: nextStage,
                  requisitionId: targetReqId,
                  requisitionTitle: targetReqTitle,
                  role: targetRole,
                  clientName: targetClient,
                }
              : c
          );
        }
        return [
          {
            ...candidate,
            cardKey: nextCardKey,
            stage: nextStage,
            requisitionId: targetReqId,
            requisitionTitle: targetReqTitle,
            role: targetRole,
            clientName: targetClient,
          },
          ...prev,
        ];
      }

      const withoutDuplicateTarget = isDifferentJob
        ? prev.filter((c) => c.cardKey !== nextCardKey)
        : prev;

      return withoutDuplicateTarget.map((c) =>
        c.cardKey === candidate.cardKey
          ? {
              ...c,
              cardKey: nextCardKey,
              stage: nextStage,
              requisitionId: targetReqId,
              requisitionTitle: targetReqTitle,
              role: targetRole,
              clientName: targetClient,
            }
          : c
      );
    });

    try {
      await fetchApi(
        '/pipeline/stage',
        {
          method: 'POST',
          body: JSON.stringify({
            candidateId: candidate.id,
            previousRequisitionId: candidate.requisitionId,
            reassignFromPreviousJob: shouldReassign,
            requisitionId: targetReqId,
            requisitionTitle: targetReqTitle,
            role: targetRole,
            clientName: targetClient,
            stage: nextStage,
          }),
        },
        activeToken
      );
      onNotify(
        movedToAnotherClient
          ? `Shortlisted ${candidate.name} for "${targetReqTitle}"`
          : isDifferentJob
            ? `Moved ${candidate.name} to ${nextStage} for "${targetReqTitle}"`
            : `Moved ${candidate.name} to ${nextStage}`
      );
      if (typeof window !== 'undefined') {
        lastSelfSyncAtRef.current = Date.now();
        window.dispatchEvent(new CustomEvent('tasknera_pipeline_sync'));
        window.dispatchEvent(new CustomEvent('tasknera_portal_sync'));
      }
    } catch (err: any) {
      setCandidates(prevCandidates);
      onNotify(err?.message || 'Failed to save stage update.');
    }
  };

  const requestStageTransition = (candidate: BoardCandidate, targetStage: JobPipelineStage) => {
    setOpenMenuId(null);
    if (!canManageStages) {
      onNotify('Only admins can move candidates across pipeline stages.');
      return;
    }
    if (candidate.stage === targetStage) return;

    if (candidate.stage === 'Screened' && targetStage === 'Shortlisted') {
      setShortlistTarget(candidate);
      setShortlistMode('same');
      setShortlistJobId('');
      setShortlistError('');
      return;
    }

    if (targetStage === 'Round 1' && clientJobs.length > 0) {
      const matchedCurrent = clientJobs.find(
        (j) => j.id.toLowerCase() === String(candidate.requisitionId || '').toLowerCase()
      );
      setRound1Target(candidate);
      setRound1JobId(matchedCurrent?.id || clientJobs[0]?.id || '');
      setRound1KeepPrevious(false);
      setRound1Error('');
      return;
    }

    void commitStageMove(candidate, targetStage);
  };

  const handleConfirmRound1 = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!round1Target) return;

    const pickedJob = clientJobs.find((j) => j.id === round1JobId);
    if (!pickedJob) {
      setRound1Error(`Please choose a JD linked to ${clientName}.`);
      return;
    }

    const target = round1Target;
    const isSameJob = pickedJob.id === target.requisitionId;
    setRound1Target(null);
    void commitStageMove(target, 'Round 1', {
      requisitionId: pickedJob.id,
      requisitionTitle: pickedJob.position,
      role: isSameJob ? target.role || pickedJob.position : pickedJob.position,
      clientName,
      reassignFromPreviousJob: !isSameJob && !round1KeepPrevious,
    });
  };

  const handleConfirmShortlist = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!shortlistTarget) return;

    if (shortlistMode === 'same') {
      const target = shortlistTarget;
      setShortlistTarget(null);
      void commitStageMove(target, 'Shortlisted', {
        requisitionId: target.requisitionId,
        requisitionTitle: target.requisitionTitle,
        role: target.role || target.requisitionTitle,
        clientName: target.clientName || clientName,
      });
      return;
    }

    const picked = shortlistOptions.find((r) => r.id === shortlistJobId);
    if (!picked) {
      setShortlistError('Please select a job opening from the list.');
      return;
    }

    const target = shortlistTarget;
    setShortlistTarget(null);
    void commitStageMove(target, 'Shortlisted', {
      requisitionId: picked.id,
      requisitionTitle: picked.label,
      role: picked.label,
      clientName: picked.client || clientName,
    });
  };

  const handleConfirmRoundOutcome = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!feedbackTarget) return;

    if (feedbackResult === 'Fail' && !feedbackReason.trim()) {
      setFeedbackError('Please provide the reason for failing this round.');
      return;
    }

    const activeToken =
      token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    const roundName = feedbackTarget.stage;
    const candidateRef = feedbackTarget;
    const currentRoundIdx = PIPELINE_STAGES.findIndex((s) => s.key === roundName);
    const nextAfterPass: JobPipelineStage | null =
      currentRoundIdx >= 0 && currentRoundIdx < PIPELINE_STAGES.length - 1
        ? PIPELINE_STAGES[currentRoundIdx + 1].key
        : roundName.startsWith('Round')
        ? 'Selected'
        : null;

    const newOutcome: RoundOutcomeRecord = {
      candidateId: candidateRef.id,
      requisitionId: candidateRef.requisitionId,
      round: roundName,
      outcome: feedbackResult,
      reason: feedbackReason.trim(),
    };

    const prevOutcomes = outcomes;
    setOutcomes((prev) => [
      newOutcome,
      ...prev.filter(
        (o) =>
          !(
            o.candidateId === candidateRef.id &&
            o.round === roundName &&
            (!o.requisitionId || o.requisitionId === candidateRef.requisitionId)
          )
      ),
    ]);
    setFeedbackTarget(null);
    setFeedbackReason('');
    setFeedbackError('');

    if (activeToken) {
      try {
        await fetchApi(
          '/pipeline/outcome',
          {
            method: 'POST',
            body: JSON.stringify({
              id: `${candidateRef.id}-${candidateRef.requisitionId}-${roundName}`,
              candidateId: candidateRef.id,
              candidateName: candidateRef.name,
              requisitionId: candidateRef.requisitionId,
              role: candidateRef.role || candidateRef.requisitionTitle,
              round: roundName,
              finalRecommendation: feedbackResult,
              outcome: feedbackResult,
              comments: newOutcome.reason,
              failureReason: feedbackResult === 'Fail' ? newOutcome.reason : '',
              interviewer: user?.name || user?.email || 'Admin',
              submittedAt: new Date().toISOString(),
            }),
          },
          activeToken
        );
      } catch (err: any) {
        setOutcomes(prevOutcomes);
        onNotify(err?.message || `Failed to save ${roundName} result. Please retry.`);
        return;
      }
    }

    if (feedbackResult === 'Pass' && nextAfterPass && canManageStages) {
      await commitStageMove(candidateRef, nextAfterPass);
    } else {
      onNotify(`Recorded ${feedbackResult} feedback for ${candidateRef.name} (${roundName})`);
    }
  };

  const handleDownloadCv = async (candidate: BoardCandidate) => {
    const activeToken =
      token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!activeToken) return;

    setBusyCvId(candidate.id);
    setOpenMenuId(null);
    try {
      const primaryBase = getResolvedBackendUrl();
      const encodedId = encodeURIComponent(candidate.id);
      const headers: HeadersInit = { Authorization: `Bearer ${activeToken}` };
      let res = await fetch(`${primaryBase}/candidates/${encodedId}/cv?download=1`, {
        headers,
        cache: 'no-store',
      }).catch(() => null);
      if (!res || (primaryBase !== '/api' && (res.status === 404 || res.status >= 502))) {
        res = await fetch(`/api/candidates/${encodedId}/cv?download=1`, {
          headers,
          cache: 'no-store',
        });
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error || 'Original CV file is not stored on the server.');
      }
      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') || '';
      const utfMatch = disp.match(/filename\*=UTF-8''([^;\n]+)/i);
      const plainMatch = disp.match(/filename="([^"]+)"/i);
      const fileName =
        (utfMatch?.[1] ? decodeURIComponent(utfMatch[1]) : '') ||
        plainMatch?.[1] ||
        res.headers.get('x-candidate-file-name') ||
        candidate.cvLink ||
        `${candidate.name.replace(/\s+/g, '_')}_CV.pdf`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err: any) {
      onNotify(err?.message || 'Unable to download candidate CV.');
    } finally {
      setBusyCvId(null);
    }
  };

  const shortlistOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ id: string; label: string; client?: string }> = [];
    for (const j of clientJobs) {
      if (!seen.has(j.id)) {
        seen.add(j.id);
        list.push({ id: j.id, label: j.position, client: clientName });
      }
    }
    for (const r of allRequisitions) {
      if (!seen.has(r.id)) {
        seen.add(r.id);
        list.push(r);
      }
    }
    return list;
  }, [allRequisitions, clientJobs, clientName]);

  const countsByJob = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of candidates) {
      map.set(c.requisitionId, (map.get(c.requisitionId) || 0) + 1);
    }
    return map;
  }, [candidates]);

  const filteredCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return candidates.filter((c) => {
      if (selectedJobFilter !== 'ALL' && c.requisitionId !== selectedJobFilter) return false;
      if (!q) return true;
      const hay = [c.name, c.role, c.requisitionTitle, c.emailId, c.recruiterName, c.totalWorkExperience]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [candidates, searchQuery, selectedJobFilter]);

  return (
    <div className="space-y-4">
      {/* Header & Controls */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-extrabold text-slate-900">
              Common Hiring Pipeline — {clientName}
            </h2>
            <span className="px-2.5 py-0.5 rounded-full bg-blue-50 text-[#3563E9] border border-blue-200 text-[11px] font-bold">
              {filteredCandidates.length} Candidate{filteredCandidates.length === 1 ? '' : 's'}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Unified stage pipeline across all {clientJobs.length} job{clientJobs.length === 1 ? '' : 's'} linked to {clientName}. Filter by a specific JD or manage all JDs in one view.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <select
            value={selectedJobFilter}
            onChange={(e) => setSelectedJobFilter(e.target.value)}
            aria-label="Filter pipeline by job description"
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white text-xs font-bold text-slate-700 outline-none focus:border-[#3563E9] max-w-[260px]"
          >
            <option value="ALL">All JDs ({candidates.length})</option>
            {clientJobs.map((j) => (
              <option key={j.id} value={j.id}>
                {j.jobCode ? `${j.jobCode} · ` : ''}
                {j.position} ({countsByJob.get(j.id) || 0})
              </option>
            ))}
          </select>

          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search candidate, JD, recruiter..."
            className="w-full sm:w-56 px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white text-xs outline-none focus:border-[#3563E9]"
          />

          <button
            type="button"
            onClick={() => void loadCommonPipeline({ silent: true })}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
          >
            ↻ Refresh
          </button>
        </div>
      </div>

      {/* Kanban Board */}
      {isLoading ? (
        <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center text-xs font-semibold text-slate-500">
          Loading common hiring pipeline across client JDs...
        </div>
      ) : error ? (
        <div className="bg-rose-50 border border-rose-200 rounded-2xl p-6 text-center text-xs font-semibold text-rose-700">
          {error}
        </div>
      ) : (
        <div className="overflow-x-auto pb-4">
          <div className="grid grid-flow-col auto-cols-[minmax(285px,1fr)] gap-4 min-w-[1400px]">
            {PIPELINE_STAGES.map((col, colIndex) => {
              const colCandidates = filteredCandidates.filter((c) => c.stage === col.key);
              const isRoundStage =
                col.key === 'Round 1' || col.key === 'Round 2' || col.key === 'Round 3';
              const isDragTarget = dragOverStage === col.key;

              return (
                <section
                  key={col.key}
                  onDragOver={(e) => {
                    if (!canManageStages) return;
                    e.preventDefault();
                    setDragOverStage(col.key);
                  }}
                  onDragLeave={() => {
                    if (dragOverStage === col.key) setDragOverStage(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOverStage(null);
                    if (!canManageStages || !draggedCandidateId) return;
                    const dragged = candidates.find((c) => c.cardKey === draggedCandidateId);
                    setDraggedCandidateId(null);
                    if (dragged) requestStageTransition(dragged, col.key);
                  }}
                  className={`flex flex-col rounded-2xl border bg-[#F8FAFC] transition ${
                    isDragTarget
                      ? 'border-[#3563E9] ring-2 ring-[#3563E9]/20'
                      : 'border-[#EAECF0]'
                  }`}
                >
                  <div className={`rounded-t-2xl px-4 py-3.5 ${col.headerBg}`}>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className={`text-sm font-extrabold ${col.titleColor}`}>{col.title}</h3>
                        <p className={`mt-1 text-[11px] leading-snug line-clamp-2 ${col.descColor}`}>
                          {col.description}
                        </p>
                      </div>
                      <span
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-extrabold shrink-0 ${col.badgeBg}`}
                      >
                        {colCandidates.length}
                      </span>
                    </div>
                  </div>

                  <div className="p-3 space-y-2.5 min-h-[280px]">
                    {colCandidates.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-slate-300/80 bg-white/50 py-8 px-3 text-center text-[11px] font-medium text-slate-400">
                        No candidates in {col.title}
                      </div>
                    ) : (
                      colCandidates.map((cand) => {
                        const roundOutcome = isRoundStage
                          ? outcomes.find(
                              (o) =>
                                o.candidateId === cand.id &&
                                o.round === col.key &&
                                (!o.requisitionId || o.requisitionId === cand.requisitionId)
                            )
                          : null;
                        const prevStage = colIndex > 0 ? PIPELINE_STAGES[colIndex - 1].key : null;
                        const nextStage =
                          colIndex < PIPELINE_STAGES.length - 1
                            ? PIPELINE_STAGES[colIndex + 1].key
                            : null;
                        const matchedJobSummary = jobLookup.byId.get(
                          String(cand.requisitionId || '').toLowerCase()
                        );

                        return (
                          <div
                            key={cand.cardKey}
                            draggable={canManageStages}
                            onDragStart={() => setDraggedCandidateId(cand.cardKey)}
                            onDragEnd={() => {
                              setDraggedCandidateId(null);
                              setDragOverStage(null);
                            }}
                            onClick={() => router.push(`/candidates/${encodeURIComponent(cand.id)}`)}
                            title={`Open ${cand.name}'s profile`}
                            className={`group relative rounded-xl bg-white border border-slate-200/90 px-3.5 py-3 shadow-2xs hover:border-[#3563E9]/50 hover:shadow-sm transition cursor-pointer ${
                              canManageStages ? 'active:cursor-grabbing' : ''
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="text-[13px] font-bold text-[#101828] group-hover:text-[#3563E9] transition-colors truncate">
                                  {cand.name}
                                </div>

                                {/* JD Indicator Pill */}
                                <Link
                                  href={`/clients/${encodeURIComponent(clientId)}/jobs/${encodeURIComponent(cand.requisitionId)}`}
                                  onClick={(e) => e.stopPropagation()}
                                  title={`Open ${cand.requisitionTitle} pipeline`}
                                  className="mt-1 inline-flex items-center gap-1 max-w-full rounded-md bg-blue-50 border border-blue-200/80 px-1.5 py-0.5 text-[10px] font-bold text-[#3563E9] hover:bg-blue-100 truncate"
                                >
                                  {matchedJobSummary?.jobCode ? `${matchedJobSummary.jobCode} · ` : ''}
                                  <span className="truncate">{cand.requisitionTitle}</span>
                                </Link>

                                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                                  <span className="inline-flex items-center rounded bg-slate-100 px-1.5 py-0.5 font-bold text-slate-700">
                                    {cand.score}%
                                  </span>
                                  {cand.recruiterName && (
                                    <span className="truncate max-w-[130px]">{cand.recruiterName}</span>
                                  )}
                                </div>
                                {cand.screenedAt && col.key === 'Screened' && (
                                  <div className="mt-1 text-[10px] font-medium text-slate-400">
                                    {new Date(cand.screenedAt).toLocaleString('en-GB', {
                                      day: '2-digit',
                                      month: 'short',
                                      year: 'numeric',
                                      hour: '2-digit',
                                      minute: '2-digit',
                                    })}
                                  </div>
                                )}
                              </div>

                              <div className="relative shrink-0" onClick={(e) => e.stopPropagation()}>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setOpenMenuId((prev) => (prev === cand.cardKey ? null : cand.cardKey))
                                  }
                                  aria-label="Candidate actions"
                                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                                >
                                  <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                                    <path d="M6 10a2 2 0 11-4 0 2 2 0 014 0zM12 10a2 2 0 11-4 0 2 2 0 014 0zM16 12a2 2 0 100-4 2 2 0 000 4z" />
                                  </svg>
                                </button>

                                {openMenuId === cand.cardKey && (
                                  <div className="absolute right-0 top-7 z-[120] w-48 rounded-xl border border-slate-200 bg-white py-1.5 shadow-xl text-xs">
                                    <Link
                                      href={`/candidates/${encodeURIComponent(cand.id)}`}
                                      onClick={() => setOpenMenuId(null)}
                                      className="block w-full px-3 py-1.5 text-left font-semibold text-[#3563E9] hover:bg-blue-50 cursor-pointer"
                                    >
                                      👤 View Candidate Profile
                                    </Link>
                                    <button
                                      type="button"
                                      disabled={busyCvId === cand.id}
                                      onClick={() => handleDownloadCv(cand)}
                                      className="w-full px-3 py-1.5 text-left font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                                    >
                                      {busyCvId === cand.id ? 'Downloading CV...' : '⬇ Download Original CV'}
                                    </button>
                                    {canManageStages && (
                                      <>
                                        <div className="my-1 border-t border-slate-100" />
                                        <div className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                                          Move To Stage
                                        </div>
                                        {PIPELINE_STAGES.filter((s) => s.key !== col.key).map((s) => (
                                          <button
                                            key={s.key}
                                            type="button"
                                            onClick={() => requestStageTransition(cand, s.key)}
                                            className="w-full px-3 py-1.5 text-left font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                                          >
                                            {s.title}
                                          </button>
                                        ))}
                                      </>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>

                            {isRoundStage && (
                              <div
                                className="mt-2.5 pt-2 border-t border-slate-100 flex items-center justify-between gap-2"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {roundOutcome ? (
                                  <span
                                    className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                      roundOutcome.outcome === 'Pass'
                                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                        : 'bg-rose-50 text-rose-700 border border-rose-200'
                                    }`}
                                    title={roundOutcome.reason || ''}
                                  >
                                    {roundOutcome.outcome}
                                    {roundOutcome.reason ? `: ${roundOutcome.reason}` : ''}
                                  </span>
                                ) : (
                                  <span className="text-[10px] font-semibold text-slate-400">
                                    Pending result
                                  </span>
                                )}
                                {canManageStages && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setFeedbackTarget(cand);
                                      setFeedbackResult('Pass');
                                      setFeedbackReason('');
                                      setFeedbackError('');
                                    }}
                                    className="text-[11px] font-bold text-[#3563E9] hover:underline cursor-pointer"
                                  >
                                    Pass / Fail
                                  </button>
                                )}
                              </div>
                            )}

                            {canManageStages && (
                              <div
                                className="mt-2.5 pt-2 border-t border-slate-100 flex items-center justify-between"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  disabled={!prevStage}
                                  onClick={() => prevStage && requestStageTransition(cand, prevStage)}
                                  title={prevStage ? `Move back to ${prevStage}` : 'First stage'}
                                  className="w-7 h-7 rounded-full border border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-30 disabled:cursor-not-allowed flex items-center justify-center text-xs cursor-pointer"
                                >
                                  ←
                                </button>
                                <button
                                  type="button"
                                  disabled={busyCvId === cand.id}
                                  onClick={() => handleDownloadCv(cand)}
                                  className="text-[10px] font-bold text-slate-500 hover:text-[#3563E9] cursor-pointer"
                                >
                                  {busyCvId === cand.id ? 'Loading...' : 'CV'}
                                </button>
                                <button
                                  type="button"
                                  disabled={!nextStage}
                                  onClick={() => nextStage && requestStageTransition(cand, nextStage)}
                                  title={nextStage ? `Move forward to ${nextStage}` : 'Final stage'}
                                  className="w-7 h-7 rounded-full border border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-30 disabled:cursor-not-allowed flex items-center justify-center text-xs cursor-pointer"
                                >
                                  →
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      )}

      {/* Shortlist Modal */}
      {shortlistTarget && (
        <div
          className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/50 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setShortlistTarget(null);
          }}
        >
          <section className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl">
            <span className="inline-flex items-center rounded-full bg-[#EFF4FF] px-2.5 py-0.5 text-[11px] font-bold text-[#3563E9]">
              Move to Shortlisted
            </span>
            <h2 className="mt-2 text-lg font-bold text-[#101828]">
              Shortlist for Same JD or Different JD?
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Choose whether to shortlist{' '}
              <span className="font-semibold text-slate-700">{shortlistTarget.name}</span> under
              this JD or move them to a different role.
            </p>

            <form className="mt-4 space-y-4" onSubmit={handleConfirmShortlist}>
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setShortlistMode('same');
                    setShortlistError('');
                  }}
                  className={`rounded-2xl border p-3.5 text-left transition cursor-pointer ${
                    shortlistMode === 'same'
                      ? 'border-[#3563E9] bg-[#EFF4FF]/70 ring-2 ring-[#3563E9]/15'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <div className="text-xs font-bold text-[#101828]">Same JD</div>
                  <div className="mt-0.5 text-[11px] text-slate-500">Keep current job opening</div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShortlistMode('different');
                    setShortlistError('');
                  }}
                  className={`rounded-2xl border p-3.5 text-left transition cursor-pointer ${
                    shortlistMode === 'different'
                      ? 'border-[#3563E9] bg-[#EFF4FF]/70 ring-2 ring-[#3563E9]/15'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <div className="text-xs font-bold text-[#101828]">Different JD</div>
                  <div className="mt-0.5 text-[11px] text-slate-500">Select another role</div>
                </button>
              </div>

              {shortlistMode === 'same' ? (
                <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Current JD
                  </div>
                  <div className="mt-1 font-bold text-slate-900">
                    {shortlistTarget.requisitionTitle}
                  </div>
                  <div className="mt-0.5 text-slate-500">{clientName}</div>
                </div>
              ) : (
                <label className="block text-xs font-semibold text-slate-700">
                  Select job opening <span className="text-rose-600">*</span>
                  <select
                    required
                    value={shortlistJobId}
                    onChange={(e) => {
                      setShortlistJobId(e.target.value);
                      if (shortlistError) setShortlistError('');
                    }}
                    className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-800 outline-none focus:border-[#3563E9]"
                  >
                    <option value="">Select a job opening...</option>
                    {shortlistOptions.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                        {r.client ? ` — ${r.client}` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {shortlistError && (
                <p className="text-xs font-semibold text-rose-600">{shortlistError}</p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShortlistTarget(null)}
                  className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-[#3563E9] px-5 py-2 text-xs font-bold text-white hover:bg-[#2851D6] cursor-pointer"
                >
                  Shortlist Candidate
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* Move to Round 1 (Choose Client JD) Modal */}
      {round1Target && (
        <div
          className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/50 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setRound1Target(null);
          }}
        >
          <section className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl">
            <span className="inline-flex items-center rounded-full bg-purple-50 px-2.5 py-0.5 text-[11px] font-bold text-purple-700">
              Move to Round 1
            </span>
            <h2 className="mt-2 text-lg font-bold text-[#101828]">
              Select JD for Round 1
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Choose which <span className="font-semibold text-slate-700">{clientName}</span> JD you are moving{' '}
              <span className="font-semibold text-slate-700">{round1Target.name}</span> to Round 1 for.
            </p>

            <form className="mt-4 space-y-4" onSubmit={handleConfirmRound1}>
              <div className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs">
                <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Current Application JD
                </div>
                <div className="mt-1 font-bold text-slate-900">
                  {round1Target.requisitionTitle}
                </div>
              </div>

              <label className="block text-xs font-semibold text-slate-700">
                Target JD ({clientName}) <span className="text-rose-600">*</span>
                <select
                  required
                  value={round1JobId}
                  onChange={(e) => {
                    setRound1JobId(e.target.value);
                    if (round1Error) setRound1Error('');
                  }}
                  className="mt-1.5 w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-800 outline-none focus:border-[#3563E9]"
                >
                  <option value="">Select a JD for {clientName}...</option>
                  {clientJobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.jobCode ? `${j.jobCode} · ` : ''}
                      {j.position}
                      {j.id === round1Target.requisitionId ? ' (Current JD)' : ''}
                    </option>
                  ))}
                </select>
              </label>

              {round1JobId && round1JobId !== round1Target.requisitionId && (
                <label className="flex items-start gap-2.5 rounded-xl border border-blue-200/80 bg-blue-50/70 px-3.5 py-2.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={round1KeepPrevious}
                    onChange={(e) => setRound1KeepPrevious(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 text-[#3563E9] focus:ring-[#3563E9]"
                  />
                  <span>
                    Also keep <span className="font-semibold">{round1Target.requisitionTitle}</span> active in{' '}
                    <span className="font-semibold">{round1Target.stage}</span> (uncheck to transfer cleanly to the selected JD).
                  </span>
                </label>
              )}

              {round1Error && (
                <p className="text-xs font-semibold text-rose-600">{round1Error}</p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRound1Target(null)}
                  className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-[#3563E9] px-5 py-2 text-xs font-bold text-white hover:bg-[#2851D6] cursor-pointer"
                >
                  Move to Round 1
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* Round Pass / Fail Modal */}
      {feedbackTarget && (
        <div
          className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/50 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setFeedbackTarget(null);
          }}
        >
          <section className="w-full max-w-md rounded-3xl bg-white p-6 shadow-2xl">
            <span className="inline-flex items-center rounded-full bg-purple-50 px-2.5 py-0.5 text-[11px] font-bold text-purple-700">
              {feedbackTarget.stage} Evaluation
            </span>
            <h2 className="mt-2 text-lg font-bold text-[#101828]">
              Record {feedbackTarget.stage} Result
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Candidate:{' '}
              <span className="font-semibold text-slate-700">{feedbackTarget.name}</span> (
              {feedbackTarget.requisitionTitle}). Passing moves to the next stage; failing requires
              a reason.
            </p>

            <form className="mt-4 space-y-4" onSubmit={handleConfirmRoundOutcome}>
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setFeedbackResult('Pass');
                    setFeedbackError('');
                  }}
                  className={`rounded-2xl border p-3 text-center text-xs font-bold transition cursor-pointer ${
                    feedbackResult === 'Pass'
                      ? 'border-emerald-500 bg-emerald-50 text-emerald-800 ring-2 ring-emerald-500/15'
                      : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  ✓ Pass
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFeedbackResult('Fail');
                    setFeedbackError('');
                  }}
                  className={`rounded-2xl border p-3 text-center text-xs font-bold transition cursor-pointer ${
                    feedbackResult === 'Fail'
                      ? 'border-rose-500 bg-rose-50 text-rose-800 ring-2 ring-rose-500/15'
                      : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  ✕ Fail
                </button>
              </div>

              {feedbackResult === 'Fail' && (
                <label className="block text-xs font-semibold text-slate-700">
                  Reason for Fail <span className="text-rose-600">*</span>
                  <textarea
                    rows={3}
                    required
                    value={feedbackReason}
                    onChange={(e) => {
                      setFeedbackReason(e.target.value);
                      if (feedbackError) setFeedbackError('');
                    }}
                    placeholder="Enter specific feedback / rejection reason..."
                    className="mt-1.5 w-full rounded-xl border border-slate-200 p-3 text-xs outline-none focus:border-rose-500"
                  />
                </label>
              )}

              {feedbackError && (
                <p className="text-xs font-semibold text-rose-600">{feedbackError}</p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setFeedbackTarget(null)}
                  className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-[#101828] px-5 py-2 text-xs font-bold text-white hover:bg-slate-800 cursor-pointer"
                >
                  {feedbackResult === 'Pass' ? 'Pass & Advance' : 'Save Fail Reason'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
