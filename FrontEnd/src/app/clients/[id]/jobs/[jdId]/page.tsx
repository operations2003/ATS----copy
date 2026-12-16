'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';
import { getResolvedBackendUrl } from '@/lib/backendUrl';
import { downloadOriginalJd, MissingOriginalJdError, uploadOriginalJd } from '@/lib/downloadJdDocument';
import JdRoundToggles, { buildPipelineStagesFromRounds, DEFAULT_ENABLED_ROUNDS } from '@/components/JdRoundToggles';

type JobPipelineStage =
  | 'Screened'
  | 'Shortlisted'
  | 'Round 1'
  | 'Round 2'
  | 'Round 3'
  | 'Selected'
  | 'Joined';

const PIPELINE_STAGES: Array<{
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
    description: 'Shortlisted by admin review for this job opening.',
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

interface BoardCandidate {
  id: string;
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
  round: string;
  outcome: 'Pass' | 'Fail';
  reason?: string;
}

const normalizeBoardStage = (rawStage?: string): JobPipelineStage => {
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
  if (s.includes('round 1') || s.includes('round_1') || s === 'round1' || s === 'recruiter name' || s === 'recruiter screen') return 'Round 1';
  if (s.includes('round 2') || s.includes('round_2') || s === 'round2') return 'Round 2';
  if (s.includes('round 3') || s.includes('round_3') || s === 'round3') return 'Round 3';
  if (s.includes('select') || s === 'offered' || s.includes('offer')) return 'Selected';
  if (s.includes('join') || s.includes('hired')) return 'Joined';
  return 'Screened';
};

const normalizeEnabledRoundsFromJd = (jdObj: any): string[] | null => {
  if (!jdObj || typeof jdObj !== 'object') return null;
  if (Array.isArray(jdObj.enabledRounds)) {
    const allowed = new Set(['Round 1', 'Round 2', 'Round 3']);
    return ['Round 1', 'Round 2', 'Round 3'].filter((r) => jdObj.enabledRounds.some((x: any) => String(x).trim() === r && allowed.has(r)));
  }
  if (Array.isArray(jdObj.pipelineStages)) {
    return ['Round 1', 'Round 2', 'Round 3'].filter((r) => jdObj.pipelineStages.includes(r));
  }
  return null;
};

const resolveDisplayStageForActivePipeline = (
  stage: JobPipelineStage,
  visibleKeys: JobPipelineStage[]
): JobPipelineStage => {
  if (visibleKeys.includes(stage)) return stage;
  const fullOrder = PIPELINE_STAGES.map((s) => s.key);
  const idx = fullOrder.indexOf(stage);
  for (let i = idx - 1; i >= 0; i--) {
    if (visibleKeys.includes(fullOrder[i])) return fullOrder[i];
  }
  return visibleKeys[0] || 'Screened';
};

export default function ClientJobPipelinePage() {
  const params = useParams();
  const router = useRouter();
  const { user, token, isLoading: authLoading } = useAuth();

  const clientId = decodeURIComponent(String(params?.id || '').trim());
  const jdId = decodeURIComponent(String(params?.jdId || '').trim());

  const [clientName, setClientName] = useState<string>('Client');
  const [resolvedPortalId, setResolvedPortalId] = useState<string>(clientId);
  const [jobTitle, setJobTitle] = useState<string>('Job Pipeline');
  const [resolvedJobId, setResolvedJobId] = useState<string>(jdId);
  const [jobMeta, setJobMeta] = useState<{ location?: string; workMode?: string; salary?: string }>({});
  const [enabledRounds, setEnabledRounds] = useState<string[]>([...DEFAULT_ENABLED_ROUNDS]);
  const [roundsModalOpen, setRoundsModalOpen] = useState(false);
  const [draftEnabledRounds, setDraftEnabledRounds] = useState<string[]>([...DEFAULT_ENABLED_ROUNDS]);
  const [savingRounds, setSavingRounds] = useState(false);
  const [requisitions, setRequisitions] = useState<Array<{ id: string; label: string; client?: string }>>([]);

  const [candidates, setCandidates] = useState<BoardCandidate[]>([]);
  const [outcomes, setOutcomes] = useState<RoundOutcomeRecord[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const hasLoadedOnceRef = useRef(false);
  const loadSeqRef = useRef(0);
  const lastSelfSyncAtRef = useRef(0);

  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [draggedCandidateId, setDraggedCandidateId] = useState<string | null>(null);
  const [dragOverStage, setDragOverStage] = useState<JobPipelineStage | null>(null);
  const [busyCvId, setBusyCvId] = useState<string | null>(null);
  const [busyJdDownload, setBusyJdDownload] = useState(false);
  const [missingJdDoc, setMissingJdDoc] = useState(false);
  const [uploadingJdDoc, setUploadingJdDoc] = useState(false);

  // Same JD vs Different JD Shortlist modal
  const [shortlistTarget, setShortlistTarget] = useState<BoardCandidate | null>(null);
  const [shortlistMode, setShortlistMode] = useState<'same' | 'different'>('same');
  const [shortlistJobId, setShortlistJobId] = useState<string>('');
  const [shortlistError, setShortlistError] = useState<string>('');

  // Pass / Fail Modal on Round 1 / 2 / 3
  const [feedbackTarget, setFeedbackTarget] = useState<BoardCandidate | null>(null);
  const [feedbackResult, setFeedbackResult] = useState<'Pass' | 'Fail'>('Pass');
  const [feedbackReason, setFeedbackReason] = useState('');
  const [feedbackError, setFeedbackError] = useState('');

  const [cachedRole, setCachedRole] = useState<string>('');
  const [cachedEmail, setCachedEmail] = useState<string>('');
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

  const notify = useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 3500);
  }, []);

  const loadBoardData = useCallback(async (opts?: { silent?: boolean }) => {
    const activeToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!activeToken || !clientId || !jdId) {
      setIsLoading(false);
      return;
    }

    const seq = ++loadSeqRef.current;
    if (!hasLoadedOnceRef.current && !opts?.silent) {
      setIsLoading(true);
    }
    setError(null);
    try {
      const [portalsRes, pipeRes, jdCandsRes, allJobsRes] = await Promise.all([
        fetchApi<{ clientPortals?: any[] }>('/api/client-portals', { cache: 'no-store' }, activeToken).catch(() => null),
        fetchApi<{
          candidates?: any[];
          requisitions?: Array<{ id: string; label: string; client?: string }>;
          outcomes?: any[];
        }>('/api/pipeline/candidates', { cache: 'no-store' }, activeToken).catch(() => null),
        fetchApi<{ candidates?: any[] }>(
          `/api/client-portals/${encodeURIComponent(clientId)}/jds/${encodeURIComponent(jdId)}/candidates`,
          { cache: 'no-store' },
          activeToken
        ).catch(() => null),
        fetchApi<{ jobs?: any[] }>('/api/jobs', { cache: 'no-store' }, activeToken).catch(() => null),
      ]);

      if (seq !== loadSeqRef.current) return;

      const portals = Array.isArray(portalsRes?.clientPortals) ? portalsRes.clientPortals : [];
      const sysJob = (Array.isArray(allJobsRes?.jobs) ? allJobsRes.jobs : []).find(
        (j: any) => j.id === jdId
      );
      const foundClient =
        portals.find((p) => p.id === clientId) ||
        portals.find((p) =>
          (p.jds || []).some((j: any) => j.id === jdId || j.jobId === jdId)
        ) ||
        (sysJob?.client
          ? portals.find((p) => String(p.clientName || '').toLowerCase().trim() === String(sysJob.client).toLowerCase().trim())
          : undefined);
      const foundJd = foundClient?.jds?.find(
        (j: any) => j.id === jdId || j.jobId === jdId
      );

      const resolvedSysJob =
        sysJob ||
        (Array.isArray(allJobsRes?.jobs) ? allJobsRes.jobs : []).find(
          (j: any) => j.id === foundJd?.jobId
        );

      const targetTitle = foundJd?.title || resolvedSysJob?.position || resolvedSysJob?.title || 'Job Opening';
      const targetClient = foundClient?.clientName || resolvedSysJob?.client || 'Client';
      const targetJobUuid = foundJd?.jobId || resolvedSysJob?.id || jdId;

      setResolvedPortalId(foundClient?.id || clientId);
      setClientName(targetClient);
      setJobTitle(targetTitle);
      setResolvedJobId(targetJobUuid);
      setJobMeta({
        location: foundJd?.location || resolvedSysJob?.location,
        workMode: foundJd?.workMode || foundJd?.mode || resolvedSysJob?.work_mode,
        salary: foundJd?.salary || resolvedSysJob?.salary,
      });

      const resolvedRounds =
        normalizeEnabledRoundsFromJd(foundJd) ??
        normalizeEnabledRoundsFromJd(resolvedSysJob) ??
        normalizeEnabledRoundsFromJd(resolvedSysJob?.normalized_jd) ??
        [...DEFAULT_ENABLED_ROUNDS];
      setEnabledRounds(resolvedRounds);

      const reqList = Array.isArray(pipeRes?.requisitions) ? pipeRes.requisitions : [];
      setRequisitions(reqList);

      const idMatchSet = new Set(
        [jdId, foundJd?.id, foundJd?.jobId, targetJobUuid]
          .filter(Boolean)
          .map((v) => String(v).toLowerCase())
      );
      const titleLower = targetTitle.toLowerCase().trim();

      const pipeCandidates: BoardCandidate[] = [];
      const seenCandIds = new Set<string>();

      for (const rawC of Array.isArray(pipeRes?.candidates) ? pipeRes.candidates : []) {
        if (!rawC?.id) continue;
        const reqId = String(rawC.requisitionId || '').toLowerCase();
        const reqTitle = String(rawC.requisitionTitle || '').toLowerCase().trim();
        const matchesThisJob =
          (reqId && idMatchSet.has(reqId)) ||
          (titleLower && reqTitle === titleLower);

        if (!matchesThisJob) continue;
        if (String(rawC.decision || '').toUpperCase() === 'DO NOT SUBMIT') continue;

        seenCandIds.add(String(rawC.id));
        pipeCandidates.push({
          id: String(rawC.id),
          name: String(rawC.name || 'Candidate'),
          role: String(rawC.role || targetTitle),
          score: Number.isFinite(Number(rawC.score)) ? Math.round(Number(rawC.score)) : 0,
          stage: normalizeBoardStage(rawC.stage),
          requisitionId: String(rawC.requisitionId || targetJobUuid),
          requisitionTitle: String(rawC.requisitionTitle || targetTitle),
          clientName: String(rawC.clientName || targetClient),
          recruiterName: rawC.recruiterName ? String(rawC.recruiterName) : '',
          emailId: rawC.emailId ? String(rawC.emailId) : '',
          phoneNumber: rawC.phoneNumber ? String(rawC.phoneNumber) : '',
          totalWorkExperience: rawC.totalWorkExperience ? String(rawC.totalWorkExperience) : '',
          cvLink: rawC.cvLink ? String(rawC.cvLink) : '',
          screenedAt: rawC.screenedAt || rawC.createdAt || '',
          decision: rawC.decision,
        });
      }

      // Include non-rejected applicants directly submitted on this JD if not already listed
      for (const jc of Array.isArray(jdCandsRes?.candidates) ? jdCandsRes.candidates : []) {
        if (!jc?.id || seenCandIds.has(String(jc.id))) continue;
        if (jc.workflowStatus === 'REJECTED' || jc.workflowStatus === 'NOT_SENT') continue;
        seenCandIds.add(String(jc.id));
        pipeCandidates.push({
          id: String(jc.id),
          name: String(jc.name || 'Candidate'),
          role: targetTitle,
          score: Number.isFinite(Number(jc.atsScore)) ? Math.round(Number(jc.atsScore)) : 0,
          stage: normalizeBoardStage(
            jc.currentStage || jc.stage || (jc.workflowStatus === 'SELECTED' ? 'Selected' : 'Screened')
          ),
          requisitionId: targetJobUuid,
          requisitionTitle: targetTitle,
          clientName: targetClient,
          recruiterName: jc.uploadedBy?.name || jc.uploadedBy?.email || '',
          emailId: jc.email || '',
          phoneNumber: jc.phone || '',
          totalWorkExperience: jc.totalExperience || '',
          cvLink: jc.fileName || '',
          screenedAt: jc.uploadedAt || '',
          decision: 'SUBMIT',
        });
      }

      setCandidates(pipeCandidates);

      const loadedOutcomes: RoundOutcomeRecord[] = (Array.isArray(pipeRes?.outcomes) ? pipeRes.outcomes : [])
        .filter((o: any) => o?.candidateId && seenCandIds.has(String(o.candidateId)))
        .map((o: any) => ({
          candidateId: String(o.candidateId),
          round: String(o.round || ''),
          outcome: String(o.finalRecommendation || o.outcome || '').toLowerCase() === 'fail' ? 'Fail' : 'Pass',
          reason: o.comments || o.feedback || '',
        }));
      setOutcomes(loadedOutcomes);
      hasLoadedOnceRef.current = true;
    } catch (err: any) {
      if (seq === loadSeqRef.current && !hasLoadedOnceRef.current) {
        setError(err?.message || 'Failed to load pipeline board.');
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [clientId, jdId, token]);

  useEffect(() => {
    if (!authLoading) {
      void loadBoardData();
    }
    const onSync = () => {
      if (Date.now() - lastSelfSyncAtRef.current < 1500) return;
      void loadBoardData({ silent: true });
    };
    window.addEventListener('tasknera_pipeline_sync', onSync);
    window.addEventListener('tasknera_portal_sync', onSync);
    return () => {
      window.removeEventListener('tasknera_pipeline_sync', onSync);
      window.removeEventListener('tasknera_portal_sync', onSync);
    };
  }, [authLoading, loadBoardData]);

  useEffect(() => {
    const closeMenu = () => setOpenMenuId(null);
    window.addEventListener('click', closeMenu);
    return () => window.removeEventListener('click', closeMenu);
  }, []);

  const commitStageMove = async (
    candidate: BoardCandidate,
    nextStage: JobPipelineStage,
    roleOverride?: { requisitionId?: string; requisitionTitle?: string; role?: string; clientName?: string }
  ) => {
    if (!canManageStages) {
      notify('Only admins can move candidates across pipeline stages.');
      return;
    }

    const activeToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!activeToken) return;

    const targetReqId = roleOverride?.requisitionId || candidate.requisitionId || resolvedJobId;
    const targetReqTitle = roleOverride?.requisitionTitle || candidate.requisitionTitle || jobTitle;
    const targetRole = roleOverride?.role || candidate.role || jobTitle;
    const targetClient = roleOverride?.clientName || candidate.clientName || clientName;

    const movedToAnotherJob =
      Boolean(roleOverride?.requisitionId) &&
      roleOverride?.requisitionId !== candidate.requisitionId &&
      roleOverride?.requisitionId !== resolvedJobId;

    setCandidates((prev) => {
      if (movedToAnotherJob) {
        return prev.filter((c) => c.id !== candidate.id);
      }
      return prev.map((c) =>
        c.id === candidate.id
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
    });

    try {
      await fetchApi(
        '/pipeline/stage',
        {
          method: 'POST',
          body: JSON.stringify({
            candidateId: candidate.id,
            requisitionId: targetReqId,
            requisitionTitle: targetReqTitle,
            role: targetRole,
            clientName: targetClient,
            stage: nextStage,
          }),
        },
        activeToken
      );
      notify(
        movedToAnotherJob
          ? `Shortlisted ${candidate.name} for "${targetReqTitle}"`
          : `Moved ${candidate.name} to ${nextStage}`
      );
      if (typeof window !== 'undefined') {
        lastSelfSyncAtRef.current = Date.now();
        window.dispatchEvent(new CustomEvent('tasknera_pipeline_sync'));
        window.dispatchEvent(new CustomEvent('tasknera_portal_sync'));
      }
    } catch (err: any) {
      notify(err?.message || 'Failed to save stage update.');
      await loadBoardData({ silent: true });
    }
  };

  const requestStageTransition = (candidate: BoardCandidate, targetStage: JobPipelineStage) => {
    setOpenMenuId(null);
    if (!canManageStages) {
      notify('Only admins can move candidates across pipeline stages.');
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

    void commitStageMove(candidate, targetStage);
  };

  const handleConfirmShortlist = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!shortlistTarget) return;

    if (shortlistMode === 'same') {
      const target = shortlistTarget;
      setShortlistTarget(null);
      void commitStageMove(target, 'Shortlisted', {
        requisitionId: target.requisitionId || resolvedJobId,
        requisitionTitle: target.requisitionTitle || jobTitle,
        role: target.role || jobTitle,
        clientName: target.clientName || clientName,
      });
      return;
    }

    const picked = requisitions.find((r) => r.id === shortlistJobId);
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
      clientName: picked.client || target.clientName,
    });
  };

  const handleConfirmRoundOutcome = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!feedbackTarget) return;

    if (feedbackResult === 'Fail' && !feedbackReason.trim()) {
      setFeedbackError('Please provide the reason for failing this round.');
      return;
    }

    const activeToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    const roundName = feedbackTarget.stage;
    const candidateRef = feedbackTarget;
    const currentRoundIdx = visibleStages.findIndex((s) => s.key === roundName);
    const nextAfterPass: JobPipelineStage | null =
      currentRoundIdx >= 0 && currentRoundIdx < visibleStages.length - 1
        ? visibleStages[currentRoundIdx + 1].key
        : roundName.startsWith('Round')
        ? 'Selected'
        : null;

    const newOutcome: RoundOutcomeRecord = {
      candidateId: candidateRef.id,
      round: roundName,
      outcome: feedbackResult,
      reason: feedbackReason.trim(),
    };

    const prevOutcomes = outcomes;
    setOutcomes((prev) => [
      newOutcome,
      ...prev.filter((o) => !(o.candidateId === candidateRef.id && o.round === roundName)),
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
              id: `${candidateRef.id}-${roundName}`,
              candidateId: candidateRef.id,
              candidateName: candidateRef.name,
              requisitionId: candidateRef.requisitionId || resolvedJobId,
              role: candidateRef.role || jobTitle,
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
        notify(err?.message || `Failed to save ${roundName} result. Please retry.`);
        return;
      }
    }

    if (feedbackResult === 'Pass' && nextAfterPass && canManageStages) {
      await commitStageMove(candidateRef, nextAfterPass);
    } else {
      notify(`Recorded ${feedbackResult} feedback for ${candidateRef.name} (${roundName})`);
    }
  };

  const handleDownloadJd = async () => {
    const targetId = resolvedJobId || jdId;
    if (!targetId) return;
    setBusyJdDownload(true);
    setMissingJdDoc(false);
    try {
      const result = await downloadOriginalJd(targetId, {
        fallbackFileName: jobTitle,
        token,
      });
      notify(`Downloaded original JD: ${result.fileName}`);
    } catch (err: any) {
      if (err instanceof MissingOriginalJdError) {
        setMissingJdDoc(true);
      }
      notify(err?.message || 'Original uploaded JD file is not available yet.');
    } finally {
      setBusyJdDownload(false);
    }
  };

  const handleAttachMissingJd = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const targetId = resolvedJobId || jdId;
    if (!file || !targetId) return;
    setUploadingJdDoc(true);
    try {
      const uploaded = await uploadOriginalJd(targetId, file, token);
      setMissingJdDoc(false);
      notify(`Original JD attached: ${uploaded.fileName}`);
    } catch (err: any) {
      notify(err?.message || 'Could not attach original JD file.');
    } finally {
      setUploadingJdDoc(false);
    }
  };

  const handleDownloadCv = async (candidate: BoardCandidate) => {
    const activeToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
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
      notify(err?.message || 'Unable to download candidate CV.');
    } finally {
      setBusyCvId(null);
    }
  };

  const visibleStages = useMemo(() => {
    const activeSet = new Set<string>(buildPipelineStagesFromRounds(enabledRounds));
    return PIPELINE_STAGES.filter((s) => activeSet.has(s.key));
  }, [enabledRounds]);

  const visibleStageKeys = useMemo(
    () => visibleStages.map((s) => s.key),
    [visibleStages]
  );

  const handleSaveRoundsConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    const activeToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!activeToken) return;
    setSavingRounds(true);
    try {
      const targetPortal = resolvedPortalId || clientId;
      const targetJd = resolvedJobId || jdId;
      await fetchApi(
        `/api/client-portals/${encodeURIComponent(targetPortal)}/jds/${encodeURIComponent(targetJd)}/pipeline-stages`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            enabledRounds: draftEnabledRounds,
            pipelineStages: buildPipelineStagesFromRounds(draftEnabledRounds),
          }),
        },
        activeToken
      );
      setEnabledRounds(draftEnabledRounds);
      setRoundsModalOpen(false);
      notify(`Updated active pipeline rounds (${draftEnabledRounds.length > 0 ? draftEnabledRounds.join(', ') : 'No Interview Rounds'})`);
      if (typeof window !== 'undefined') {
        lastSelfSyncAtRef.current = Date.now();
        window.dispatchEvent(new CustomEvent('tasknera_portal_sync'));
      }
    } catch (err: any) {
      notify(err?.message || 'Failed to update pipeline rounds.');
    } finally {
      setSavingRounds(false);
    }
  };

  const filteredCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter((c) => {
      const hay = [c.name, c.role, c.emailId, c.recruiterName, c.totalWorkExperience]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [candidates, searchQuery]);

  return (
    <div className="min-h-screen bg-[#F5F7FA] flex flex-col font-sans">
      <Header />

      <main className="flex-1 w-full max-w-[1600px] mx-auto px-4 sm:px-6 lg:px-8 pt-24 pb-12">
        {/* Toast */}
        {toastMsg && (
          <div className="fixed bottom-6 right-6 z-[350] rounded-2xl bg-slate-900 text-white px-4 py-3 text-xs font-bold shadow-xl">
            {toastMsg}
          </div>
        )}

        {/* Breadcrumbs & Actions */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href={`/clients/${encodeURIComponent(clientId)}`}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 shadow-2xs"
            >
              ← Back to Jobs
            </Link>
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-500">
              <Link href="/clients" className="hover:text-[#3563E9] transition-colors">
                Clients
              </Link>
              <span>/</span>
              <Link
                href={`/clients/${encodeURIComponent(clientId)}`}
                className="hover:text-[#3563E9] transition-colors"
              >
                {clientName}
              </Link>
              <span>/</span>
              <span className="text-slate-900 font-bold">{jobTitle}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busyJdDownload}
              onClick={handleDownloadJd}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-800 shadow-2xs disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5"
              title="Download Original Uploaded JD"
            >
              <span>↓</span>
              <span>{busyJdDownload ? 'Downloading JD...' : 'Download JD'}</span>
            </button>
            {missingJdDoc && (
              <label className="px-3.5 py-2 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-xs font-bold text-amber-800 shadow-2xs cursor-pointer inline-flex items-center gap-1.5">
                <input
                  type="file"
                  accept=".pdf,.doc,.docx,.txt,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
                  className="hidden"
                  disabled={uploadingJdDoc}
                  onChange={handleAttachMissingJd}
                />
                <span>{uploadingJdDoc ? 'Uploading JD...' : 'Attach Original JD'}</span>
              </label>
            )}
            {canManageStages && (
              <button
                type="button"
                onClick={() => {
                  setDraftEnabledRounds([...enabledRounds]);
                  setRoundsModalOpen(true);
                }}
                className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 shadow-2xs cursor-pointer inline-flex items-center gap-1.5"
              >
                <span>⚙</span>
                <span>Rounds ({enabledRounds.length}/3 ON)</span>
              </button>
            )}
            <Link
              href={`/jobs/${encodeURIComponent(resolvedJobId)}/candidates`}
              className="px-3.5 py-2 rounded-xl bg-[#101828] hover:bg-slate-800 text-white text-xs font-bold shadow-2xs"
            >
              AI Evaluation &amp; CVs →
            </Link>
            <button
              type="button"
              onClick={() => void loadBoardData({ silent: true })}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 shadow-2xs cursor-pointer"
            >
              ↻ Refresh
            </button>
          </div>
        </div>

        {/* Job Pipeline Header */}
        <div className="bg-white border border-[#EAECF0] rounded-3xl p-5 sm:p-6 shadow-2xs mb-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center rounded-full bg-[#EFF4FF] px-2.5 py-0.5 text-[11px] font-bold text-[#3563E9]">
                {clientName}
              </span>
              {jobMeta.location && (
                <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                  {jobMeta.location}
                </span>
              )}
              {jobMeta.workMode && (
                <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600">
                  {jobMeta.workMode}
                </span>
              )}
            </div>
            <h1 className="text-2xl font-black text-[#101828] tracking-tight mt-1.5">
              {jobTitle} — Hiring Pipeline
            </h1>
            <p className="text-xs text-slate-500 mt-1">
              {canManageStages
                ? `Drag cards or use card actions to move candidates across ${visibleStages.map((s) => s.title).join(', ')}.`
                : 'Read-only pipeline view for recruiters. Only administrators can advance candidates across stages.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search candidate in pipeline..."
              className="w-full sm:w-64 px-3.5 py-2 text-xs rounded-xl border border-slate-200 bg-slate-50/50 focus:bg-white focus:border-[#3563E9] focus:ring-2 focus:ring-[#3563E9]/15 outline-none"
            />
            <div className="rounded-xl bg-slate-100 px-3.5 py-2 text-xs font-extrabold text-slate-800">
              {filteredCandidates.length} Candidate{filteredCandidates.length === 1 ? '' : 's'}
            </div>
          </div>
        </div>

        {error && (
          <div className="mb-6 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-700">
            {error}
          </div>
        )}

        {/* Kanban Pipeline Board */}
        {isLoading ? (
          <div className="bg-white rounded-3xl border border-[#EAECF0] p-12 text-center text-sm text-slate-500">
            Loading job pipeline stages...
          </div>
        ) : (
          <div className="overflow-x-auto pb-4">
            <div className="flex gap-4 min-w-max items-start">
              {visibleStages.map((col, colIndex) => {
                const colCandidates = filteredCandidates.filter(
                  (c) => resolveDisplayStageForActivePipeline(c.stage, visibleStageKeys) === col.key
                );
                const isRoundStage = col.key === 'Round 1' || col.key === 'Round 2' || col.key === 'Round 3';
                const isDropTarget = dragOverStage === col.key;

                return (
                  <section
                    key={col.key}
                    onDragOver={(e) => {
                      if (!canManageStages || !draggedCandidateId) return;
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
                      const dragged = candidates.find((c) => c.id === draggedCandidateId);
                      setDraggedCandidateId(null);
                      if (dragged) {
                        requestStageTransition(dragged, col.key);
                      }
                    }}
                    className={`w-[268px] shrink-0 rounded-2xl bg-[#F4F6F9] border transition-all ${
                      isDropTarget
                        ? 'border-[#3563E9] ring-2 ring-[#3563E9]/20'
                        : 'border-slate-200/85'
                    }`}
                  >
                    {/* Colored Column Header (matching shared reference image) */}
                    <div className={`rounded-t-2xl px-4 py-3.5 ${col.headerBg}`}>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h2 className={`text-[15px] font-extrabold tracking-tight ${col.titleColor}`}>
                            {col.title}
                          </h2>
                          <p className={`mt-1 text-[11px] leading-snug line-clamp-2 ${col.descColor}`}>
                            {col.description}
                          </p>
                        </div>
                        <span
                          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-extrabold shrink-0 ${col.badgeBg}`}
                        >
                          <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
                            <path d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z" />
                          </svg>
                          {colCandidates.length}
                        </span>
                      </div>
                    </div>

                    {/* Cards Stack */}
                    <div className="p-3 space-y-2.5 min-h-[280px]">
                      {colCandidates.length === 0 ? (
                        <div className="rounded-xl border border-dashed border-slate-300/80 bg-white/50 py-8 px-3 text-center text-[11px] font-medium text-slate-400">
                          No candidates in {col.title}
                        </div>
                      ) : (
                        colCandidates.map((cand) => {
                          const roundOutcome = isRoundStage
                            ? outcomes.find((o) => o.candidateId === cand.id && o.round === col.key)
                            : null;
                          const prevStage = colIndex > 0 ? visibleStages[colIndex - 1].key : null;
                          const nextStage =
                            colIndex < visibleStages.length - 1 ? visibleStages[colIndex + 1].key : null;

                          return (
                            <div
                              key={cand.id}
                              draggable={canManageStages}
                              onDragStart={() => setDraggedCandidateId(cand.id)}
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
                              {/* Top Row: Name + Context Menu */}
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="text-[13px] font-bold text-[#101828] group-hover:text-[#3563E9] transition-colors truncate">
                                    {cand.name}
                                  </div>
                                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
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

                                <div
                                  className="relative shrink-0"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setOpenMenuId((prev) => (prev === cand.id ? null : cand.id))
                                    }
                                    aria-label="Candidate actions"
                                    className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                                  >
                                    <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                                      <path d="M6 10a2 2 0 11-4 0 2 2 0 014 0zM12 10a2 2 0 11-4 0 2 2 0 014 0zM16 12a2 2 0 100-4 2 2 0 000 4z" />
                                    </svg>
                                  </button>

                                  {openMenuId === cand.id && (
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
                                          {visibleStages.filter((s) => s.key !== col.key).map((s) => (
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

                              {/* Round Outcome Row (Pass / Fail) on Round 1 / Round 2 / Round 3 */}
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

                              {/* Bottom Quick Navigation Arrows (Admin only) */}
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
      </main>

      {/* Same JD vs Different JD Shortlist Modal */}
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
              Choose whether to shortlist <span className="font-semibold text-slate-700">{shortlistTarget.name}</span> under this JD or move them to a different role.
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
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Current JD</div>
                  <div className="mt-1 font-bold text-slate-900">{shortlistTarget.requisitionTitle || jobTitle}</div>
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
                    {requisitions.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}{r.client ? ` — ${r.client}` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {shortlistError && <p className="text-xs font-semibold text-rose-600">{shortlistError}</p>}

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
              Candidate: <span className="font-semibold text-slate-700">{feedbackTarget.name}</span>. Passing moves to the next stage; failing requires a reason.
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

              {feedbackError && <p className="text-xs font-semibold text-rose-600">{feedbackError}</p>}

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

      {/* Configure Rounds ON / OFF Modal */}
      {roundsModalOpen && canManageStages && (
        <div
          className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/50 p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !savingRounds) setRoundsModalOpen(false);
          }}
        >
          <section className="w-full max-w-xl rounded-3xl bg-white p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-base font-extrabold text-[#101828]">Configure Pipeline Rounds</h2>
                <p className="text-xs text-slate-500">
                  Toggle which interview rounds are active for <span className="font-semibold text-slate-700">{jobTitle}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRoundsModalOpen(false)}
                className="text-slate-400 hover:text-slate-700 text-xl px-2 cursor-pointer"
              >
                ×
              </button>
            </div>

            <form onSubmit={handleSaveRoundsConfig} className="space-y-4">
              <JdRoundToggles
                enabledRounds={draftEnabledRounds}
                onChange={setDraftEnabledRounds}
              />

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setRoundsModalOpen(false)}
                  className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingRounds}
                  className="rounded-xl bg-[#3563E9] px-5 py-2 text-xs font-bold text-white hover:bg-[#2851D6] cursor-pointer disabled:opacity-50"
                >
                  {savingRounds ? 'Saving...' : 'Save Pipeline Rounds'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      <Footer />
    </div>
  );
}
