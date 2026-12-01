'use client';

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { getResolvedBackendUrl } from '@/lib/backendUrl';

type WorkflowStatus =
  | 'PENDING_REVIEW'
  | 'SENT_FOR_INTERVIEW'
  | 'NOT_SENT'
  | 'SELECTED'
  | 'REJECTED';

interface SubmissionStats {
  total: number;
  pendingReview: number;
  sentForInterview: number;
  notSent: number;
  selected: number;
  rejected: number;
}

interface ClientJd {
  id: string;
  jobId?: string;
  title: string;
  description?: string;
  location?: string;
  workMode?: string;
  mode?: string;
  salary?: string;
  status?: string;
  createdAt?: string;
  mandatoryRequirementsCount?: number;
  totalRequirementsCount?: number;
  requirements?: any[];
  uploadedBy?: string;
  uploadedByName?: string;
  fileName?: string;
  submissionStats?: SubmissionStats;
}

interface ClientAccount {
  id: string;
  clientName: string;
  targetRole?: string;
  contactName?: string;
  clientEmail?: string;
  clientPhone?: string;
  welcomeNote?: string;
  token: string;
  shareUrl: string;
  createdAt: string;
  jds: ClientJd[];
  summaryStats?: SubmissionStats;
}

interface HiringHistoryEntry {
  id: string;
  status: WorkflowStatus;
  previousStatus?: WorkflowStatus | null;
  interviewRound?: string | null;
  interviewDate?: string | null;
  interviewerName?: string | null;
  feedback?: string | null;
  rejectionReason?: string | null;
  updatedBy?: string | null;
  updatedByRole?: string | null;
  createdAt: string;
}

interface SubmittedCandidate {
  id: string;
  jobId: string;
  name: string;
  email: string;
  phone: string;
  location: string;
  totalExperience: string;
  currentTitle: string;
  currentCompany: string;
  summary: string;
  fileName: string;
  skills: string[];
  atsScore: number;
  matchLevel: string;
  evaluationId?: string | null;
  uploadedBy: {
    id: string;
    name: string;
    email: string;
    role: string;
  };
  uploadedAt: string;
  workflowStatus: WorkflowStatus;
  interviewRound?: string | null;
  interviewDate?: string | null;
  interviewerName?: string | null;
  feedback?: string | null;
  rejectionReason?: string | null;
  decisionUpdatedBy?: string | null;
  decisionUpdatedAt?: string | null;
  hiringHistory: HiringHistoryEntry[];
}

const getClientAvatarGradient = (name: string): string => {
  const n = (name || '').toLowerCase().trim();
  if (n.startsWith('g')) return 'bg-gradient-to-br from-blue-600 to-indigo-700';
  if (n.startsWith('r')) return 'bg-gradient-to-br from-violet-600 to-purple-700';
  if (n.startsWith('a')) return 'bg-gradient-to-br from-emerald-600 to-teal-700';
  if (n.startsWith('h')) return 'bg-gradient-to-br from-amber-500 to-orange-600';
  if (n.startsWith('m') || n.startsWith('s')) return 'bg-gradient-to-br from-rose-500 to-pink-600';
  if (n.startsWith('t') || n.startsWith('d')) return 'bg-gradient-to-br from-cyan-600 to-blue-700';
  return 'bg-gradient-to-br from-slate-800 to-slate-900';
};

const WORKFLOW_STATUS_META: Record<
  WorkflowStatus,
  { label: string; bg: string; dot: string; description: string }
> = {
  PENDING_REVIEW: {
    label: 'Pending Review',
    bg: 'bg-amber-50 text-amber-800 border-amber-200',
    dot: 'bg-amber-500',
    description: 'Submitted by recruiter, awaiting Admin interview decision',
  },
  SENT_FOR_INTERVIEW: {
    label: 'Sent for Interview',
    bg: 'bg-blue-50 text-blue-800 border-blue-200',
    dot: 'bg-blue-500',
    description: 'Approved by Admin for client/technical interview',
  },
  NOT_SENT: {
    label: 'Not Sent',
    bg: 'bg-slate-100 text-slate-700 border-slate-300',
    dot: 'bg-slate-500',
    description: 'Admin chose not to move forward to interview',
  },
  SELECTED: {
    label: 'Selected',
    bg: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    dot: 'bg-emerald-500',
    description: 'Interviewed and selected by Admin',
  },
  REJECTED: {
    label: 'Rejected',
    bg: 'bg-rose-50 text-rose-800 border-rose-200',
    dot: 'bg-rose-500',
    description: 'Rejected after interview evaluation',
  },
};

const EMPTY_STATS: SubmissionStats = {
  total: 0,
  pendingReview: 0,
  sentForInterview: 0,
  notSent: 0,
  selected: 0,
  rejected: 0,
};

export default function ClientsPage() {
  const { user } = useAuth();
  const [cachedRole, setCachedRole] = useState<string | null>(null);
  const [cachedEmail, setCachedEmail] = useState<string | null>(null);
  const [cachedName, setCachedName] = useState<string | null>(null);
  const [cachedUserId, setCachedUserId] = useState<string | null>(null);

  const [clients, setClients] = useState<ClientAccount[]>([]);
  const [isLoadingClients, setIsLoadingClients] = useState(true);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [selectedJdId, setSelectedJdId] = useState<string | null>(null);

  // Candidates for active JD
  const [candidates, setCandidates] = useState<SubmittedCandidate[]>([]);
  const [jdStats, setJdStats] = useState<SubmissionStats>(EMPTY_STATS);
  const [isLoadingCandidates, setIsLoadingCandidates] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'ALL' | WorkflowStatus>('ALL');
  const [uploaderFilter, setUploaderFilter] = useState<'ALL' | 'MINE' | string>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [showFullJdText, setShowFullJdText] = useState(false);

  // Toast notifications
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);
  const showToast = useCallback((msg: string, type: 'success' | 'error' = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 4000);
  }, []);

  // Create / Edit Client Modal (Admin Only)
  const [clientModalOpen, setClientModalOpen] = useState(false);
  const [editingClient, setEditingClient] = useState<ClientAccount | null>(null);
  const [formClientName, setFormClientName] = useState('');
  const [formTargetRole, setFormTargetRole] = useState('');
  const [formContactName, setFormContactName] = useState('');
  const [formClientEmail, setFormClientEmail] = useState('');
  const [formClientPhone, setFormClientPhone] = useState('');
  const [formWelcomeNote, setFormWelcomeNote] = useState('');
  const [formInitialJdFile, setFormInitialJdFile] = useState<File | null>(null);
  const [formInitialJdMeta, setFormInitialJdMeta] = useState<{
    location?: string;
    workMode?: string;
    salary?: string;
    description?: string;
    requirements?: any[];
  } | null>(null);
  const [isParsingInitialJd, setIsParsingInitialJd] = useState(false);
  const [isSavingClient, setIsSavingClient] = useState(false);

  // Delete Client Modal (Admin Only)
  const [deleteClientTarget, setDeleteClientTarget] = useState<ClientAccount | null>(null);
  const [isDeletingClient, setIsDeletingClient] = useState(false);

  // Upload JD Modal (Admin Only)
  const [jdModalOpen, setJdModalOpen] = useState(false);
  const [jdTargetClient, setJdTargetClient] = useState<ClientAccount | null>(null);
  const [jdFile, setJdFile] = useState<File | null>(null);
  const [jdTitle, setJdTitle] = useState('');
  const [jdLocation, setJdLocation] = useState('Remote / Hybrid');
  const [jdMode, setJdMode] = useState<'Remote' | 'Hybrid' | 'Onsite'>('Hybrid');
  const [jdSalary, setJdSalary] = useState('Competitive Market Rate');
  const [jdDescription, setJdDescription] = useState('');
  const [jdParsedReqs, setJdParsedReqs] = useState<any[]>([]);
  const [isParsingJd, setIsParsingJd] = useState(false);
  const [isSavingJd, setIsSavingJd] = useState(false);

  // Delete JD Confirm Modal (Admin Only)
  const [deleteJdTarget, setDeleteJdTarget] = useState<{ client: ClientAccount; jd: ClientJd } | null>(null);
  const [isDeletingJd, setIsDeletingJd] = useState(false);

  // Recruiter CV Upload State
  const cvInputRef = useRef<HTMLInputElement>(null);
  const [isUploadingCvs, setIsUploadingCvs] = useState(false);
  const [uploadProgressMsg, setUploadProgressMsg] = useState<string | null>(null);

  // Admin Decision Modal State
  const [decisionModalOpen, setDecisionModalOpen] = useState(false);
  const [decisionCandidate, setDecisionCandidate] = useState<SubmittedCandidate | null>(null);
  const [decisionStatus, setDecisionStatus] = useState<WorkflowStatus>('SENT_FOR_INTERVIEW');
  const [decisionRound, setDecisionRound] = useState('Round 1 Interview');
  const [decisionDate, setDecisionDate] = useState('');
  const [decisionInterviewer, setDecisionInterviewer] = useState('');
  const [decisionNote, setDecisionNote] = useState('');
  const [isSavingDecision, setIsSavingDecision] = useState(false);

  // Candidate Profile & Timeline Modal
  const [profileModalCandidate, setProfileModalCandidate] = useState<SubmittedCandidate | null>(null);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      setCachedRole(localStorage.getItem('tasknera_role'));
      setCachedEmail(localStorage.getItem('tasknera_email'));
      setCachedName(localStorage.getItem('tasknera_name'));
      setCachedUserId(localStorage.getItem('tasknera_user_id'));

      // One-time cleanup of stale legacy client/JD browser cache
      const RESET_KEY = 'tasknera_clients_v3_reset_done';
      if (!localStorage.getItem(RESET_KEY)) {
        try {
          const keysToRemove: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k) continue;
            if (
              k === 'tasknera_client_portal_shares_v1' ||
              k === 'tasknera_client_shares' ||
              k.startsWith('tasknera_client_jds_') ||
              k.startsWith('tasknera_portal_activities_') ||
              k === 'tasknera_created_jobs' ||
              k === 'tasknera_all_jobs' ||
              k === 'tasknera_candidates_pool' ||
              k.startsWith('tasknera_candidates_')
            ) {
              keysToRemove.push(k);
            }
          }
          keysToRemove.forEach((k) => localStorage.removeItem(k));
          localStorage.setItem(RESET_KEY, 'true');
        } catch {}
      }
    }
  }, []);

  const currentRole = String(user?.role || cachedRole || '').toUpperCase().trim();
  const currentEmail = String(user?.email || cachedEmail || '').toLowerCase().trim();
  const currentUserId = user?.id || cachedUserId || '';
  const isSuperAdmin =
    currentRole === 'SUPER_ADMIN' ||
    currentEmail === 'operations@tasknera.com' ||
    currentEmail === 'admin@gmail.com' ||
    currentEmail === 'demo@gmail.com';
  const isAdmin = isSuperAdmin || currentRole === 'CLIENT_ADMIN' || currentRole === 'ADMIN';
  const currentUserName = String(
    (user as any)?.name || cachedName || currentEmail.split('@')[0] || (isAdmin ? 'Admin' : 'Recruiter')
  ).trim();

  const FALLBACK_STORAGE_KEY = 'tasknera_clients_v3_portals';

  const readLocalPortals = useCallback((): ClientAccount[] => {
    if (typeof window === 'undefined') return [];
    try {
      const raw = localStorage.getItem(FALLBACK_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }, []);

  const writeLocalPortals = useCallback((portals: ClientAccount[]) => {
    if (typeof window === 'undefined') return;
    try {
      localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(portals));
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const readLocalJdCandidates = useCallback((jdId: string): SubmittedCandidate[] => {
    if (typeof window === 'undefined' || !jdId) return [];
    try {
      const raw = localStorage.getItem(`tasknera_jd_candidates_v1_${jdId}`);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }, []);

  const writeLocalJdCandidates = useCallback((jdId: string, list: SubmittedCandidate[]) => {
    if (typeof window === 'undefined' || !jdId) return;
    try {
      localStorage.setItem(`tasknera_jd_candidates_v1_${jdId}`, JSON.stringify(list));
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const computeSubmissionStats = useCallback((list: SubmittedCandidate[]): SubmissionStats => {
    const stats: SubmissionStats = { ...EMPTY_STATS };
    stats.total = list.length;
    for (const c of list) {
      if (c.workflowStatus === 'SENT_FOR_INTERVIEW') stats.sentForInterview += 1;
      else if (c.workflowStatus === 'NOT_SENT') stats.notSent += 1;
      else if (c.workflowStatus === 'SELECTED') stats.selected += 1;
      else if (c.workflowStatus === 'REJECTED') stats.rejected += 1;
      else stats.pendingReview += 1;
    }
    return stats;
  }, []);

  const syncClientJdStatsLocal = useCallback(
    (clientId: string, jdId: string, stats: SubmissionStats) => {
      setClients((prev) => {
        const next = prev.map((client) => {
          if (client.id !== clientId) return client;
          const updatedJds = (client.jds || []).map((jd) =>
            jd.id === jdId || jd.jobId === jdId ? { ...jd, submissionStats: stats } : jd
          );
          const summaryStats: SubmissionStats = { ...EMPTY_STATS };
          for (const jd of updatedJds) {
            const st = jd.submissionStats;
            if (st) {
              summaryStats.total += st.total;
              summaryStats.pendingReview += st.pendingReview;
              summaryStats.sentForInterview += st.sentForInterview;
              summaryStats.notSent += st.notSent;
              summaryStats.selected += st.selected;
              summaryStats.rejected += st.rejected;
            }
          }
          return { ...client, jds: updatedJds, summaryStats };
        });
        writeLocalPortals(next);
        return next;
      });
    },
    [writeLocalPortals]
  );

  const getAuthHeaders = useCallback((): Record<string, string> => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null;
    return token ? { Authorization: `Bearer ${token}` } : {};
  }, []);

  const requestClientApi = useCallback(async (path: string, init?: RequestInit): Promise<Response> => {
    const primaryBase = getResolvedBackendUrl();
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    try {
      const primaryRes = await fetch(`${primaryBase}${normalizedPath}`, init);
      if (primaryBase !== '/api' && (primaryRes.status === 404 || primaryRes.status >= 502)) {
        return fetch(`/api${normalizedPath}`, init);
      }
      return primaryRes;
    } catch (err) {
      if (primaryBase !== '/api') {
        return fetch(`/api${normalizedPath}`, init);
      }
      throw err;
    }
  }, []);

  const fetchClients = useCallback(async () => {
    setIsLoadingClients(true);
    try {
      const res = await requestClientApi('/client-portals', {
        headers: getAuthHeaders(),
        cache: 'no-store',
      });
      if (res.ok) {
        const data = await res.json();
        const serverList: ClientAccount[] = Array.isArray(data.clientPortals) ? data.clientPortals : [];
        let list = serverList;

        if (data.fallback) {
          const localList = readLocalPortals();
          if (localList.length > 0) {
            const byId = new Map<string, ClientAccount>();
            for (const c of serverList) byId.set(c.id, c);
            for (const c of localList) {
              if (!byId.has(c.id)) byId.set(c.id, c);
            }
            list = Array.from(byId.values());
          }
          list = list.map((client) => {
            const summaryStats: SubmissionStats = { ...EMPTY_STATS };
            const hydratedJds = (client.jds || []).map((jd) => {
              const localCands = readLocalJdCandidates(jd.id);
              const stats =
                localCands.length > 0
                  ? computeSubmissionStats(localCands)
                  : jd.submissionStats || { ...EMPTY_STATS };
              summaryStats.total += stats.total;
              summaryStats.pendingReview += stats.pendingReview;
              summaryStats.sentForInterview += stats.sentForInterview;
              summaryStats.notSent += stats.notSent;
              summaryStats.selected += stats.selected;
              summaryStats.rejected += stats.rejected;
              return {
                ...jd,
                jobId: jd.jobId || jd.id,
                submissionStats: stats,
              };
            });
            return {
              ...client,
              jds: hydratedJds,
              summaryStats,
            };
          });
          writeLocalPortals(list);
        } else if (typeof window !== 'undefined') {
          localStorage.removeItem(FALLBACK_STORAGE_KEY);
        }

        setClients(list);

        if (list.length > 0) {
          setSelectedClientId((prev) => {
            if (prev && list.some((c) => c.id === prev)) return prev;
            return list[0].id;
          });
        } else {
          setSelectedClientId(null);
          setSelectedJdId(null);
        }
      }
    } catch (err) {
      console.error('Failed to load clients:', err);
    } finally {
      setIsLoadingClients(false);
    }
  }, [computeSubmissionStats, getAuthHeaders, readLocalJdCandidates, readLocalPortals, requestClientApi, writeLocalPortals]);

  useEffect(() => {
    fetchClients();
  }, [fetchClients]);

  const activeClient = useMemo(
    () => clients.find((c) => c.id === selectedClientId) || null,
    [clients, selectedClientId]
  );

  // Sync active JD when activeClient changes
  useEffect(() => {
    if (!activeClient || !activeClient.jds || activeClient.jds.length === 0) {
      setSelectedJdId(null);
      setCandidates([]);
      setJdStats(EMPTY_STATS);
      return;
    }
    const exists = activeClient.jds.some((j) => j.id === selectedJdId || j.jobId === selectedJdId);
    if (!exists) {
      setSelectedJdId(activeClient.jds[0].id);
    }
  }, [activeClient, selectedJdId]);

  const activeJd = useMemo(() => {
    if (!activeClient?.jds?.length) return null;
    return (
      activeClient.jds.find((j) => j.id === selectedJdId || j.jobId === selectedJdId) ||
      activeClient.jds[0]
    );
  }, [activeClient, selectedJdId]);

  const fetchJdCandidates = useCallback(
    async (clientId: string, jdId: string, overrideJobId?: string): Promise<SubmittedCandidate[]> => {
      setIsLoadingCandidates(true);
      try {
        const res = await requestClientApi(
          `/client-portals/${encodeURIComponent(clientId)}/jds/${encodeURIComponent(jdId)}/candidates`,
          {
            headers: getAuthHeaders(),
            cache: 'no-store',
          }
        );
        let serverList: SubmittedCandidate[] = [];
        let isFallbackResponse = false;
        let serverStats: SubmissionStats | null = null;

        if (res.ok) {
          const data = await res.json();
          serverList = Array.isArray(data.candidates) ? data.candidates : [];
          isFallbackResponse = Boolean(data.fallback);
          serverStats = data.stats || null;
        }

        // Secondary lookup via /jobs/:jobId/candidates if client-portal route returned empty
        if (serverList.length === 0) {
          const lookupJobId = overrideJobId || jdId;
          try {
            const jobRes = await requestClientApi(`/jobs/${encodeURIComponent(lookupJobId)}/candidates`, {
              headers: getAuthHeaders(),
              cache: 'no-store',
            });
            if (jobRes.ok) {
              const jobData = await jobRes.json();
              const jobCands = Array.isArray(jobData.candidates) ? jobData.candidates : [];
              if (jobCands.length > 0) {
                serverList = jobCands.map((c: any) => ({
                  id: c.id,
                  jobId: c.jobId || lookupJobId,
                  name: c.name || 'Candidate',
                  email: c.email || '',
                  phone: c.phone || '',
                  location: c.location || 'Remote',
                  totalExperience: c.totalExperience || c.total_experience || '0 yrs',
                  currentTitle: c.currentTitle || c.current_title || 'Candidate',
                  currentCompany: c.currentCompany || c.current_company || '',
                  summary: c.summary || '',
                  fileName: c.fileName || c.resume_file_url || '',
                  skills: Array.isArray(c.skills) ? c.skills : [],
                  atsScore: Math.round(Number(c.atsScore ?? c.matchScore ?? 0) || 0),
                  matchLevel: c.matchLevel || 'MATCH',
                  evaluationId: c.evaluationId || null,
                  uploadedBy: {
                    id: c.uploadedBy || c.createdBy || '',
                    name: c.uploadedByName || 'Recruiter',
                    email: '',
                    role: 'RECRUITER',
                  },
                  uploadedAt: c.uploadedAt || new Date().toISOString(),
                  workflowStatus: 'PENDING_REVIEW',
                  hiringHistory: [],
                }));
                isFallbackResponse = false;
                serverStats = computeSubmissionStats(serverList);
              }
            }
          } catch {}
        }

        if (isFallbackResponse || serverList.length === 0) {
          const localList = readLocalJdCandidates(jdId);
          const byId = new Map<string, SubmittedCandidate>();
          for (const c of serverList) byId.set(c.id, c);
          for (const c of localList) {
            if (!byId.has(c.id)) byId.set(c.id, c);
          }
          const merged = Array.from(byId.values());
          writeLocalJdCandidates(jdId, merged);
          setCandidates(merged);
          setJdStats(computeSubmissionStats(merged));
          return merged;
        } else {
          if (typeof window !== 'undefined') {
            localStorage.removeItem(`tasknera_jd_candidates_v1_${jdId}`);
          }
          setCandidates(serverList);
          setJdStats(serverStats || computeSubmissionStats(serverList));
          return serverList;
        }
      } catch (err) {
        console.error('Failed to load JD candidates:', err);
        return [];
      } finally {
        setIsLoadingCandidates(false);
      }
    },
    [computeSubmissionStats, getAuthHeaders, readLocalJdCandidates, requestClientApi, writeLocalJdCandidates]
  );

  useEffect(() => {
    if (activeClient && activeJd) {
      fetchJdCandidates(activeClient.id, activeJd.id, activeJd.jobId);
    }
  }, [activeClient?.id, activeJd?.id, activeJd?.jobId, fetchJdCandidates]);

  // Global summary metrics across all clients
  const overallTotals = useMemo(() => {
    const totals = { clients: clients.length, jds: 0, ...EMPTY_STATS };
    for (const c of clients) {
      totals.jds += (c.jds || []).length;
      const st = c.summaryStats;
      if (st) {
        totals.total += st.total;
        totals.pendingReview += st.pendingReview;
        totals.sentForInterview += st.sentForInterview;
        totals.notSent += st.notSent;
        totals.selected += st.selected;
        totals.rejected += st.rejected;
      }
    }
    return totals;
  }, [clients]);

  const isCandidateUploadedByMe = useCallback(
    (c: SubmittedCandidate): boolean => {
      const matchesId = Boolean(currentUserId && currentUserId !== 'cached' && c.uploadedBy?.id === currentUserId);
      const matchesEmail = Boolean(currentEmail && c.uploadedBy?.email?.toLowerCase() === currentEmail);
      const matchesName = Boolean(
        !c.uploadedBy?.email &&
          currentUserName &&
          c.uploadedBy?.name?.toLowerCase().trim() === currentUserName.toLowerCase().trim()
      );
      return matchesId || matchesEmail || matchesName;
    },
    [currentEmail, currentUserId, currentUserName]
  );

  const getCandidateUploaderKey = useCallback((c: SubmittedCandidate): string => {
    const email = (c.uploadedBy?.email || '').toLowerCase().trim();
    const id = (c.uploadedBy?.id || '').trim();
    const name = (c.uploadedBy?.name || 'Recruiter').trim();
    return email || (id && id !== 'local-user' ? id : name.toLowerCase());
  }, []);

  const myUploadedCandidates = useMemo(
    () => candidates.filter((c) => isCandidateUploadedByMe(c)),
    [candidates, isCandidateUploadedByMe]
  );

  const myUploadedStats = useMemo(
    () => computeSubmissionStats(myUploadedCandidates),
    [computeSubmissionStats, myUploadedCandidates]
  );

  const recruiterBreakdown = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        name: string;
        email: string;
        role: string;
        count: number;
        pending: number;
        interview: number;
        selected: number;
        rejected: number;
      }
    >();
    for (const c of candidates) {
      const key = getCandidateUploaderKey(c);
      const name = (c.uploadedBy?.name || c.uploadedBy?.email || 'Recruiter').trim();
      const prev = map.get(key) || {
        key,
        name,
        email: c.uploadedBy?.email || '',
        role: c.uploadedBy?.role || 'RECRUITER',
        count: 0,
        pending: 0,
        interview: 0,
        selected: 0,
        rejected: 0,
      };
      prev.count += 1;
      if (c.workflowStatus === 'SENT_FOR_INTERVIEW') prev.interview += 1;
      else if (c.workflowStatus === 'SELECTED') prev.selected += 1;
      else if (c.workflowStatus === 'REJECTED' || c.workflowStatus === 'NOT_SENT') prev.rejected += 1;
      else prev.pending += 1;
      map.set(key, prev);
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }, [candidates, getCandidateUploaderKey]);

  // Filtered candidates in active JD table
  const filteredCandidates = useMemo(() => {
    return candidates.filter((c) => {
      if (statusFilter !== 'ALL' && c.workflowStatus !== statusFilter) return false;
      if (uploaderFilter === 'MINE' && !isCandidateUploadedByMe(c)) return false;
      if (uploaderFilter !== 'ALL' && uploaderFilter !== 'MINE' && getCandidateUploaderKey(c) !== uploaderFilter) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const hay = [
          c.name,
          c.email,
          c.currentTitle,
          c.currentCompany,
          c.uploadedBy?.name,
          c.uploadedBy?.email,
          ...(c.skills || []),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [candidates, getCandidateUploaderKey, isCandidateUploadedByMe, searchQuery, statusFilter, uploaderFilter]);

  // ── ADMIN: CREATE / EDIT CLIENT ────────────────────────────────────────────
  const openAddClientModal = () => {
    if (!isAdmin) return;
    setEditingClient(null);
    setFormClientName('');
    setFormTargetRole('');
    setFormContactName('');
    setFormClientEmail('');
    setFormClientPhone('');
    setFormWelcomeNote('');
    setFormInitialJdFile(null);
    setFormInitialJdMeta(null);
    setClientModalOpen(true);
  };

  const openEditClientModal = (client: ClientAccount) => {
    if (!isAdmin) return;
    setEditingClient(client);
    setFormClientName(client.clientName || '');
    setFormTargetRole(client.targetRole || '');
    setFormContactName(client.contactName || '');
    setFormClientEmail(client.clientEmail || '');
    setFormClientPhone(client.clientPhone || '');
    setFormWelcomeNote(client.welcomeNote || '');
    setFormInitialJdFile(null);
    setFormInitialJdMeta(null);
    setClientModalOpen(true);
  };

  const handleInitialJdFileSelected = async (file: File | null) => {
    setFormInitialJdFile(file);
    setFormInitialJdMeta(null);
    if (!file) return;
    const fallbackTitle = file.name.replace(/\.(pdf|docx?|txt)$/i, '').replace(/[_-]+/g, ' ').trim();
    if (!formTargetRole.trim()) {
      setFormTargetRole(fallbackTitle);
    }
    setIsParsingInitialJd(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await requestClientApi('/jobs/parse', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: fd,
      });
      if (res.ok) {
        const parsed = await res.json();
        if (parsed.position?.trim() && !formTargetRole.trim()) {
          setFormTargetRole(parsed.position.trim());
        }
        setFormInitialJdMeta({
          location: parsed.location?.trim() || 'Remote / Hybrid',
          workMode: parsed.workMode && ['Remote', 'Hybrid', 'Onsite'].includes(parsed.workMode) ? parsed.workMode : 'Hybrid',
          salary: parsed.salary?.trim() || 'Competitive Market Rate',
          description: parsed.extractedText?.trim() || '',
          requirements: Array.isArray(parsed.requirements) ? parsed.requirements : [],
        });
      }
    } catch (err) {
      console.warn('Initial JD parse notice:', err);
    } finally {
      setIsParsingInitialJd(false);
    }
  };

  const handleSaveClient = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) {
      showToast('Only Administrators can manage clients.', 'error');
      return;
    }
    const cleanName = formClientName.trim();
    const cleanRole = formTargetRole.trim();
    if (!cleanName) {
      showToast('Client company name is required.', 'error');
      return;
    }

    setIsSavingClient(true);
    try {
      let usedFallback = false;
      if (editingClient) {
        const res = await requestClientApi(`/client-portals/${encodeURIComponent(editingClient.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          body: JSON.stringify({
            clientName: cleanName,
            targetRole: cleanRole || undefined,
            contactName: formContactName.trim() || undefined,
            clientEmail: formClientEmail.trim() || undefined,
            clientPhone: formClientPhone.trim() || undefined,
            welcomeNote: formWelcomeNote.trim() || undefined,
          }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || `Failed to update client (HTTP ${res.status})`);
        }
        const updateData = await res.json().catch(() => ({}));
        if (updateData?.fallback) {
          usedFallback = true;
          setClients((prev) => {
            const next = prev.map((c) =>
              c.id === editingClient.id
                ? {
                    ...c,
                    clientName: cleanName,
                    targetRole: cleanRole || undefined,
                    contactName: formContactName.trim() || undefined,
                    clientEmail: formClientEmail.trim() || undefined,
                    clientPhone: formClientPhone.trim() || undefined,
                    welcomeNote: formWelcomeNote.trim() || undefined,
                  }
                : c
            );
            writeLocalPortals(next);
            return next;
          });
        }
        showToast(`Updated client "${cleanName}"`);
      } else {
        const token = `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
        const origin = typeof window !== 'undefined' ? window.location.origin : '';
        const newPayload = {
          id: `share-${Date.now()}`,
          clientName: cleanName,
          targetRole: cleanRole || undefined,
          contactName: formContactName.trim() || undefined,
          clientEmail: formClientEmail.trim() || undefined,
          clientPhone: formClientPhone.trim() || undefined,
          welcomeNote: formWelcomeNote.trim() || undefined,
          token,
          shareUrl: `${origin}/share/${token}?client=${encodeURIComponent(cleanName)}`,
          expiresAt: 'Never',
          createdAt: new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
          views: 0,
          jds: [],
        };
        const res = await requestClientApi('/client-portals', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          body: JSON.stringify(newPayload),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || err.message || `Failed to create client (HTTP ${res.status})`);
        }
        const saved = await res.json();
        if (saved?.fallback) usedFallback = true;
        let createdPortal: ClientAccount = saved.clientPortal || newPayload;
        const createdPortalId = createdPortal.id || newPayload.id;
        setSelectedClientId(createdPortalId);

        // If an initial JD file was attached, publish it right away
        if (formInitialJdFile) {
          const jdTitleFinal =
            cleanRole ||
            formInitialJdFile.name.replace(/\.(pdf|docx?|txt)$/i, '').replace(/[_-]+/g, ' ').trim();
          const reqs = formInitialJdMeta?.requirements || [];
          const jdRes = await requestClientApi(
            `/client-portals/${encodeURIComponent(createdPortalId)}/jds`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
              body: JSON.stringify({
                jd: {
                  title: jdTitleFinal,
                  location: formInitialJdMeta?.location || 'Remote / Hybrid',
                  workMode: formInitialJdMeta?.workMode || 'Hybrid',
                  mode: formInitialJdMeta?.workMode || 'Hybrid',
                  salary: formInitialJdMeta?.salary || 'Competitive Market Rate',
                  description: formInitialJdMeta?.description || `Client Job Description for ${jdTitleFinal}`,
                  requirements: reqs,
                  mandatoryRequirementsCount: reqs.filter((r: any) => r.mandatory || r.is_mandatory).length || 3,
                  totalRequirementsCount: reqs.length || 6,
                  fileName: formInitialJdFile.name,
                  status: 'Open for CV Submissions',
                },
              }),
            }
          );
          if (jdRes.ok) {
            const jdData = await jdRes.json();
            if (jdData?.fallback) usedFallback = true;
            if (Array.isArray(jdData.jds) && jdData.jds.length > 0) {
              setSelectedJdId(jdData.jds[0].id);
              createdPortal = {
                ...createdPortal,
                jds: jdData.jds,
              };
            }
          }
          showToast(`Client "${cleanName}" & JD "${jdTitleFinal}" created!`);
        } else {
          showToast(`Client "${cleanName}" created. Upload a JD to begin!`);
        }

        if (usedFallback) {
          setClients((prev) => {
            const filtered = prev.filter((c) => c.id !== createdPortal.id);
            const next = [createdPortal, ...filtered];
            writeLocalPortals(next);
            return next;
          });
        }
      }
      setClientModalOpen(false);
      if (!usedFallback) {
        await fetchClients();
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to save client', 'error');
    } finally {
      setIsSavingClient(false);
    }
  };

  const handleConfirmDeleteClient = async () => {
    if (!isAdmin || !deleteClientTarget) return;
    setIsDeletingClient(true);
    try {
      const targetId = deleteClientTarget.id;
      const res = await requestClientApi(`/client-portals/${encodeURIComponent(targetId)}`, {
        method: 'DELETE',
        headers: getAuthHeaders(),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to delete client (HTTP ${res.status})`);
      }
      const delData = await res.json().catch(() => ({}));
      showToast(`Deleted client "${deleteClientTarget.clientName}" and associated JDs`);
      setDeleteClientTarget(null);
      if (delData?.fallback) {
        setClients((prev) => {
          const next = prev.filter((c) => c.id !== targetId);
          writeLocalPortals(next);
          if (selectedClientId === targetId) {
            setSelectedClientId(next.length > 0 ? next[0].id : null);
          }
          return next;
        });
      } else {
        await fetchClients();
      }
    } catch (err: any) {
      showToast(err.message || 'Delete failed', 'error');
    } finally {
      setIsDeletingClient(false);
    }
  };

  // ── ADMIN: UPLOAD JD FOR CLIENT ────────────────────────────────────────────
  const openUploadJdModal = (client: ClientAccount) => {
    if (!isAdmin) return;
    setJdTargetClient(client);
    setJdFile(null);
    setJdTitle(client.targetRole || '');
    setJdLocation('Remote / Hybrid');
    setJdMode('Hybrid');
    setJdSalary('Competitive Market Rate');
    setJdDescription('');
    setJdParsedReqs([]);
    setJdModalOpen(true);
  };

  const handleJdFileSelected = async (file: File | null) => {
    setJdFile(file);
    if (!file) return;
    const baseTitle = file.name.replace(/\.(pdf|docx?|txt)$/i, '').replace(/[_-]+/g, ' ').trim();
    setJdTitle(baseTitle);
    setIsParsingJd(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await requestClientApi('/jobs/parse', {
        method: 'POST',
        headers: getAuthHeaders(),
        body: formData,
      });
      if (res.ok) {
        const parsed = await res.json();
        if (parsed.position?.trim()) setJdTitle(parsed.position.trim());
        if (parsed.location?.trim()) setJdLocation(parsed.location.trim());
        if (parsed.workMode && ['Remote', 'Hybrid', 'Onsite'].includes(parsed.workMode)) {
          setJdMode(parsed.workMode);
        }
        if (parsed.salary?.trim()) setJdSalary(parsed.salary.trim());
        if (parsed.extractedText?.trim()) setJdDescription(parsed.extractedText.trim());
        if (Array.isArray(parsed.requirements)) setJdParsedReqs(parsed.requirements);
      }
    } catch (err) {
      console.warn('JD parse preview notice:', err);
    } finally {
      setIsParsingJd(false);
    }
  };

  const handleSaveJd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin || !jdTargetClient) return;
    if (!jdTitle.trim()) {
      showToast('Please select a JD PDF or enter a role title.', 'error');
      return;
    }

    setIsSavingJd(true);
    try {
      const jdPayload = {
        title: jdTitle.trim(),
        location: jdLocation.trim() || 'Remote / Hybrid',
        workMode: jdMode,
        mode: jdMode,
        salary: jdSalary.trim() || 'Competitive Market Rate',
        description: jdDescription.trim() || `Client Job Description for ${jdTitle.trim()}`,
        requirements: jdParsedReqs,
        mandatoryRequirementsCount: jdParsedReqs.filter((r: any) => r.mandatory || r.is_mandatory).length || 3,
        totalRequirementsCount: jdParsedReqs.length || 6,
        fileName: jdFile?.name || `${jdTitle.trim()}.pdf`,
        status: 'Open for CV Submissions',
      };

      const res = await requestClientApi(
        `/client-portals/${encodeURIComponent(jdTargetClient.id)}/jds`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          body: JSON.stringify({ jd: jdPayload }),
        }
      );

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to upload JD (HTTP ${res.status})`);
      }

      const data = await res.json();
      setJdModalOpen(false);
      setSelectedClientId(jdTargetClient.id);
      if (Array.isArray(data.jds) && data.jds.length > 0) {
        setSelectedJdId(data.jds[0].id);
      }
      if (data?.fallback) {
        const newJds = Array.isArray(data.jds) ? data.jds : [{ id: `jd-${Date.now()}`, ...jdPayload }, ...(jdTargetClient.jds || [])];
        setClients((prev) => {
          const next = prev.map((c) =>
            c.id === jdTargetClient.id ? { ...c, jds: newJds } : c
          );
          writeLocalPortals(next);
          return next;
        });
      } else {
        await fetchClients();
      }
      showToast(`JD "${jdTitle.trim()}" uploaded for ${jdTargetClient.clientName}. Recruiters can now upload matching CVs!`);
    } catch (err: any) {
      showToast(err.message || 'Failed to upload JD', 'error');
    } finally {
      setIsSavingJd(false);
    }
  };

  const handleConfirmDeleteJd = async () => {
    if (!isAdmin || !deleteJdTarget) return;
    setIsDeletingJd(true);
    try {
      const targetClientId = deleteJdTarget.client.id;
      const targetJdId = deleteJdTarget.jd.id;
      const res = await requestClientApi(
        `/client-portals/${encodeURIComponent(targetClientId)}/jds/${encodeURIComponent(targetJdId)}`,
        {
          method: 'DELETE',
          headers: getAuthHeaders(),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to delete JD (HTTP ${res.status})`);
      }
      const delData = await res.json().catch(() => ({}));
      showToast(`Removed JD "${deleteJdTarget.jd.title}"`);
      setDeleteJdTarget(null);
      if (delData?.fallback) {
        setClients((prev) => {
          const next = prev.map((c) =>
            c.id === targetClientId
              ? { ...c, jds: (c.jds || []).filter((j) => j.id !== targetJdId) }
              : c
          );
          writeLocalPortals(next);
          return next;
        });
      } else {
        await fetchClients();
      }
    } catch (err: any) {
      showToast(err.message || 'Failed to delete JD', 'error');
    } finally {
      setIsDeletingJd(false);
    }
  };

  // ── RECRUITER (OR ADMIN): UPLOAD MATCHING CVs TO SELECTED JD ────────────────
  const handleCvUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || !activeClient || !activeJd) return;
    const targetJobId = activeJd.jobId || activeJd.id;

    const validFiles = Array.from(fileList).filter((f) => {
      const lower = f.name.toLowerCase();
      return lower.endsWith('.pdf') || lower.endsWith('.docx') || lower.endsWith('.doc') || lower.endsWith('.txt');
    });

    if (validFiles.length === 0) {
      showToast('Please select valid CV files (.pdf, .docx, or .txt).', 'error');
      return;
    }

    setIsUploadingCvs(true);
    setUploadProgressMsg(`Uploading & scoring ${validFiles.length} CV(s) against "${activeJd.title}"...`);

    try {
      let successCount = 0;
      let duplicateCount = 0;
      let usedFallback = false;
      const newFallbackCandidates: SubmittedCandidate[] = [];
      const errors: string[] = [];

      const uploaderName = currentUserName;

      for (let i = 0; i < validFiles.length; i++) {
        const file = validFiles[i];
        setUploadProgressMsg(`Processing CV ${i + 1} of ${validFiles.length}: ${file.name}...`);
        const formData = new FormData();
        formData.append('files', file);

        const res = await requestClientApi(`/jobs/${encodeURIComponent(targetJobId)}/candidates/upload`, {
          method: 'POST',
          headers: {
            ...getAuthHeaders(),
            'x-user-name': uploaderName,
            'x-user-email': currentEmail || '',
            'x-user-role': currentRole || (isAdmin ? 'ADMIN' : 'RECRUITER'),
          },
          body: formData,
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) {
          errors.push(`${file.name}: ${result.error || `Upload failed (HTTP ${res.status})`}`);
          continue;
        }
        if (result.fallback) usedFallback = true;

        const returnedList = Array.isArray(result.candidates)
          ? result.candidates
          : result.candidate
          ? [result.candidate]
          : [];

        if (returnedList.length === 0) {
          errors.push(`${file.name}: Server returned no parsed candidate record.`);
          continue;
        }

        for (const cand of returnedList) {
          if (cand?.isDuplicate || cand?.parsingStatus === 'DUPLICATE' || result.status === 'duplicate') {
            duplicateCount += 1;
          } else {
            successCount += 1;
            newFallbackCandidates.push({
              id: cand.id || `cand-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              jobId: cand.jobId || targetJobId,
              name: cand.name || file.name.replace(/\.[^/.]+$/, ''),
              email: cand.email || 'Not provided',
              phone: cand.phone || 'Not provided',
              location: cand.location || 'Remote',
              totalExperience: cand.totalExperience || cand.total_experience || '0 yrs',
              currentTitle: cand.currentTitle || cand.current_title || 'Candidate',
              currentCompany: cand.currentCompany || cand.current_company || '',
              summary: cand.summary || '',
              fileName: cand.fileName || cand.resume_file_url || file.name,
              skills: Array.isArray(cand.skills) ? cand.skills : [],
              atsScore: Math.round(Number(cand.atsScore ?? cand.matchScore ?? 75) || 0),
              matchLevel: cand.matchLevel || 'MATCH',
              evaluationId: cand.evaluationId || null,
              uploadedBy: {
                id: currentUserId || currentEmail || 'local-user',
                name: uploaderName,
                email: currentEmail || '',
                role: currentRole || (isAdmin ? 'ADMIN' : 'RECRUITER'),
              },
              uploadedAt: cand.uploadedAt || new Date().toISOString(),
              workflowStatus: 'PENDING_REVIEW',
              hiringHistory: Array.isArray(cand.hiringHistory) ? cand.hiringHistory : [],
            });
          }
        }
      }

      setStatusFilter('ALL');
      setUploaderFilter('ALL');

      let loadedFromServer: SubmittedCandidate[] = [];
      if (!usedFallback) {
        const [fetchedCands] = await Promise.all([
          fetchJdCandidates(activeClient.id, activeJd.id, targetJobId),
          fetchClients(),
        ]);
        loadedFromServer = fetchedCands;
      }

      if (usedFallback || loadedFromServer.length === 0) {
        const existingLocal = readLocalJdCandidates(activeJd.id);
        const existingIds = new Set(existingLocal.map((c) => c.id));
        const existingNames = new Set(existingLocal.map((c) => (c.fileName || '').toLowerCase().trim()).filter(Boolean));
        const uniqueIncoming = newFallbackCandidates.filter(
          (c) => !existingIds.has(c.id) && !(c.fileName && existingNames.has(c.fileName.toLowerCase().trim()))
        );
        const merged = [...uniqueIncoming, ...existingLocal];
        writeLocalJdCandidates(activeJd.id, merged);
        setCandidates(merged);
        const updatedStats = computeSubmissionStats(merged);
        setJdStats(updatedStats);
        syncClientJdStatsLocal(activeClient.id, activeJd.id, updatedStats);
      }

      if (errors.length > 0) {
        showToast(errors[0], 'error');
      } else if (successCount > 0 && duplicateCount > 0) {
        showToast(`${successCount} CV(s) submitted for Admin review (${duplicateCount} duplicate skipped).`);
      } else if (duplicateCount > 0) {
        showToast(`Duplicate CV skipped — already submitted to this JD.`, 'error');
      } else {
        showToast(`${successCount} matching CV(s) uploaded and scored! Pending Admin interview decision.`);
      }
    } catch (err: any) {
      showToast(err.message || 'CV upload failed', 'error');
    } finally {
      setIsUploadingCvs(false);
      setUploadProgressMsg(null);
      if (cvInputRef.current) cvInputRef.current.value = '';
    }
  };

  // ── ADMIN: SEND FOR INTERVIEW / NOT SENT / SELECTED / REJECTED ─────────────
  const openDecisionModal = (candidate: SubmittedCandidate, targetStatus: WorkflowStatus) => {
    if (!isAdmin) return;
    setDecisionCandidate(candidate);
    setDecisionStatus(targetStatus);
    setDecisionRound(candidate.interviewRound || 'Round 1 Interview');
    setDecisionDate(candidate.interviewDate ? candidate.interviewDate.slice(0, 16) : '');
    setDecisionInterviewer(candidate.interviewerName || '');
    setDecisionNote('');
    setDecisionModalOpen(true);
  };

  const handleConfirmDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin || !activeClient || !activeJd || !decisionCandidate) return;

    setIsSavingDecision(true);
    try {
      const payload: Record<string, any> = {
        candidateId: decisionCandidate.id,
        status: decisionStatus,
      };
      if (decisionStatus === 'SENT_FOR_INTERVIEW') {
        payload.interviewRound = decisionRound.trim() || 'Round 1 Interview';
        if (decisionDate) payload.interviewDate = decisionDate;
        if (decisionInterviewer.trim()) payload.interviewerName = decisionInterviewer.trim();
        if (decisionNote.trim()) payload.feedback = decisionNote.trim();
      } else if (decisionStatus === 'REJECTED' || decisionStatus === 'NOT_SENT') {
        if (decisionNote.trim()) {
          payload.rejectionReason = decisionNote.trim();
          payload.feedback = decisionNote.trim();
        }
      } else if (decisionNote.trim()) {
        payload.feedback = decisionNote.trim();
      }

      const res = await requestClientApi(
        `/client-portals/${encodeURIComponent(activeClient.id)}/jds/${encodeURIComponent(activeJd.id)}/decision`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
          body: JSON.stringify(payload),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Failed to save decision (HTTP ${res.status})`);
      }

      const decData = await res.json().catch(() => ({}));
      setDecisionModalOpen(false);
      if (decData?.fallback) {
        const actorName = (user as any)?.name || currentEmail.split('@')[0] || 'Admin';
        const historyItem: HiringHistoryEntry = {
          id: `hist-${Date.now()}`,
          status: decisionStatus,
          previousStatus: decisionCandidate.workflowStatus,
          interviewRound: payload.interviewRound || null,
          interviewDate: payload.interviewDate || null,
          interviewerName: payload.interviewerName || null,
          feedback: payload.feedback || null,
          rejectionReason: payload.rejectionReason || null,
          updatedBy: actorName,
          updatedByRole: currentRole || 'ADMIN',
          createdAt: new Date().toISOString(),
        };
        const updatedList = candidates.map((c) =>
          c.id === decisionCandidate.id
            ? {
                ...c,
                workflowStatus: decisionStatus,
                interviewRound: payload.interviewRound ?? c.interviewRound,
                interviewDate: payload.interviewDate ?? c.interviewDate,
                interviewerName: payload.interviewerName ?? c.interviewerName,
                feedback: payload.feedback ?? c.feedback,
                rejectionReason: payload.rejectionReason ?? c.rejectionReason,
                decisionUpdatedBy: actorName,
                decisionUpdatedAt: new Date().toISOString(),
                hiringHistory: [historyItem, ...(c.hiringHistory || [])],
              }
            : c
        );
        writeLocalJdCandidates(activeJd.id, updatedList);
        setCandidates(updatedList);
        const updatedStats = computeSubmissionStats(updatedList);
        setJdStats(updatedStats);
        syncClientJdStatsLocal(activeClient.id, activeJd.id, updatedStats);
      } else {
        await Promise.all([
          fetchJdCandidates(activeClient.id, activeJd.id),
          fetchClients(),
        ]);
      }
      const label = WORKFLOW_STATUS_META[decisionStatus].label;
      showToast(`${decisionCandidate.name} marked as "${label}"`);
    } catch (err: any) {
      showToast(err.message || 'Decision update failed', 'error');
    } finally {
      setIsSavingDecision(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F8FC] text-[#182230] flex flex-col">
      <Header />

      <main className="max-w-screen-xl mx-auto px-4 sm:px-6 pt-24 pb-16 flex-1 w-full">
        {/* ── PAGE HEADER ── */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-6">
          <div>
            <div className="flex items-center gap-2 mb-2">
              <span
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${
                  isAdmin
                    ? 'bg-[#EFF4FF] border-[#D1E0FF] text-[#3563E9]'
                    : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                }`}
              >
                <span className={`w-2 h-2 rounded-full ${isAdmin ? 'bg-[#3563E9]' : 'bg-emerald-500'}`} />
                {isAdmin ? 'Admin Control Center' : 'Recruiter Sourcing Hub'}
              </span>
              <span className="text-xs font-semibold text-slate-500">
                Client → JD → CV Match → Interview → Outcome
              </span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-extrabold text-[#101828] tracking-tight">
              Clients &amp; Recruitment Pipeline
            </h1>
            <p className="text-sm text-[#667085] mt-1">
              {isAdmin
                ? 'Create clients, upload JDs, review recruiter-submitted CVs, send top candidates for interview, and record Selected / Rejected outcomes.'
                : 'Browse active clients and their Job Descriptions, upload CVs that match the JD, and track Admin interview and selection decisions.'}
            </p>
          </div>

          {isAdmin && (
            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={openAddClientModal}
                className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold rounded-xl shadow-sm transition-all cursor-pointer whitespace-nowrap"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                </svg>
                <span>Add Client</span>
              </button>
            </div>
          )}
        </div>

        {/* ── PIPELINE KPI STRIP ── */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 mb-7">
          {[
            { label: 'Clients', value: overallTotals.clients, tone: 'text-slate-900', pill: 'bg-slate-100 text-slate-700' },
            { label: 'Open JDs', value: overallTotals.jds, tone: 'text-[#3563E9]', pill: 'bg-[#EFF4FF] text-[#3563E9]' },
            { label: 'Uploaded CVs', value: overallTotals.total, tone: 'text-slate-900', pill: 'bg-emerald-50 text-emerald-700' },
            { label: 'Pending Review', value: overallTotals.pendingReview, tone: 'text-amber-700', pill: 'bg-amber-50 text-amber-700' },
            { label: 'Sent for Interview', value: overallTotals.sentForInterview, tone: 'text-blue-700', pill: 'bg-blue-50 text-blue-700' },
            { label: 'Selected', value: overallTotals.selected, tone: 'text-emerald-700', pill: 'bg-emerald-50 text-emerald-700' },
            { label: 'Rejected / Not Sent', value: overallTotals.rejected + overallTotals.notSent, tone: 'text-rose-700', pill: 'bg-rose-50 text-rose-700' },
          ].map((kpi) => (
            <div
              key={kpi.label}
              className="bg-white border border-[#EAECF0] rounded-2xl p-4 shadow-2xs flex flex-col justify-between"
            >
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                {kpi.label}
              </span>
              <div className="mt-2 flex items-baseline justify-between">
                <span className={`text-2xl font-black ${kpi.tone}`}>{kpi.value}</span>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${kpi.pill}`}>
                  Live
                </span>
              </div>
            </div>
          ))}
        </div>

        {/* ── CLIENTS LIST / SELECTOR ── */}
        {isLoadingClients ? (
          <div className="bg-white border border-[#EAECF0] rounded-2xl p-12 text-center shadow-2xs mb-8">
            <div className="inline-block w-7 h-7 border-2 border-[#3563E9] border-t-transparent rounded-full animate-spin mb-3" />
            <p className="text-xs font-semibold text-slate-500">Loading clients &amp; active requisitions...</p>
          </div>
        ) : clients.length === 0 ? (
          <div className="bg-white border border-[#EAECF0] rounded-3xl p-12 text-center shadow-xs mb-8">
            <div className="w-14 h-14 rounded-2xl bg-[#EFF4FF] border border-[#D1E0FF] text-[#3563E9] flex items-center justify-center mx-auto mb-4">
              <svg className="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
              </svg>
            </div>
            <h2 className="text-lg font-extrabold text-[#101828] mb-1.5">
              {isAdmin ? 'No Clients Created Yet' : 'No Active Clients Available Yet'}
            </h2>
            <p className="text-xs text-[#667085] max-w-md mx-auto mb-5">
              {isAdmin
                ? 'Start by creating your first Client account and uploading a JD PDF so recruiters can submit matching CVs.'
                : 'An Admin will create client accounts and upload Job Descriptions here. Once added, you can upload matching CVs directly.'}
            </p>
            {isAdmin && (
              <button
                type="button"
                onClick={openAddClientModal}
                className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold rounded-xl shadow-sm cursor-pointer"
              >
                + Add First Client
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Client Cards Selector */}
            <div className="mb-7">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-sm font-extrabold uppercase tracking-wider text-slate-600">
                  1. Select Client Account ({clients.length})
                </h2>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {clients.map((client) => {
                  const isSelected = client.id === activeClient?.id;
                  const jdsCount = (client.jds || []).length;
                  const st = client.summaryStats || EMPTY_STATS;

                  return (
                    <div
                      key={client.id}
                      onClick={() => setSelectedClientId(client.id)}
                      className={`rounded-2xl p-5 transition-all cursor-pointer border flex flex-col justify-between ${
                        isSelected
                          ? 'bg-white border-[#3563E9] ring-2 ring-[#3563E9]/15 shadow-md'
                          : 'bg-white border-[#EAECF0] hover:border-slate-300 shadow-2xs'
                      }`}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-3 mb-3.5">
                          <div className="flex items-center gap-3 min-w-0">
                            <div
                              className={`w-11 h-11 rounded-2xl flex items-center justify-center font-black text-white text-base shrink-0 ${getClientAvatarGradient(
                                client.clientName
                              )}`}
                            >
                              {(client.clientName || 'C').charAt(0).toUpperCase()}
                            </div>
                            <div className="min-w-0">
                              <h3 className="text-base font-extrabold text-[#101828] truncate">
                                {client.clientName}
                              </h3>
                              <p className="text-xs text-[#667085] truncate">
                                {client.targetRole
                                  ? `Role: ${client.targetRole}`
                                  : client.contactName
                                  ? `Contact: ${client.contactName}`
                                  : 'Client Account'}
                              </p>
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                            {isSelected && (
                              <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[#EFF4FF] text-[#3563E9] border border-[#D1E0FF] whitespace-nowrap">
                                Selected
                              </span>
                            )}
                            {isAdmin && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openEditClientModal(client)}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                                  title="Edit client"
                                >
                                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                                  </svg>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeleteClientTarget(client)}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                                  title="Delete client"
                                >
                                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                  </svg>
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        {/* Metrics Summary inside Card */}
                        <div className="grid grid-cols-5 gap-1.5 mb-4 text-center">
                          <div className="bg-slate-50 rounded-xl p-2 border border-slate-100">
                            <div className="text-sm font-black text-slate-900">{jdsCount}</div>
                            <div className="text-[10px] font-semibold text-slate-500">JDs</div>
                          </div>
                          <div className="bg-indigo-50/70 rounded-xl p-2 border border-indigo-100">
                            <div className="text-sm font-black text-indigo-700">{st.total}</div>
                            <div className="text-[10px] font-semibold text-indigo-700">CVs</div>
                          </div>
                          <div className="bg-amber-50/70 rounded-xl p-2 border border-amber-100">
                            <div className="text-sm font-black text-amber-700">{st.pendingReview}</div>
                            <div className="text-[10px] font-semibold text-amber-700">Pending</div>
                          </div>
                          <div className="bg-blue-50/70 rounded-xl p-2 border border-blue-100">
                            <div className="text-sm font-black text-blue-700">{st.sentForInterview}</div>
                            <div className="text-[10px] font-semibold text-blue-700">Interview</div>
                          </div>
                          <div className="bg-emerald-50/70 rounded-xl p-2 border border-emerald-100">
                            <div className="text-sm font-black text-emerald-700">{st.selected}</div>
                            <div className="text-[10px] font-semibold text-emerald-700">Selected</div>
                          </div>
                        </div>
                      </div>

                      <div
                        className="pt-3 border-t border-slate-100 flex items-center justify-between gap-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedClientId(client.id)}
                          className="text-xs font-bold text-[#3563E9] hover:underline cursor-pointer whitespace-nowrap"
                        >
                          {isSelected ? 'Viewing Workspace ↓' : 'Open JDs & CVs →'}
                        </button>

                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => openUploadJdModal(client)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#101828] hover:bg-slate-800 text-white text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
                          >
                            <span>+ Upload JD</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* ── ACTIVE CLIENT WORKSPACE: JDs + CV SUBMISSIONS + ADMIN DECISIONS ── */}
            {activeClient && (
              <div className="bg-white border border-[#EAECF0] rounded-3xl shadow-xs overflow-hidden">
                {/* Workspace Header */}
                <div className="px-6 py-5 border-b border-[#EAECF0] bg-slate-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h2 className="text-lg font-extrabold text-[#101828]">
                        {activeClient.clientName} — Job Descriptions &amp; Candidate Pipeline
                      </h2>
                      {activeClient.targetRole && (
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-[#EFF4FF] border border-[#D1E0FF] text-[#3563E9] whitespace-nowrap">
                          Role: {activeClient.targetRole}
                        </span>
                      )}
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-white border border-slate-200 text-slate-700 whitespace-nowrap">
                        {(activeClient.jds || []).length} {(activeClient.jds || []).length === 1 ? 'JD' : 'JDs'}
                      </span>
                    </div>
                    {activeClient.welcomeNote && (
                      <p className="text-xs text-slate-600 mt-1">{activeClient.welcomeNote}</p>
                    )}
                  </div>

                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => openUploadJdModal(activeClient)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#101828] hover:bg-slate-800 text-white text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <span>+ Upload New JD</span>
                    </button>
                  )}
                </div>

                {/* Step 2: Select JD */}
                {!activeClient.jds || activeClient.jds.length === 0 ? (
                  <div className="p-10 text-center">
                    <h3 className="text-base font-bold text-[#101828] mb-1">
                      No Job Descriptions Uploaded for {activeClient.clientName}
                    </h3>
                    <p className="text-xs text-[#667085] mb-4 max-w-md mx-auto">
                      {isAdmin
                        ? 'Upload a JD PDF or DOCX for this client so recruiters can start submitting matching CVs.'
                        : 'Waiting for Admin to upload the Job Description for this client.'}
                    </p>
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => openUploadJdModal(activeClient)}
                        className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold cursor-pointer"
                      >
                        + Upload First JD
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="p-6 space-y-6">
                    {/* JD Tabs */}
                    <div>
                      <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
                        2. Select Client Job Description
                      </div>
                      <div className="flex flex-wrap gap-2.5">
                        {activeClient.jds.map((jd) => {
                          const isJdSelected = activeJd?.id === jd.id;
                          const count = jd.submissionStats?.total ?? 0;
                          return (
                            <div
                              key={jd.id}
                              className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 transition-all ${
                                isJdSelected
                                  ? 'bg-[#3563E9] border-[#3563E9] text-white shadow-sm'
                                  : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedJdId(jd.id);
                                  setStatusFilter('ALL');
                                  setUploaderFilter('ALL');
                                  setShowFullJdText(false);
                                }}
                                className="flex items-center gap-2 text-xs font-bold cursor-pointer text-left"
                              >
                                <span className="truncate max-w-[240px]">{jd.title}</span>
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[10px] font-black whitespace-nowrap ${
                                    isJdSelected
                                      ? 'bg-white/20 text-white'
                                      : 'bg-white text-slate-700 border border-slate-200'
                                  }`}
                                >
                                  {count} CV{count === 1 ? '' : 's'}
                                </span>
                              </button>
                              {isAdmin && (
                                <button
                                  type="button"
                                  onClick={() => setDeleteJdTarget({ client: activeClient, jd })}
                                  className={`p-0.5 rounded hover:bg-black/10 cursor-pointer ${
                                    isJdSelected ? 'text-white/80 hover:text-white' : 'text-slate-400 hover:text-rose-600'
                                  }`}
                                  title={`Delete JD ${jd.title}`}
                                >
                                  ×
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Active JD Details + Recruiter Upload Zone */}
                    {activeJd && (
                      <>
                        <div className="rounded-2xl border border-[#EAECF0] bg-[#F8F9FC] p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                          <div className="space-y-1.5 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="text-lg font-extrabold text-[#101828]">{activeJd.title}</h3>
                              <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 whitespace-nowrap">
                                Open for Matching CVs
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-600">
                              <span className="px-2.5 py-1 rounded-lg bg-white border border-slate-200">
                                {activeJd.location || 'Remote / Hybrid'}
                              </span>
                              <span className="px-2.5 py-1 rounded-lg bg-white border border-slate-200">
                                {activeJd.mode || activeJd.workMode || 'Hybrid'}
                              </span>
                              <span className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-emerald-700 font-semibold">
                                {activeJd.salary || 'Competitive Market Rate'}
                              </span>
                              {activeJd.description && (
                                <button
                                  type="button"
                                  onClick={() => setShowFullJdText((v) => !v)}
                                  className="text-xs font-bold text-[#3563E9] hover:underline cursor-pointer ml-1"
                                >
                                  {showFullJdText ? 'Hide JD Text ▲' : 'Read JD Details ▼'}
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Recruiter CV Upload CTA */}
                          <div className="shrink-0">
                            <input
                              ref={cvInputRef}
                              type="file"
                              multiple
                              accept=".pdf,.docx,.doc,.txt"
                              className="hidden"
                              onChange={(e) => handleCvUploadFiles(e.target.files)}
                            />
                            <button
                              type="button"
                              disabled={isUploadingCvs}
                              onClick={() => cvInputRef.current?.click()}
                              className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold shadow-xs transition-all cursor-pointer disabled:opacity-60 whitespace-nowrap"
                            >
                              {isUploadingCvs ? (
                                <>
                                  <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                                  <span>{uploadProgressMsg || 'Uploading CVs...'}</span>
                                </>
                              ) : (
                                <>
                                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                                  </svg>
                                  <span>Upload Matching CV(s)</span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>

                        {showFullJdText && activeJd.description && (
                          <div className="rounded-2xl border border-slate-200 bg-white p-4 text-xs text-slate-700 whitespace-pre-wrap max-h-60 overflow-y-auto leading-relaxed">
                            {activeJd.description}
                          </div>
                        )}

                        {/* Role-Based CV Upload Visibility Strip (Admin Breakdown / Recruiter Count) */}
                        <div className="rounded-2xl border border-slate-200 bg-slate-50/80 px-4 py-3 flex flex-col md:flex-row md:items-center justify-between gap-3">
                          {isAdmin ? (
                            <>
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs font-extrabold text-slate-900">
                                  Total CVs Uploaded: {candidates.length}
                                </span>
                                <span className="text-xs text-slate-400">|</span>
                                <span className="text-[11px] font-semibold text-slate-600">
                                  Uploaded by Recruiter:
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setUploaderFilter('ALL')}
                                  className={`px-3 py-1 rounded-full text-[11px] font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                                    uploaderFilter === 'ALL'
                                      ? 'bg-[#3563E9] text-white border-[#3563E9]'
                                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                                  }`}
                                >
                                  All ({candidates.length})
                                </button>
                                {recruiterBreakdown.map((rec) => (
                                  <button
                                    key={rec.key}
                                    type="button"
                                    onClick={() =>
                                      setUploaderFilter((prev) => (prev === rec.key ? 'ALL' : rec.key))
                                    }
                                    className={`px-3 py-1 rounded-full text-[11px] font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                                      uploaderFilter === rec.key
                                        ? 'bg-[#3563E9] text-white border-[#3563E9]'
                                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                                    }`}
                                    title={`${rec.name}${rec.email ? ` (${rec.email})` : ''} — ${rec.pending} Pending, ${rec.interview} Interview, ${rec.selected} Selected`}
                                  >
                                    {rec.name}: {rec.count} CV{rec.count === 1 ? '' : 's'}
                                  </button>
                                ))}
                              </div>
                            </>
                          ) : (
                            <>
                              <div className="flex flex-wrap items-center gap-2.5">
                                <span className="px-3 py-1 rounded-full text-xs font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200 whitespace-nowrap">
                                  You Uploaded: {myUploadedCandidates.length} CV{myUploadedCandidates.length === 1 ? '' : 's'}
                                </span>
                                <span className="text-xs font-semibold text-slate-600">
                                  {myUploadedStats.pendingReview} Pending · {myUploadedStats.sentForInterview} Interview · {myUploadedStats.selected} Selected
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setUploaderFilter('ALL')}
                                  className={`px-3 py-1 rounded-full text-[11px] font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                                    uploaderFilter === 'ALL'
                                      ? 'bg-[#101828] text-white border-[#101828]'
                                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                                  }`}
                                >
                                  All JD CVs ({candidates.length})
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setUploaderFilter('MINE')}
                                  className={`px-3 py-1 rounded-full text-[11px] font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                                    uploaderFilter === 'MINE'
                                      ? 'bg-emerald-600 text-white border-emerald-600'
                                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                                  }`}
                                >
                                  My Uploads ({myUploadedCandidates.length})
                                </button>
                              </div>
                            </>
                          )}
                        </div>

                        {/* Filter Tabs & Search */}
                        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {(
                              [
                                { key: 'ALL', label: `All (${jdStats.total})` },
                                { key: 'PENDING_REVIEW', label: `Pending Review (${jdStats.pendingReview})` },
                                { key: 'SENT_FOR_INTERVIEW', label: `Sent for Interview (${jdStats.sentForInterview})` },
                                { key: 'SELECTED', label: `Selected (${jdStats.selected})` },
                                { key: 'NOT_SENT', label: `Not Sent (${jdStats.notSent})` },
                                { key: 'REJECTED', label: `Rejected (${jdStats.rejected})` },
                              ] as const
                            ).map((tab) => (
                              <button
                                key={tab.key}
                                type="button"
                                onClick={() => setStatusFilter(tab.key)}
                                className={`px-3 py-1.5 rounded-full text-xs font-bold border transition-colors cursor-pointer whitespace-nowrap ${
                                  statusFilter === tab.key
                                    ? 'bg-[#101828] text-white border-[#101828]'
                                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                                }`}
                              >
                                {tab.label}
                              </button>
                            ))}
                          </div>

                          <input
                            type="text"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            placeholder="Search candidate, skill, or recruiter..."
                            className="w-full md:w-64 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium outline-none focus:border-[#3563E9]"
                          />
                        </div>

                        {/* Submitted CVs Table */}
                        {isLoadingCandidates ? (
                          <div className="py-10 text-center text-xs text-slate-500">
                            Loading submitted CVs...
                          </div>
                        ) : filteredCandidates.length === 0 ? (
                          <div className="rounded-2xl border border-dashed border-slate-300 bg-slate-50/50 p-10 text-center">
                            <p className="text-sm font-bold text-slate-800 mb-1">
                              {candidates.length === 0
                                ? `No CVs uploaded yet for "${activeJd.title}"`
                                : 'No candidates match the active filter'}
                            </p>
                            <p className="text-xs text-slate-500 mb-4">
                              Recruiters can click &ldquo;Upload Matching CV(s)&rdquo; above to submit candidate resumes for Admin review.
                            </p>
                            {candidates.length === 0 && (
                              <button
                                type="button"
                                onClick={() => cvInputRef.current?.click()}
                                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
                              >
                                + Upload Matching CV(s)
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="border border-slate-200 rounded-2xl overflow-hidden">
                            <div className="overflow-x-auto">
                              <table className="w-full text-left border-collapse">
                                <thead>
                                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                                    <th className="pl-5 pr-3 py-3.5 whitespace-nowrap">Candidate</th>
                                    <th className="px-3 py-3.5 whitespace-nowrap">Submitted By</th>
                                    <th className="px-3 py-3.5 whitespace-nowrap">Experience &amp; Role</th>
                                    <th className="px-3 py-3.5 text-center whitespace-nowrap">ATS Match</th>
                                    <th className="px-3 py-3.5 text-center whitespace-nowrap">Stage Status</th>
                                    <th className="pl-3 pr-5 py-3.5 text-right whitespace-nowrap">
                                      {isAdmin ? 'Admin Decision' : 'Outcome / Details'}
                                    </th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 text-xs">
                                  {filteredCandidates.map((cand) => {
                                    const meta = WORKFLOW_STATUS_META[cand.workflowStatus] || WORKFLOW_STATUS_META.PENDING_REVIEW;
                                    const isOwnUpload = isCandidateUploadedByMe(cand);
                                    const isHigh = cand.atsScore >= 75;
                                    const isLow = cand.atsScore < 50;

                                    return (
                                      <tr key={cand.id} className="hover:bg-slate-50/70 transition-colors">
                                        {/* Candidate */}
                                        <td className="pl-5 pr-3 py-4">
                                          <div className="flex items-center gap-3">
                                            <div className="w-9 h-9 rounded-xl bg-slate-900 text-white font-bold text-xs flex items-center justify-center shrink-0">
                                              {(cand.name || 'C').charAt(0).toUpperCase()}
                                            </div>
                                            <div className="min-w-0">
                                              <button
                                                type="button"
                                                onClick={() => setProfileModalCandidate(cand)}
                                                className="font-extrabold text-slate-900 hover:text-[#3563E9] text-sm cursor-pointer text-left truncate block max-w-[200px]"
                                              >
                                                {cand.name}
                                              </button>
                                              <div className="text-[11px] text-slate-500 truncate max-w-[200px]">
                                                {cand.location || cand.email || cand.fileName}
                                              </div>
                                            </div>
                                          </div>
                                        </td>

                                        {/* Submitted By Recruiter */}
                                        <td className="px-3 py-4 whitespace-nowrap">
                                          <div className="flex items-center gap-1.5">
                                            <span className="font-bold text-slate-800">
                                              {cand.uploadedBy?.name || 'Recruiter'}
                                            </span>
                                            {isOwnUpload && (
                                              <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                                                You
                                              </span>
                                            )}
                                          </div>
                                          <div className="text-[11px] text-slate-400">
                                            {new Date(cand.uploadedAt).toLocaleDateString(undefined, {
                                              month: 'short',
                                              day: 'numeric',
                                            })}
                                          </div>
                                        </td>

                                        {/* Experience & Role */}
                                        <td className="px-3 py-4">
                                          <span className="inline-flex px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 font-mono font-bold text-slate-800 whitespace-nowrap mb-1">
                                            {cand.totalExperience || '0 yrs'}
                                          </span>
                                          <div className="font-semibold text-slate-700 truncate max-w-[190px]">
                                            {cand.currentTitle || 'Candidate'}
                                          </div>
                                        </td>

                                        {/* ATS Score */}
                                        <td className="px-3 py-4 text-center whitespace-nowrap">
                                          <span
                                            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-black font-mono border whitespace-nowrap shrink-0 ${
                                              isHigh
                                                ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                                : isLow
                                                ? 'bg-rose-50 text-rose-800 border-rose-300'
                                                : 'bg-amber-50 text-amber-800 border-amber-300'
                                            }`}
                                          >
                                            <span
                                              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                                isHigh ? 'bg-emerald-500' : isLow ? 'bg-rose-500' : 'bg-amber-500'
                                              }`}
                                            />
                                            <span>{cand.atsScore}% Match</span>
                                          </span>
                                        </td>

                                        {/* Workflow Status Pill */}
                                        <td className="px-3 py-4 text-center whitespace-nowrap">
                                          <div className="inline-flex flex-col items-center gap-0.5">
                                            <span
                                              className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold border whitespace-nowrap shrink-0 ${meta.bg}`}
                                            >
                                              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dot}`} />
                                              <span>{meta.label}</span>
                                            </span>
                                            {cand.workflowStatus === 'SENT_FOR_INTERVIEW' && cand.interviewRound && (
                                              <span className="text-[10px] text-blue-700 font-semibold">
                                                {cand.interviewRound}
                                              </span>
                                            )}
                                          </div>
                                        </td>

                                        {/* Admin Decision Actions / Recruiter View */}
                                        <td className="pl-3 pr-5 py-4 text-right whitespace-nowrap">
                                          <div className="inline-flex items-center justify-end gap-1.5">
                                            {isAdmin && cand.workflowStatus === 'PENDING_REVIEW' && (
                                              <>
                                                <button
                                                  type="button"
                                                  onClick={() => openDecisionModal(cand, 'SENT_FOR_INTERVIEW')}
                                                  className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                                                >
                                                  Send for Interview
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => openDecisionModal(cand, 'NOT_SENT')}
                                                  className="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold border border-slate-200 cursor-pointer whitespace-nowrap shrink-0"
                                                >
                                                  Do Not Send
                                                </button>
                                              </>
                                            )}

                                            {isAdmin && cand.workflowStatus === 'SENT_FOR_INTERVIEW' && (
                                              <>
                                                <button
                                                  type="button"
                                                  onClick={() => openDecisionModal(cand, 'SELECTED')}
                                                  className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                                                >
                                                  Mark Selected
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => openDecisionModal(cand, 'REJECTED')}
                                                  className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                                                >
                                                  Mark Rejected
                                                </button>
                                              </>
                                            )}

                                            {isAdmin &&
                                              (cand.workflowStatus === 'SELECTED' ||
                                                cand.workflowStatus === 'REJECTED' ||
                                                cand.workflowStatus === 'NOT_SENT') && (
                                                <button
                                                  type="button"
                                                  onClick={() => openDecisionModal(cand, 'SENT_FOR_INTERVIEW')}
                                                  className="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold border border-slate-200 cursor-pointer whitespace-nowrap shrink-0"
                                                >
                                                  Update Stage
                                                </button>
                                              )}

                                            <button
                                              type="button"
                                              onClick={() => setProfileModalCandidate(cand)}
                                              className="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold cursor-pointer whitespace-nowrap shrink-0"
                                            >
                                              View CV
                                            </button>
                                          </div>
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* ── MODAL: ADD / EDIT CLIENT (ADMIN ONLY) ── */}
        {clientModalOpen && isAdmin && (
          <div
            className="fixed inset-0 z-[300] flex items-center justify-center bg-slate-950/60 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !isSavingClient) setClientModalOpen(false);
            }}
          >
            <form
              onSubmit={handleSaveClient}
              className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl border border-[#EAECF0] space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-lg font-extrabold text-[#101828]">
                    {editingClient ? 'Edit Client Account' : 'Create New Client'}
                  </h2>
                  <p className="text-xs text-slate-500">
                    Admin setup: create the client, then upload JDs for recruiters to source against.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setClientModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 text-xl px-2 cursor-pointer"
                >
                  ×
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">
                    Client Company Name <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={formClientName}
                    onChange={(e) => setFormClientName(e.target.value)}
                    placeholder="e.g. Axis Bank"
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-semibold outline-none focus:border-[#3563E9]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">
                    Role / Position
                  </label>
                  <input
                    type="text"
                    value={formTargetRole}
                    onChange={(e) => setFormTargetRole(e.target.value)}
                    placeholder="e.g. Relationship Manager, Java Developer"
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-semibold outline-none focus:border-[#3563E9]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">
                    Hiring Contact Name
                  </label>
                  <input
                    type="text"
                    value={formContactName}
                    onChange={(e) => setFormContactName(e.target.value)}
                    placeholder="e.g. Hiring Manager"
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs outline-none focus:border-[#3563E9]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">Client Email</label>
                  <input
                    type="email"
                    value={formClientEmail}
                    onChange={(e) => setFormClientEmail(e.target.value)}
                    placeholder="contact@client.com"
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs outline-none focus:border-[#3563E9]"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-slate-800 mb-1">Phone</label>
                  <input
                    type="tel"
                    value={formClientPhone}
                    onChange={(e) => setFormClientPhone(e.target.value)}
                    placeholder="+91 ..."
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs outline-none focus:border-[#3563E9]"
                  />
                </div>
              </div>

              {!editingClient && (
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">
                    Attach JD Document (Optional — upload now or add later)
                  </label>
                  <label className="flex items-center justify-between gap-3 w-full rounded-xl border border-dashed border-slate-300 bg-slate-50 hover:bg-slate-100 px-3.5 py-2.5 cursor-pointer transition-colors">
                    <input
                      type="file"
                      accept=".pdf,.docx,.doc,.txt"
                      className="hidden"
                      onChange={(e) => handleInitialJdFileSelected(e.target.files?.[0] || null)}
                    />
                    <span className="text-xs font-semibold text-slate-600 truncate">
                      {isParsingInitialJd
                        ? 'Extracting JD details...'
                        : formInitialJdFile
                        ? formInitialJdFile.name
                        : 'Click to upload JD PDF / DOCX (Optional)'}
                    </span>
                    <span className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-[11px] font-bold text-[#3563E9] shrink-0">
                      {formInitialJdFile ? 'Change' : 'Browse'}
                    </span>
                  </label>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1">
                  Recruiter Sourcing Notes (Optional)
                </label>
                <textarea
                  rows={2}
                  value={formWelcomeNote}
                  onChange={(e) => setFormWelcomeNote(e.target.value)}
                  placeholder="Key hiring priorities or notes visible to recruiters..."
                  className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs outline-none focus:border-[#3563E9] resize-none"
                />
              </div>

              <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setClientModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingClient || !formClientName.trim()}
                  className="px-5 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {isSavingClient ? 'Saving...' : editingClient ? 'Save Client' : 'Create Client'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ── MODAL: UPLOAD JD FOR CLIENT (ADMIN ONLY) ── */}
        {jdModalOpen && jdTargetClient && isAdmin && (
          <div
            className="fixed inset-0 z-[300] flex items-center justify-center bg-slate-950/60 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !isSavingJd) setJdModalOpen(false);
            }}
          >
            <form
              onSubmit={handleSaveJd}
              className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl border border-[#EAECF0] space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-lg font-extrabold text-[#101828]">Upload Client JD</h2>
                  <p className="text-xs text-slate-500">
                    Client: <strong className="text-slate-800">{jdTargetClient.clientName}</strong>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setJdModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 text-xl px-2 cursor-pointer"
                >
                  ×
                </button>
              </div>

              <label className="flex flex-col items-center justify-center w-full h-32 rounded-xl border-2 border-dashed border-slate-300 bg-slate-50 hover:bg-slate-100 cursor-pointer transition-colors">
                <input
                  type="file"
                  accept=".pdf,.docx,.doc,.txt"
                  className="hidden"
                  onChange={(e) => handleJdFileSelected(e.target.files?.[0] || null)}
                />
                {isParsingJd ? (
                  <span className="text-xs font-bold text-[#3563E9]">Extracting JD details...</span>
                ) : jdFile ? (
                  <span className="text-xs font-bold text-emerald-700 px-4 truncate max-w-full">
                    {jdFile.name} (Click to replace)
                  </span>
                ) : (
                  <span className="text-xs font-semibold text-slate-600">
                    Click to select JD file (.pdf, .docx, .txt)
                  </span>
                )}
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">
                    Job Role Title <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    value={jdTitle}
                    onChange={(e) => setJdTitle(e.target.value)}
                    placeholder="e.g. Senior Sales Manager"
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-semibold outline-none focus:border-[#3563E9]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">Location</label>
                  <input
                    type="text"
                    value={jdLocation}
                    onChange={(e) => setJdLocation(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs outline-none focus:border-[#3563E9]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">Work Mode</label>
                  <select
                    value={jdMode}
                    onChange={(e) => setJdMode(e.target.value as any)}
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-semibold outline-none focus:border-[#3563E9]"
                  >
                    <option value="Hybrid">Hybrid</option>
                    <option value="Remote">Remote</option>
                    <option value="Onsite">Onsite</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-800 mb-1">Salary / Budget</label>
                  <input
                    type="text"
                    value={jdSalary}
                    onChange={(e) => setJdSalary(e.target.value)}
                    className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs outline-none focus:border-[#3563E9]"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setJdModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingJd || isParsingJd || !jdTitle.trim()}
                  className="px-5 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {isSavingJd ? 'Publishing JD...' : 'Publish JD for Recruiters'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ── MODAL: ADMIN INTERVIEW / SELECTION DECISION ── */}
        {decisionModalOpen && decisionCandidate && isAdmin && (
          <div
            className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/60 p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !isSavingDecision) setDecisionModalOpen(false);
            }}
          >
            <form
              onSubmit={handleConfirmDecision}
              className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl border border-[#EAECF0] space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-base font-extrabold text-[#101828]">
                    Update Candidate Decision
                  </h2>
                  <p className="text-xs text-slate-500">
                    Candidate: <strong className="text-slate-800">{decisionCandidate.name}</strong> ({decisionCandidate.atsScore}% Match)
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDecisionModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 text-xl px-2 cursor-pointer"
                >
                  ×
                </button>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">Decision Stage</label>
                <select
                  value={decisionStatus}
                  onChange={(e) => setDecisionStatus(e.target.value as WorkflowStatus)}
                  className="w-full rounded-xl border border-slate-200 px-3.5 py-2.5 text-xs font-bold outline-none focus:border-[#3563E9]"
                >
                  <option value="SENT_FOR_INTERVIEW">Send for Interview</option>
                  <option value="NOT_SENT">Do Not Send for Interview</option>
                  <option value="SELECTED">Selected (Post-Interview)</option>
                  <option value="REJECTED">Rejected (Post-Interview)</option>
                  <option value="PENDING_REVIEW">Reset to Pending Review</option>
                </select>
              </div>

              {decisionStatus === 'SENT_FOR_INTERVIEW' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1">Interview Round</label>
                    <input
                      type="text"
                      value={decisionRound}
                      onChange={(e) => setDecisionRound(e.target.value)}
                      placeholder="e.g. Client Round 1"
                      className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs outline-none focus:border-[#3563E9]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-800 mb-1">Interview Date (Optional)</label>
                    <input
                      type="datetime-local"
                      value={decisionDate}
                      onChange={(e) => setDecisionDate(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs outline-none focus:border-[#3563E9]"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-bold text-slate-800 mb-1">Interviewer (Optional)</label>
                    <input
                      type="text"
                      value={decisionInterviewer}
                      onChange={(e) => setDecisionInterviewer(e.target.value)}
                      placeholder="Hiring manager / panel name"
                      className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs outline-none focus:border-[#3563E9]"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1">
                  {decisionStatus === 'REJECTED' || decisionStatus === 'NOT_SENT'
                    ? 'Reason / Feedback for Recruiter'
                    : 'Admin Feedback / Notes (Optional)'}
                </label>
                <textarea
                  rows={3}
                  value={decisionNote}
                  onChange={(e) => setDecisionNote(e.target.value)}
                  placeholder="Add decision notes visible to the recruiting team..."
                  className="w-full rounded-xl border border-slate-200 px-3.5 py-2 text-xs outline-none focus:border-[#3563E9] resize-none"
                />
              </div>

              <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setDecisionModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingDecision}
                  className="px-5 py-2 rounded-xl bg-[#101828] hover:bg-slate-800 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {isSavingDecision ? 'Saving...' : 'Confirm Decision'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ── MODAL: CANDIDATE CV & TIMELINE DETAILS ── */}
        {profileModalCandidate && (
          <div
            className="fixed inset-0 z-[310] flex items-center justify-center bg-slate-950/60 p-4 overflow-y-auto"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setProfileModalCandidate(null);
            }}
          >
            <div className="bg-white border border-slate-200 rounded-3xl shadow-2xl max-w-2xl w-full p-6 space-y-5 my-8 max-h-[85vh] overflow-y-auto">
              <div className="flex items-start justify-between border-b border-slate-100 pb-4">
                <div className="flex items-center gap-3.5">
                  <div className="w-12 h-12 rounded-2xl bg-slate-900 text-white font-black text-lg flex items-center justify-center">
                    {profileModalCandidate.name.charAt(0).toUpperCase()}
                  </div>
                  <div>
                    <h3 className="text-lg font-extrabold text-slate-900">{profileModalCandidate.name}</h3>
                    <p className="text-xs text-slate-500">
                      {profileModalCandidate.currentTitle}
                      {profileModalCandidate.currentCompany ? ` • ${profileModalCandidate.currentCompany}` : ''}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setProfileModalCandidate(null)}
                  className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-bold cursor-pointer"
                >
                  ×
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="bg-slate-50 rounded-xl p-3 border border-slate-100">
                  <div className="text-[10px] font-bold uppercase text-slate-400">Experience</div>
                  <div className="font-extrabold text-slate-900 mt-0.5">{profileModalCandidate.totalExperience}</div>
                </div>
                <div className="bg-slate-50 rounded-xl p-3 border border-slate-100">
                  <div className="text-[10px] font-bold uppercase text-slate-400">ATS Score</div>
                  <div className="font-extrabold text-emerald-700 mt-0.5">{profileModalCandidate.atsScore}% Match</div>
                </div>
                <div className="bg-slate-50 rounded-xl p-3 border border-slate-100">
                  <div className="text-[10px] font-bold uppercase text-slate-400">Submitted By</div>
                  <div className="font-bold text-slate-800 mt-0.5 truncate">{profileModalCandidate.uploadedBy?.name}</div>
                </div>
                <div className="bg-slate-50 rounded-xl p-3 border border-slate-100">
                  <div className="text-[10px] font-bold uppercase text-slate-400">Current Stage</div>
                  <div className="font-bold text-slate-900 mt-0.5">
                    {WORKFLOW_STATUS_META[profileModalCandidate.workflowStatus].label}
                  </div>
                </div>
              </div>

              <div className="text-xs text-slate-600 flex flex-wrap gap-4">
                {profileModalCandidate.email && <span>Email: <strong>{profileModalCandidate.email}</strong></span>}
                {profileModalCandidate.phone && <span>Phone: <strong>{profileModalCandidate.phone}</strong></span>}
                {profileModalCandidate.location && <span>Location: <strong>{profileModalCandidate.location}</strong></span>}
              </div>

              {profileModalCandidate.summary && (
                <div>
                  <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-500 mb-1.5">
                    Profile Summary
                  </h4>
                  <p className="text-xs text-slate-700 leading-relaxed bg-slate-50 p-3.5 rounded-xl border border-slate-100">
                    {profileModalCandidate.summary}
                  </p>
                </div>
              )}

              {profileModalCandidate.skills?.length > 0 && (
                <div>
                  <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-500 mb-1.5">
                    Extracted Skills
                  </h4>
                  <div className="flex flex-wrap gap-1.5">
                    {profileModalCandidate.skills.slice(0, 18).map((skill) => (
                      <span
                        key={skill}
                        className="px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-[11px] font-semibold text-slate-700"
                      >
                        {skill}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-500 mb-2">
                  Admin Decision &amp; Pipeline Timeline
                </h4>
                {profileModalCandidate.hiringHistory?.length > 0 ? (
                  <div className="space-y-2">
                    {profileModalCandidate.hiringHistory.map((h) => {
                      const hm = WORKFLOW_STATUS_META[h.status] || WORKFLOW_STATUS_META.PENDING_REVIEW;
                      return (
                        <div key={h.id} className="rounded-xl border border-slate-200 p-3 text-xs space-y-1">
                          <div className="flex items-center justify-between">
                            <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${hm.bg}`}>
                              {hm.label}
                            </span>
                            <span className="text-[11px] text-slate-400">
                              {new Date(h.createdAt).toLocaleString()}
                            </span>
                          </div>
                          {h.interviewRound && (
                            <div className="text-slate-700 font-semibold">
                              Round: {h.interviewRound}
                              {h.interviewerName ? ` • Panel: ${h.interviewerName}` : ''}
                              {h.interviewDate ? ` • ${new Date(h.interviewDate).toLocaleString()}` : ''}
                            </div>
                          )}
                          {(h.feedback || h.rejectionReason) && (
                            <div className="text-slate-600">{h.feedback || h.rejectionReason}</div>
                          )}
                          <div className="text-[11px] text-slate-400">
                            By {h.updatedBy || 'System'} ({h.updatedByRole || 'USER'})
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-slate-400 italic">Submitted by recruiter — awaiting Admin review.</p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ── DELETE CLIENT CONFIRMATION ── */}
        {deleteClientTarget && isAdmin && (
          <div className="fixed inset-0 z-[320] flex items-center justify-center bg-black/60 p-4">
            <div className="w-full max-w-sm bg-white rounded-2xl p-6 shadow-2xl border border-slate-200 space-y-4 text-center">
              <h3 className="text-base font-extrabold text-slate-900">Delete Client?</h3>
              <p className="text-xs text-slate-600">
                Delete <strong>{deleteClientTarget.clientName}</strong> and all JDs/submissions associated with it?
              </p>
              <div className="flex justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setDeleteClientTarget(null)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isDeletingClient}
                  onClick={handleConfirmDeleteClient}
                  className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
                >
                  {isDeletingClient ? 'Deleting...' : 'Confirm Delete'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── DELETE JD CONFIRMATION ── */}
        {deleteJdTarget && isAdmin && (
          <div className="fixed inset-0 z-[320] flex items-center justify-center bg-black/60 p-4">
            <div className="w-full max-w-sm bg-white rounded-2xl p-6 shadow-2xl border border-slate-200 space-y-4 text-center">
              <h3 className="text-base font-extrabold text-slate-900">Delete Job Description?</h3>
              <p className="text-xs text-slate-600">
                Remove <strong>{deleteJdTarget.jd.title}</strong> from {deleteJdTarget.client.clientName}?
              </p>
              <div className="flex justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setDeleteJdTarget(null)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isDeletingJd}
                  onClick={handleConfirmDeleteJd}
                  className="px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
                >
                  {isDeletingJd ? 'Deleting...' : 'Confirm Delete'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── TOAST ── */}
        {toast && (
          <div
            className={`fixed bottom-6 right-6 z-[360] px-4 py-3 rounded-2xl shadow-xl text-xs font-bold text-white border ${
              toast.type === 'error'
                ? 'bg-rose-700 border-rose-500'
                : 'bg-[#101828] border-slate-700'
            }`}
          >
            {toast.msg}
          </div>
        )}
      </main>

      <Footer />
    </div>
  );
}
