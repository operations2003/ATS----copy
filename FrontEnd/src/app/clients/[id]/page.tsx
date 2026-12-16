'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';
import { downloadOriginalJd, MissingOriginalJdError, uploadOriginalJd } from '@/lib/downloadJdDocument';
import ClientPipelineBoard from '@/components/ClientPipelineBoard';

interface ClientContactPerson {
  id: string;
  name: string;
  designation?: string | null;
  email?: string | null;
  phone?: string | null;
  isPrimary?: boolean;
}

interface ClientDetailsResponse {
  overview: {
    id: string;
    clientCode?: string | null;
    portalId?: string | null;
    name: string;
    industry?: string | null;
    website?: string | null;
    location?: string | null;
    address?: string | null;
    companySize?: string | null;
    gstNumber?: string | null;
    contactName?: string | null;
    contactDesignation?: string | null;
    email?: string | null;
    phone?: string | null;
    contacts: ClientContactPerson[];
    agreementStatus?: string | null;
    agreementStartDate?: string | null;
    agreementEndDate?: string | null;
    paymentTerms?: string | null;
    commercialTerms?: string | null;
    replacementPeriodDays?: number | null;
    replacementTerms?: string | null;
    notes?: string | null;
    status: string;
  };
  kpis: {
    activeJobs: number;
    totalJobs: number;
    totalApplications: number;
    totalSubmissions: number;
    selectedCandidates: number;
    joinedCandidates: number;
    rejectedCandidates: number;
    pendingFeedback: number;
    feedbackResponded: number;
    responseRatePct: number;
    selectionRatePct: number;
    joinRatePct: number;
    avgMatchScore: number;
    avgFeedbackTurnaroundDays: number | null;
  };
  activeJobs: Array<{
    id: string;
    jobCode?: string | null;
    position: string;
    location?: string | null;
    workMode?: string | null;
    salary?: string | null;
    status: string;
    jdFileUrl?: string | null;
    openingsCount: number;
    applicationsCount: number;
    submissionsCount: number;
    selectedCount: number;
    joinedCount: number;
    pendingFeedbackCount: number;
  }>;
  submittedCandidates: Array<{
    id: string;
    submissionId?: string | null;
    applicationId?: string | null;
    applicationCode?: string | null;
    candidateId: string;
    candidateCode?: string | null;
    candidateName: string;
    candidateEmail?: string;
    candidatePhone?: string;
    jobId?: string | null;
    jobCode?: string | null;
    jobTitle: string;
    applicationStage: string;
    submissionStatus: string;
    atsScore?: number | null;
    submittedAt: string;
    submittedBy: string;
    feedbacksCount: number;
    latestFeedback?: {
      id: string;
      decision?: string | null;
      comments?: string | null;
      roundName?: string | null;
      rating?: number | null;
      reviewerName?: string | null;
      createdAt: string;
    } | null;
    feedbackPending: boolean;
  }>;
  feedbackHistory: Array<{
    id: string;
    applicationId?: string | null;
    applicationCode?: string | null;
    candidateId: string;
    candidateName: string;
    jobId: string;
    jobTitle: string;
    feedbackType: string;
    roundName?: string | null;
    decision?: string | null;
    rating?: number | null;
    comments?: string | null;
    rejectionReason?: string | null;
    reviewerName?: string | null;
    reviewerEmail?: string | null;
    createdAt: string;
  }>;
  performance: {
    byJob: Array<{
      id: string;
      jobCode?: string | null;
      position: string;
      status: string;
      openingsCount: number;
      applicationsCount: number;
      submissionsCount: number;
      selectedCount: number;
      joinedCount: number;
      pendingFeedbackCount: number;
      fillRatePct: number;
    }>;
    funnel: {
      totalApplications: number;
      submittedToClient: number;
      selected: number;
      joined: number;
      rejected: number;
    };
  };
}

export default function ClientDetailsPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { user, token, isAuthenticated, isLoading: authLoading } = useAuth();

  const clientId = decodeURIComponent(String(params?.id || '').trim());
  const isAdmin = ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN', 'TEAM_LEADER'].includes(
    String(user?.role || '').toUpperCase().trim()
  );
  const canUploadJd =
    String(user?.role || '').toUpperCase() === 'SUPER_ADMIN' || user?.allowJdUpload !== false;

  const [details, setDetails] = useState<ClientDetailsResponse | null>(null);
  const [activeTab, setActiveTab] = useState<'overview' | 'jobs' | 'pipeline' | 'submissions' | 'feedback' | 'performance'>('overview');
  const [feedbackFilter, setFeedbackFilter] = useState<'all' | 'screened' | 'client'>('all');
  const [jobSearch, setJobSearch] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busyJdId, setBusyJdId] = useState<string | null>(null);
  const [missingJdId, setMissingJdId] = useState<string | null>(null);
  const [uploadingJdId, setUploadingJdId] = useState<string | null>(null);
  const [busyStatusJobId, setBusyStatusJobId] = useState<string | null>(null);

  // Edit Client Profile Modal
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [formState, setFormState] = useState<any>({});
  const [contactsList, setContactsList] = useState<ClientContactPerson[]>([]);

  // Submit Candidate Modal
  const [submitModalOpen, setSubmitModalOpen] = useState(false);
  const [submittingCand, setSubmittingCand] = useState(false);
  const [availableCandidates, setAvailableCandidates] = useState<Array<{ id: string; name: string; email?: string }>>([]);
  const [subCandidateId, setSubCandidateId] = useState('');
  const [subJobId, setSubJobId] = useState('');
  const [subNotes, setSubNotes] = useState('');

  // Record Client Feedback Modal
  const [feedbackModalTarget, setFeedbackModalTarget] = useState<ClientDetailsResponse['submittedCandidates'][number] | null>(null);
  const [fbDecision, setFbDecision] = useState('SHORTLISTED');
  const [fbRound, setFbRound] = useState('');
  const [fbRating, setFbRating] = useState('4');
  const [fbComments, setFbComments] = useState('');
  const [fbRejectionReason, setFbRejectionReason] = useState('');
  const [fbNextStage, setFbNextStage] = useState('');
  const [savingFeedback, setSavingFeedback] = useState(false);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const handleDownloadJobJd = async (job: ClientDetailsResponse['activeJobs'][number]) => {
    setBusyJdId(job.id);
    setMissingJdId(null);
    try {
      const res = await downloadOriginalJd(job.id, {
        fallbackFileName: job.jdFileUrl || job.position,
        token,
      });
      showToast(`Downloaded original JD: ${res.fileName}`);
    } catch (err: any) {
      if (err instanceof MissingOriginalJdError) {
        setMissingJdId(job.id);
      }
      showToast(err?.message || 'Original uploaded JD file is not available for this job yet.');
    } finally {
      setBusyJdId(null);
    }
  };

  const handleAttachMissingJobJd = async (
    job: ClientDetailsResponse['activeJobs'][number],
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadingJdId(job.id);
    try {
      const uploaded = await uploadOriginalJd(job.id, file, token);
      setMissingJdId(null);
      showToast(`Original JD attached: ${uploaded.fileName}`);
      await loadClientDetails();
    } catch (err: any) {
      showToast(err?.message || 'Could not attach original JD file.');
    } finally {
      setUploadingJdId(null);
    }
  };

  const normalizeJobStatusBucket = (status?: string | null): 'active' | 'paused' | 'closed' => {
    const s = String(status || 'active').toLowerCase().trim();
    if (s === 'closed' || s === 'archived') return 'closed';
    if (s === 'paused' || s === 'hold' || s === 'on_hold') return 'paused';
    return 'active';
  };

  const handleToggleJobStatus = async (
    job: ClientDetailsResponse['activeJobs'][number],
    nextStatus: 'active' | 'paused' | 'closed'
  ) => {
    const currentBucket = normalizeJobStatusBucket(job.status);
    if (currentBucket === nextStatus || busyStatusJobId === job.id) return;

    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken) {
      showToast('Authentication required to update job status.');
      return;
    }

    setBusyStatusJobId(job.id);
    try {
      await fetchApi(
        `/api/jobs/${encodeURIComponent(job.id)}/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        },
        authToken
      );

      setDetails((prev) => {
        if (!prev) return prev;
        const nextJobs = prev.activeJobs.map((item) =>
          item.id === job.id ? { ...item, status: nextStatus } : item
        );
        const nextActiveCount = nextJobs.filter((item) =>
          ['active', 'published'].includes(String(item.status || 'active').toLowerCase().trim())
        ).length;
        return {
          ...prev,
          activeJobs: nextJobs,
          kpis: {
            ...prev.kpis,
            activeJobs: nextActiveCount,
          },
        };
      });

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('tasknera_portal_sync'));
      }
      const label = nextStatus === 'paused' ? 'Hold' : nextStatus === 'closed' ? 'Closed' : 'Active';
      showToast(`Job status updated to ${label}.`);
    } catch (err: any) {
      showToast(err?.message || 'Failed to update job status.');
    } finally {
      setBusyStatusJobId(null);
    }
  };

  const loadClientDetails = useCallback(async () => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !clientId) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetchApi<ClientDetailsResponse>(
        `/api/clients/${encodeURIComponent(clientId)}`,
        { cache: 'no-store' },
        authToken
      );
      setDetails(res);
    } catch (err: any) {
      setError(err?.message || 'Failed to load client details.');
    } finally {
      setIsLoading(false);
    }
  }, [clientId, token]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      loadClientDetails();
    } else if (!authLoading && !isAuthenticated) {
      setIsLoading(false);
    }
  }, [authLoading, isAuthenticated, loadClientDetails]);

  const openEditProfile = () => {
    if (!details?.overview) return;
    const o = details.overview;
    setFormState({
      name: o.name || '',
      industry: o.industry || '',
      website: o.website || '',
      location: o.location || '',
      address: o.address || '',
      companySize: o.companySize || '',
      gstNumber: o.gstNumber || '',
      agreementStatus: o.agreementStatus || 'ACTIVE',
      agreementStartDate: o.agreementStartDate ? o.agreementStartDate.slice(0, 10) : '',
      agreementEndDate: o.agreementEndDate ? o.agreementEndDate.slice(0, 10) : '',
      paymentTerms: o.paymentTerms || 'Net 30',
      commercialTerms: o.commercialTerms || '',
      replacementPeriodDays: String(o.replacementPeriodDays ?? 90),
      replacementTerms: o.replacementTerms || '',
      notes: o.notes || '',
      status: o.status || 'active',
    });
    setContactsList(
      o.contacts && o.contacts.length > 0
        ? o.contacts
        : [{ id: 'contact-1', name: o.contactName || '', designation: o.contactDesignation || '', email: o.email || '', phone: o.phone || '', isPrimary: true }]
    );
    setEditModalOpen(true);
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !details?.overview?.id) return;
    setSavingProfile(true);
    try {
      await fetchApi(
        `/api/clients/${encodeURIComponent(details.overview.id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...formState,
            replacementPeriodDays: Number(formState.replacementPeriodDays || 90),
            contacts: contactsList.filter((c) => c.name || c.email || c.phone),
          }),
        },
        authToken
      );
      setEditModalOpen(false);
      showToast('Client profile updated cleanly.');
      await loadClientDetails();
    } catch (err: any) {
      showToast(err?.message || 'Failed to update client profile.');
    } finally {
      setSavingProfile(false);
    }
  };

  const openSubmitCandidateModal = async () => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    setSubmitModalOpen(true);
    setSubJobId(details?.activeJobs?.[0]?.id || '');
    if (authToken && availableCandidates.length === 0) {
      try {
        const res = await fetchApi<{ candidates?: any[] }>('/api/candidates?limit=150', { cache: 'no-store' }, authToken);
        setAvailableCandidates(
          (res?.candidates || []).map((c: any) => ({ id: c.id, name: c.name || 'Candidate', email: c.email }))
        );
      } catch { }
    }
  };

  const handleCreateSubmission = async (e: React.FormEvent) => {
    e.preventDefault();
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !details?.overview?.id || !subCandidateId || !subJobId) return;
    setSubmittingCand(true);
    try {
      await fetchApi(
        `/api/clients/${encodeURIComponent(details.overview.id)}/submissions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ candidateId: subCandidateId, jobId: subJobId, recruiterNotes: subNotes }),
        },
        authToken
      );
      setSubmitModalOpen(false);
      setSubNotes('');
      showToast('Candidate submitted to client cleanly.');
      await loadClientDetails();
    } catch (err: any) {
      showToast(err?.message || 'Submission failed.');
    } finally {
      setSubmittingCand(false);
    }
  };

  const handleSaveFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !details?.overview?.id || !feedbackModalTarget || !feedbackModalTarget.jobId) return;
    setSavingFeedback(true);
    try {
      await fetchApi(
        `/api/clients/${encodeURIComponent(details.overview.id)}/feedback`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            applicationId: feedbackModalTarget.applicationId,
            submissionId: feedbackModalTarget.submissionId,
            candidateId: feedbackModalTarget.candidateId,
            jobId: feedbackModalTarget.jobId,
            decision: fbDecision,
            roundName: fbRound.trim() || null,
            rating: fbRating ? Number(fbRating) : null,
            comments: fbComments.trim() || null,
            rejectionReason: fbRejectionReason.trim() || null,
            nextApplicationStage: fbNextStage || null,
          }),
        },
        authToken
      );
      setFeedbackModalTarget(null);
      setFbRound('');
      setFbComments('');
      setFbRejectionReason('');
      setFbNextStage('');
      showToast('Client feedback & response recorded.');
      await loadClientDetails();
    } catch (err: any) {
      showToast(err?.message || 'Could not record client feedback.');
    } finally {
      setSavingFeedback(false);
    }
  };

  const filteredJobs = useMemo(() => {
    const q = jobSearch.trim().toLowerCase();
    const list = details?.activeJobs || [];
    if (!q) return list;
    return list.filter((j) =>
      [j.jobCode, j.position, j.location, j.workMode, j.salary].filter(Boolean).some((v) => String(v).toLowerCase().includes(q))
    );
  }, [details?.activeJobs, jobSearch]);

  const ov = details?.overview;
  const kpis = details?.kpis;

  return (
    <div className="min-h-screen bg-[#F5F7FA] flex flex-col font-sans text-slate-900">
      <Header />

      {toast && (
        <div className="fixed bottom-5 right-5 z-[400] px-4 py-3 rounded-xl bg-slate-900 text-white text-xs font-bold shadow-lg">
          {toast}
        </div>
      )}

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 pt-24 pb-16">
        {/* Top Action Bar */}
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs text-slate-500 font-semibold">
            <Link href="/clients" className="hover:text-[#3563E9]">← Back to Clients</Link>
            <span>/</span>
            <span className="text-slate-900 font-bold">{ov?.name || 'Client Details'}</span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canUploadJd && ov && (
              <Link
                href={`/jobs/create?client=${encodeURIComponent(ov.name)}`}
                className="px-3.5 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold shadow-2xs"
              >
                + Upload JD
              </Link>
            )}
            {ov && details && details.activeJobs.length > 0 && (
              <button
                type="button"
                onClick={openSubmitCandidateModal}
                className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold shadow-2xs cursor-pointer"
              >
                + Submit Candidate
              </button>
            )}
            {isAdmin && ov && (
              <button
                type="button"
                onClick={openEditProfile}
                className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shadow-2xs cursor-pointer"
              >
                Edit Client Profile
              </button>
            )}
            <button
              type="button"
              onClick={loadClientDetails}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
            >
              ↻ Refresh
            </button>
          </div>
        </div>

        {isLoading ? (
          <div className="bg-white rounded-3xl border border-[#EAECF0] p-14 text-center text-sm text-slate-500">
            Loading client profile, jobs, submissions, and performance...
          </div>
        ) : error || !details || !ov || !kpis ? (
          <div className="bg-white rounded-3xl border border-rose-200 p-12 text-center">
            <h2 className="text-lg font-bold text-rose-800">{error || 'Client not found'}</h2>
            <Link href="/clients" className="mt-4 inline-flex px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold">
              Return to Clients
            </Link>
          </div>
        ) : (
          <>
            {/* Client Hero Banner */}
            <div className="bg-white border border-[#EAECF0] rounded-3xl p-6 shadow-2xs mb-6 flex flex-col lg:flex-row lg:items-center justify-between gap-5">
              <div className="flex items-start gap-4 min-w-0">
                <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#3563E9] to-indigo-700 text-white font-black text-xl flex items-center justify-center shrink-0">
                  {ov.name.charAt(0).toUpperCase()}
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {ov.clientCode && (
                      <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 font-mono text-[11px] font-bold text-slate-700">
                        {ov.clientCode}
                      </span>
                    )}
                    <span className="px-2.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-extrabold uppercase">
                      {ov.status}
                    </span>
                    <span className="px-2.5 py-0.5 rounded-full bg-blue-50 border border-blue-200 text-[#3563E9] text-[10px] font-bold">
                      Agreement: {ov.agreementStatus || 'ACTIVE'}
                    </span>
                  </div>
                  <h1 className="text-2xl font-black text-slate-900 truncate">{ov.name}</h1>
                  <p className="text-xs text-slate-500 flex flex-wrap items-center gap-2">
                    <span>{ov.industry || 'Enterprise Client'}</span>
                    {ov.location && <span>• {ov.location}</span>}
                    {ov.paymentTerms && <span>• Payment: <strong>{ov.paymentTerms}</strong></span>}
                    <span>• Replacement: <strong>{ov.replacementPeriodDays ?? 90} days</strong></span>
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 shrink-0 text-center">
                <div className="rounded-2xl bg-slate-50 border border-slate-200 px-3.5 py-2.5">
                  <div className="text-lg font-black text-slate-900">{kpis.activeJobs}</div>
                  <div className="text-[10px] font-bold text-slate-500">Active Jobs</div>
                </div>
                <div className="rounded-2xl bg-blue-50/80 border border-blue-200 px-3.5 py-2.5">
                  <div className="text-lg font-black text-[#3563E9]">{kpis.totalSubmissions}</div>
                  <div className="text-[10px] font-bold text-[#3563E9]">Submissions</div>
                </div>
                <div className="rounded-2xl bg-emerald-50 border border-emerald-200 px-3.5 py-2.5">
                  <div className="text-lg font-black text-emerald-700">{kpis.selectedCandidates}</div>
                  <div className="text-[10px] font-bold text-emerald-700">Selected</div>
                </div>
                <div className="rounded-2xl bg-teal-50 border border-teal-200 px-3.5 py-2.5">
                  <div className="text-lg font-black text-teal-700">{kpis.joinedCandidates}</div>
                  <div className="text-[10px] font-bold text-teal-700">Joined</div>
                </div>
                <div className="rounded-2xl bg-amber-50 border border-amber-200 px-3.5 py-2.5">
                  <div className="text-lg font-black text-amber-700">{kpis.pendingFeedback}</div>
                  <div className="text-[10px] font-bold text-amber-700">Pending Feedback</div>
                </div>
              </div>
            </div>

            {/* Section Navigation Tabs */}
            <div className="flex flex-wrap gap-2 mb-6">
              {[
                { id: 'overview', label: 'Client Overview & Commercials' },
                { id: 'jobs', label: `Active Jobs (${details.activeJobs.length})` },
                { id: 'pipeline', label: 'Pipeline (All JDs)' },
                { id: 'submissions', label: `Submitted Candidates (${details.submittedCandidates.length})` },
                { id: 'feedback', label: `Feedback History (${details.feedbackHistory.length})` },
                { id: 'performance', label: 'Client Performance' },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id as any)}
                  className={`px-4 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer ${activeTab === t.id
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* TAB 1: CLIENT OVERVIEW */}
            {activeTab === 'overview' && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-2xs space-y-3 text-xs">
                  <h2 className="text-sm font-extrabold text-slate-900 border-b border-slate-100 pb-2">
                    Company Information
                  </h2>
                  <div><span className="text-slate-400 block">Company Name</span><strong>{ov.name}</strong></div>
                  <div><span className="text-slate-400 block">Industry</span><strong>{ov.industry || 'Not specified'}</strong></div>
                  <div><span className="text-slate-400 block">Location / HQ</span><strong>{ov.location || 'Not specified'}</strong></div>
                  <div><span className="text-slate-400 block">Website</span><strong>{ov.website || '—'}</strong></div>
                  <div><span className="text-slate-400 block">Company Size / Tax ID</span><strong>{[ov.companySize, ov.gstNumber].filter(Boolean).join(' • ') || '—'}</strong></div>
                  <div><span className="text-slate-400 block">Address</span><span className="text-slate-700">{ov.address || '—'}</span></div>
                </div>

                <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-2xs space-y-3 text-xs">
                  <h2 className="text-sm font-extrabold text-slate-900 border-b border-slate-100 pb-2">
                    Client Contact Persons ({ov.contacts?.length || 0})
                  </h2>
                  {ov.contacts && ov.contacts.length > 0 ? (
                    <div className="space-y-2.5">
                      {ov.contacts.map((c) => (
                        <div key={c.id} className="p-3 rounded-xl bg-slate-50 border border-slate-200/80 space-y-1">
                          <div className="flex items-center justify-between">
                            <strong className="text-slate-900">{c.name}</strong>
                            {c.isPrimary && (
                              <span className="px-2 py-0.5 rounded bg-blue-50 text-[#3563E9] text-[10px] font-bold">
                                Primary
                              </span>
                            )}
                          </div>
                          {c.designation && <div className="text-slate-500">{c.designation}</div>}
                          {c.email && <div className="text-slate-700">Email: {c.email}</div>}
                          {c.phone && <div className="text-slate-700">Phone: {c.phone}</div>}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-slate-400">No contact persons added yet.</p>
                  )}
                </div>

                <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-2xs space-y-3 text-xs">
                  <h2 className="text-sm font-extrabold text-slate-900 border-b border-slate-100 pb-2">
                    Agreements, Payment &amp; Replacement Period
                  </h2>
                  <div><span className="text-slate-400 block">Agreement Status</span><strong className="text-emerald-700">{ov.agreementStatus || 'ACTIVE'}</strong></div>
                  <div>
                    <span className="text-slate-400 block">Agreement Validity</span>
                    <strong>
                      {ov.agreementStartDate ? ov.agreementStartDate.slice(0, 10) : 'Not set'} →{' '}
                      {ov.agreementEndDate ? ov.agreementEndDate.slice(0, 10) : 'Ongoing'}
                    </strong>
                  </div>
                  <div><span className="text-slate-400 block">Payment Terms</span><strong>{ov.paymentTerms || 'Net 30'}</strong></div>
                  <div><span className="text-slate-400 block">Commercial Fee Terms</span><strong>{ov.commercialTerms || 'Standard Agreement'}</strong></div>
                  <div>
                    <span className="text-slate-400 block">Replacement Period</span>
                    <strong className="text-[#3563E9]">{ov.replacementPeriodDays ?? 90} Days</strong>
                  </div>
                  {ov.replacementTerms && (
                    <div><span className="text-slate-400 block">Replacement Conditions</span><p className="text-slate-700">{ov.replacementTerms}</p></div>
                  )}
                  {ov.notes && (
                    <div className="pt-2 border-t border-slate-100">
                      <span className="text-slate-400 block">Notes</span>
                      <p className="text-slate-700">{ov.notes}</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 2: ACTIVE JOBS */}
            {activeTab === 'jobs' && (
              <div className="space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <h2 className="text-sm font-extrabold uppercase tracking-wider text-slate-600">
                    Jobs Linked to {ov.name} ({filteredJobs.length})
                  </h2>
                  <input
                    type="text"
                    value={jobSearch}
                    onChange={(e) => setJobSearch(e.target.value)}
                    placeholder="Filter client jobs..."
                    className="w-full sm:w-72 px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-xs outline-none focus:border-[#3563E9]"
                  />
                </div>

                {filteredJobs.length === 0 ? (
                  <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-xs text-slate-500">
                    No jobs linked to this client yet.
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {filteredJobs.map((job) => (
                      <div
                        key={job.id}
                        onClick={() => router.push(`/clients/${encodeURIComponent(clientId)}/jobs/${encodeURIComponent(job.id)}`)}
                        className="rounded-2xl bg-white border border-slate-200 hover:border-[#3563E9] p-5 shadow-2xs cursor-pointer transition-all space-y-3"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            {job.jobCode && <span className="font-mono text-[10px] font-bold text-slate-500">{job.jobCode}</span>}
                            <h3 className="text-base font-extrabold text-slate-900">{job.position}</h3>
                            <p className="text-xs text-slate-500">
                              {[job.location, job.workMode, job.salary].filter(Boolean).join(' • ') || 'Standard Terms'}
                            </p>
                          </div>
                          {(() => {
                            const currentBucket = normalizeJobStatusBucket(job.status);
                            const isBusy = busyStatusJobId === job.id;
                            const statusOptions: Array<{
                              key: 'active' | 'paused' | 'closed';
                              label: string;
                              activeClass: string;
                            }> = [
                                { key: 'active', label: 'Active', activeClass: 'bg-emerald-600 text-white shadow-2xs' },
                                { key: 'paused', label: 'Hold', activeClass: 'bg-amber-500 text-white shadow-2xs' },
                                { key: 'closed', label: 'Closed', activeClass: 'bg-rose-600 text-white shadow-2xs' },
                              ];
                            return (
                              <div
                                role="group"
                                aria-label="Job status toggle"
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center rounded-lg bg-slate-100 p-0.5 border border-slate-200 shrink-0"
                              >
                                {statusOptions.map((opt) => {
                                  const isSelected = currentBucket === opt.key;
                                  return (
                                    <button
                                      key={opt.key}
                                      type="button"
                                      disabled={isBusy}
                                      aria-pressed={isSelected}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleToggleJobStatus(job, opt.key);
                                      }}
                                      className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wide transition-all cursor-pointer disabled:opacity-60 ${isSelected
                                          ? opt.activeClass
                                          : 'text-slate-600 hover:text-slate-900 hover:bg-white/80'
                                        }`}
                                    >
                                      {opt.label}
                                    </button>
                                  );
                                })}
                              </div>
                            );
                          })()}
                        </div>
                        <div className="grid grid-cols-4 gap-1.5 text-center text-[10px]">
                          <div className="rounded-lg bg-slate-50 p-2"><strong className="block text-sm text-slate-900">{job.applicationsCount}</strong>Apps</div>
                          <div className="rounded-lg bg-blue-50 p-2"><strong className="block text-sm text-[#3563E9]">{job.submissionsCount}</strong>Sub</div>
                          <div className="rounded-lg bg-emerald-50 p-2"><strong className="block text-sm text-emerald-700">{job.selectedCount}</strong>Selected</div>
                          <div className="rounded-lg bg-amber-50 p-2"><strong className="block text-sm text-amber-700">{job.pendingFeedbackCount}</strong>Pending FB</div>
                        </div>
                        <div className="pt-2.5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs font-bold" onClick={(e) => e.stopPropagation()}>
                          <div className="flex items-center gap-2">
                            <Link
                              href={`/clients/${encodeURIComponent(clientId)}/jobs/${encodeURIComponent(job.id)}`}
                              className="text-[#3563E9] hover:underline"
                            >
                              Open Pipeline
                            </Link>
                            <span className="text-slate-300">|</span>
                            <Link href={`/jobs/${job.id}`} className="text-slate-700 hover:text-slate-900">
                              Details
                            </Link>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={busyJdId === job.id}
                              onClick={() => handleDownloadJobJd(job)}
                              className="px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800 text-[11px] font-bold disabled:opacity-50 cursor-pointer inline-flex items-center gap-1"
                              title="Download Original Uploaded JD"
                            >
                              <span>↓</span>
                              <span>{busyJdId === job.id ? 'Downloading...' : 'Download JD'}</span>
                            </button>
                            {missingJdId === job.id && (
                              <label className="px-2.5 py-1 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-800 text-[11px] font-bold cursor-pointer inline-flex items-center">
                                <input
                                  type="file"
                                  accept=".pdf,.doc,.docx,.txt,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
                                  className="hidden"
                                  disabled={uploadingJdId === job.id}
                                  onChange={(ev) => handleAttachMissingJobJd(job, ev)}
                                />
                                <span>{uploadingJdId === job.id ? 'Uploading...' : 'Attach JD'}</span>
                              </label>
                            )}
                            <Link
                              href={`/jobs/${job.id}/candidates`}
                              className="px-2.5 py-1 rounded-lg bg-[#EFF4FF] hover:bg-[#E0EAFF] text-[#3563E9] text-[11px] font-bold"
                            >
                              Evaluated CVs
                            </Link>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TAB 2B: COMMON PIPELINE ACROSS ALL JDS FOR THIS CLIENT */}
            {activeTab === 'pipeline' && (
              <ClientPipelineBoard
                clientId={clientId}
                clientName={ov.name}
                clientJobs={details.activeJobs}
                onNotify={showToast}
              />
            )}

            {/* TAB 3: SUBMITTED CANDIDATES & RESPONSE TRACKING */}
            {activeTab === 'submissions' && (
              <div className="bg-white border border-slate-200 rounded-2xl shadow-2xs overflow-hidden">
                <div className="p-4 border-b border-slate-100 flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-extrabold text-slate-900">Submitted Candidates &amp; Response Tracking</h2>
                    <p className="text-xs text-slate-500">Track client feedback responses cleanly for every submitted application.</p>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-500">
                        <th className="px-4 py-3">Candidate</th>
                        <th className="px-4 py-3">Job Role</th>
                        <th className="px-4 py-3 text-center">Score</th>
                        <th className="px-4 py-3">Pipeline Stage</th>
                        <th className="px-4 py-3">Client Response</th>
                        <th className="px-4 py-3">Submitted</th>
                        <th className="px-4 py-3 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {details.submittedCandidates.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="px-6 py-10 text-center text-slate-400">
                            No candidates submitted to this client yet.
                          </td>
                        </tr>
                      ) : (
                        details.submittedCandidates.map((sub) => (
                          <tr key={sub.id} className="hover:bg-slate-50/70">
                            <td className="px-4 py-3">
                              <Link href={`/candidates/${sub.candidateId}`} className="font-bold text-slate-900 hover:text-[#3563E9]">
                                {sub.candidateName}
                              </Link>
                              <div className="text-[11px] text-slate-500">{sub.candidateEmail || sub.candidatePhone || ''}</div>
                            </td>
                            <td className="px-4 py-3">
                              <div className="font-semibold text-slate-800">{sub.jobTitle}</div>
                              {sub.applicationCode && <div className="text-[10px] font-mono text-slate-400">{sub.applicationCode}</div>}
                            </td>
                            <td className="px-4 py-3 text-center font-mono font-bold">
                              {sub.atsScore !== null && sub.atsScore !== undefined ? `${sub.atsScore}%` : '—'}
                            </td>
                            <td className="px-4 py-3">
                              <span className="px-2 py-0.5 rounded bg-slate-100 font-bold text-[11px] text-slate-700">
                                {sub.applicationStage}
                              </span>
                            </td>
                            <td className="px-4 py-3">
                              {sub.feedbackPending ? (
                                <span className="px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-extrabold">
                                  Pending Feedback
                                </span>
                              ) : (
                                <div>
                                  <span className="px-2.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-extrabold">
                                    {sub.latestFeedback?.decision || sub.submissionStatus}
                                  </span>
                                  {sub.latestFeedback?.comments && (
                                    <div className="text-[11px] text-slate-500 mt-0.5 truncate max-w-[200px]">
                                      {sub.latestFeedback.comments}
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className="px-4 py-3 text-slate-500">
                              {new Date(sub.submittedAt).toLocaleDateString('en-GB')}
                            </td>
                            <td className="px-4 py-3 text-right">
                              <button
                                type="button"
                                onClick={() => {
                                  setFeedbackModalTarget(sub);
                                  setFbDecision('SHORTLISTED');
                                }}
                                className="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold cursor-pointer"
                              >
                                Record Feedback
                              </button>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* TAB 4: CLIENT FEEDBACK HISTORY */}
            {activeTab === 'feedback' && (() => {
              const allFb = details.feedbackHistory || [];
              const screenedFbCount = allFb.filter((f) => f.feedbackType === 'SCREENED_STAGE' || f.decision === 'SCREENED').length;
              const clientFbCount = allFb.length - screenedFbCount;
              const visibleFeedbacks = allFb.filter((f) => {
                const isScreenedEntry = f.feedbackType === 'SCREENED_STAGE' || f.decision === 'SCREENED';
                if (feedbackFilter === 'screened') return isScreenedEntry;
                if (feedbackFilter === 'client') return !isScreenedEntry;
                return true;
              });

              return (
                <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-2xs space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
                    <div>
                      <h2 className="text-sm font-extrabold text-slate-900">
                        Feedback &amp; Screened Activity ({visibleFeedbacks.length})
                      </h2>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        Shows every candidate added in the Screened phase along with date, time, and client feedback history.
                      </p>
                    </div>
                    <div className="inline-flex rounded-xl bg-slate-100 p-1 text-[11px] font-bold">
                      {[
                        { id: 'all', label: `All (${allFb.length})` },
                        { id: 'screened', label: `Screened (${screenedFbCount})` },
                        { id: 'client', label: `Client Feedback (${clientFbCount})` },
                      ].map((chip) => (
                        <button
                          key={chip.id}
                          type="button"
                          onClick={() => setFeedbackFilter(chip.id as any)}
                          className={`px-3 py-1 rounded-lg cursor-pointer transition-colors ${feedbackFilter === chip.id
                              ? 'bg-white text-slate-900 shadow-2xs'
                              : 'text-slate-600 hover:text-slate-900'
                            }`}
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {visibleFeedbacks.length === 0 ? (
                    <p className="text-xs text-slate-400 py-8 text-center">
                      No screened candidates or client feedback recorded yet.
                    </p>
                  ) : (
                    visibleFeedbacks.map((fb) => {
                      const isScreenedEntry = fb.feedbackType === 'SCREENED_STAGE' || fb.decision === 'SCREENED';
                      const dt = new Date(fb.createdAt);
                      const dateStr = Number.isFinite(dt.getTime())
                        ? dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
                        : '—';
                      const timeStr = Number.isFinite(dt.getTime())
                        ? dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                        : '—';

                      return (
                        <div key={fb.id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 text-xs space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Link
                                href={`/candidates/${encodeURIComponent(fb.candidateId)}`}
                                className="font-extrabold text-slate-900 hover:text-[#3563E9]"
                              >
                                {fb.candidateName}
                              </Link>
                              <span className="text-slate-400">•</span>
                              <span className="font-semibold text-slate-700">{fb.jobTitle}</span>
                              {fb.roundName && (
                                <span
                                  className={`px-2 py-0.5 rounded text-[10px] font-bold ${isScreenedEntry
                                      ? 'bg-rose-50 text-rose-700 border border-rose-200'
                                      : 'bg-indigo-50 text-indigo-700'
                                    }`}
                                >
                                  {fb.roundName}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-600 text-[10px] font-bold">
                                {dateStr} · {timeStr}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-extrabold border ${isScreenedEntry
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                    : 'bg-blue-50 border-blue-200 text-[#3563E9]'
                                  }`}
                              >
                                {fb.decision || 'REVIEWED'}
                              </span>
                              {fb.rating ? <span className="font-mono font-bold text-amber-600">{fb.rating}/5 ★</span> : null}
                            </div>
                          </div>
                          {fb.comments && <p className="text-slate-700">{fb.comments}</p>}
                          {fb.rejectionReason && (
                            <p className="text-rose-700 font-semibold">Rejection Reason: {fb.rejectionReason}</p>
                          )}
                          <div className="text-[11px] text-slate-500">
                            {isScreenedEntry ? 'Added By' : 'Reviewer'}:{' '}
                            <span className="font-semibold text-slate-700">{fb.reviewerName || 'Recruiter'}</span> •{' '}
                            <span>Date: {dateStr}</span> • <span>Time: {timeStr}</span>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              );
            })()}

            {/* TAB 5: CLIENT-WISE RECRUITMENT PERFORMANCE */}
            {activeTab === 'performance' && (
              <div className="space-y-6">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                  <div className="bg-white border border-slate-200 rounded-2xl p-4">
                    <div className="text-[11px] font-bold uppercase text-slate-400">Feedback Response Rate</div>
                    <div className="text-2xl font-black text-[#3563E9] mt-1">{kpis.responseRatePct}%</div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-2xl p-4">
                    <div className="text-[11px] font-bold uppercase text-slate-400">Submission → Select Rate</div>
                    <div className="text-2xl font-black text-emerald-700 mt-1">{kpis.selectionRatePct}%</div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-2xl p-4">
                    <div className="text-[11px] font-bold uppercase text-slate-400">Avg ATS Match Score</div>
                    <div className="text-2xl font-black text-slate-900 mt-1">{kpis.avgMatchScore}%</div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-2xl p-4">
                    <div className="text-[11px] font-bold uppercase text-slate-400">Avg Client Turnaround</div>
                    <div className="text-2xl font-black text-indigo-700 mt-1">
                      {kpis.avgFeedbackTurnaroundDays !== null ? `${kpis.avgFeedbackTurnaroundDays}d` : '—'}
                    </div>
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-2xl shadow-2xs overflow-hidden">
                  <div className="p-4 border-b border-slate-100">
                    <h2 className="text-sm font-extrabold text-slate-900">Job-Wise Client Performance</h2>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-500">
                          <th className="px-4 py-3">Job</th>
                          <th className="px-4 py-3 text-center">Openings</th>
                          <th className="px-4 py-3 text-center">Apps</th>
                          <th className="px-4 py-3 text-center">Submitted</th>
                          <th className="px-4 py-3 text-center">Selected</th>
                          <th className="px-4 py-3 text-center">Joined</th>
                          <th className="px-4 py-3 text-center">Pending FB</th>
                          <th className="px-4 py-3 text-center">Fill Rate</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {details.performance.byJob.map((row) => (
                          <tr key={row.id}>
                            <td className="px-4 py-3 font-bold text-slate-900">
                              {row.jobCode ? `${row.jobCode} - ` : ''}{row.position}
                            </td>
                            <td className="px-4 py-3 text-center">{row.openingsCount}</td>
                            <td className="px-4 py-3 text-center">{row.applicationsCount}</td>
                            <td className="px-4 py-3 text-center font-bold text-[#3563E9]">{row.submissionsCount}</td>
                            <td className="px-4 py-3 text-center font-bold text-emerald-700">{row.selectedCount}</td>
                            <td className="px-4 py-3 text-center font-bold text-teal-700">{row.joinedCount}</td>
                            <td className="px-4 py-3 text-center font-bold text-amber-700">{row.pendingFeedbackCount}</td>
                            <td className="px-4 py-3 text-center font-mono font-bold">{row.fillRatePct}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </main>

      {/* EDIT CLIENT PROFILE MODAL */}
      {editModalOpen && (
        <div className="fixed inset-0 z-[350] flex items-center justify-center bg-slate-950/60 p-4">
          <form
            onSubmit={handleSaveProfile}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl border border-slate-200 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h2 className="text-base font-extrabold text-slate-900">Edit Client Profile &amp; Commercial Terms</h2>
              <button type="button" onClick={() => setEditModalOpen(false)} className="text-xl text-slate-400 cursor-pointer">×</button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="font-bold text-slate-700 block mb-1">Company Name *</label>
                <input required value={formState.name || ''} onChange={(e) => setFormState({ ...formState, name: e.target.value })} className="w-full rounded-xl border border-slate-200 px-3 py-2" />
              </div>
              <div>
                <label className="font-bold text-slate-700 block mb-1">Industry</label>
                <input value={formState.industry || ''} onChange={(e) => setFormState({ ...formState, industry: e.target.value })} className="w-full rounded-xl border border-slate-200 px-3 py-2" />
              </div>
              <div>
                <label className="font-bold text-slate-700 block mb-1">Location / HQ</label>
                <input value={formState.location || ''} onChange={(e) => setFormState({ ...formState, location: e.target.value })} className="w-full rounded-xl border border-slate-200 px-3 py-2" />
              </div>
              <div>
                <label className="font-bold text-slate-700 block mb-1">Website</label>
                <input value={formState.website || ''} onChange={(e) => setFormState({ ...formState, website: e.target.value })} className="w-full rounded-xl border border-slate-200 px-3 py-2" />
              </div>
              <div>
                <label className="font-bold text-slate-700 block mb-1">Payment Terms</label>
                <input value={formState.paymentTerms || ''} onChange={(e) => setFormState({ ...formState, paymentTerms: e.target.value })} placeholder="Net 30" className="w-full rounded-xl border border-slate-200 px-3 py-2" />
              </div>
              <div>
                <label className="font-bold text-slate-700 block mb-1">Replacement Period (Days)</label>
                <input type="number" min={0} max={365} value={formState.replacementPeriodDays || '90'} onChange={(e) => setFormState({ ...formState, replacementPeriodDays: e.target.value })} className="w-full rounded-xl border border-slate-200 px-3 py-2" />
              </div>
              <div>
                <label className="font-bold text-slate-700 block mb-1">Agreement Status</label>
                <select value={formState.agreementStatus || 'ACTIVE'} onChange={(e) => setFormState({ ...formState, agreementStatus: e.target.value })} className="w-full rounded-xl border border-slate-200 px-3 py-2 font-semibold">
                  <option value="ACTIVE">ACTIVE</option>
                  <option value="PENDING_RENEWAL">PENDING RENEWAL</option>
                  <option value="EXPIRED">EXPIRED</option>
                  <option value="ON_HOLD">ON HOLD</option>
                </select>
              </div>
              <div>
                <label className="font-bold text-slate-700 block mb-1">Commercial Fee Terms</label>
                <input value={formState.commercialTerms || ''} onChange={(e) => setFormState({ ...formState, commercialTerms: e.target.value })} placeholder="e.g. 8.33% annual CTC" className="w-full rounded-xl border border-slate-200 px-3 py-2" />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <span className="font-bold text-slate-800">Contact Persons</span>
                <button
                  type="button"
                  onClick={() =>
                    setContactsList([...contactsList, { id: `c-${Date.now()}`, name: '', designation: '', email: '', phone: '', isPrimary: false }])
                  }
                  className="text-[11px] font-bold text-[#3563E9] cursor-pointer"
                >
                  + Add Contact
                </button>
              </div>
              <div className="space-y-2">
                {contactsList.map((ct, idx) => (
                  <div key={ct.id} className="grid grid-cols-1 sm:grid-cols-4 gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                    <input
                      placeholder="Name"
                      value={ct.name}
                      onChange={(e) => {
                        const copy = [...contactsList];
                        copy[idx] = { ...ct, name: e.target.value };
                        setContactsList(copy);
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                    />
                    <input
                      placeholder="Designation"
                      value={ct.designation || ''}
                      onChange={(e) => {
                        const copy = [...contactsList];
                        copy[idx] = { ...ct, designation: e.target.value };
                        setContactsList(copy);
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                    />
                    <input
                      placeholder="Email"
                      value={ct.email || ''}
                      onChange={(e) => {
                        const copy = [...contactsList];
                        copy[idx] = { ...ct, email: e.target.value };
                        setContactsList(copy);
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                    />
                    <input
                      placeholder="Phone"
                      value={ct.phone || ''}
                      onChange={(e) => {
                        const copy = [...contactsList];
                        copy[idx] = { ...ct, phone: e.target.value };
                        setContactsList(copy);
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5"
                    />
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
              <button type="button" onClick={() => setEditModalOpen(false)} className="px-4 py-2 rounded-xl bg-slate-100 font-bold cursor-pointer">
                Cancel
              </button>
              <button type="submit" disabled={savingProfile} className="px-5 py-2 rounded-xl bg-[#3563E9] text-white font-bold cursor-pointer">
                {savingProfile ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* SUBMIT CANDIDATE MODAL */}
      {submitModalOpen && details && (
        <div className="fixed inset-0 z-[350] flex items-center justify-center bg-slate-950/60 p-4">
          <form onSubmit={handleCreateSubmission} className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl border border-slate-200 space-y-4 text-xs">
            <h2 className="text-base font-extrabold text-slate-900">Submit Candidate to {ov?.name}</h2>
            <div>
              <label className="font-bold text-slate-700 block mb-1">Job Opening *</label>
              <select required value={subJobId} onChange={(e) => setSubJobId(e.target.value)} className="w-full rounded-xl border border-slate-200 px-3 py-2 font-semibold">
                {details.activeJobs.map((j) => (
                  <option key={j.id} value={j.id}>{j.position}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="font-bold text-slate-700 block mb-1">Candidate *</label>
              <select required value={subCandidateId} onChange={(e) => setSubCandidateId(e.target.value)} className="w-full rounded-xl border border-slate-200 px-3 py-2 font-semibold">
                <option value="">Select candidate...</option>
                {availableCandidates.map((c) => (
                  <option key={c.id} value={c.id}>{c.name} {c.email ? `(${c.email})` : ''}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="font-bold text-slate-700 block mb-1">Submission Notes</label>
              <textarea rows={2} value={subNotes} onChange={(e) => setSubNotes(e.target.value)} className="w-full rounded-xl border border-slate-200 px-3 py-2" />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button type="button" onClick={() => setSubmitModalOpen(false)} className="px-4 py-2 rounded-xl bg-slate-100 font-bold cursor-pointer">Cancel</button>
              <button type="submit" disabled={submittingCand} className="px-4 py-2 rounded-xl bg-emerald-600 text-white font-bold cursor-pointer">
                {submittingCand ? 'Submitting...' : 'Submit Candidate'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* RECORD CLIENT FEEDBACK MODAL */}
      {feedbackModalTarget && (
        <div className="fixed inset-0 z-[350] flex items-center justify-center bg-slate-950/60 p-4">
          <form onSubmit={handleSaveFeedback} className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl border border-slate-200 space-y-3 text-xs">
            <h2 className="text-base font-extrabold text-slate-900">Record Client Response — {feedbackModalTarget.candidateName}</h2>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="font-bold text-slate-700 block mb-1">Client Decision *</label>
                <select value={fbDecision} onChange={(e) => setFbDecision(e.target.value)} className="w-full rounded-xl border border-slate-200 px-3 py-2 font-bold">
                  <option value="SHORTLISTED">SHORTLISTED</option>
                  <option value="INTERVIEW">INTERVIEW</option>
                  <option value="SELECTED">SELECTED</option>
                  <option value="ON_HOLD">ON HOLD</option>
                  <option value="REJECTED">REJECTED</option>
                </select>
              </div>
              <div>
                <label className="font-bold text-slate-700 block mb-1">Rating (1-5)</label>
                <select value={fbRating} onChange={(e) => setFbRating(e.target.value)} className="w-full rounded-xl border border-slate-200 px-3 py-2 font-bold">
                  {[5, 4, 3, 2, 1].map((n) => <option key={n} value={String(n)}>{n} Stars</option>)}
                </select>
              </div>
            </div>
            <div>
              <label className="font-bold text-slate-700 block mb-1">Round / Stage Reviewed</label>
              <input value={fbRound} onChange={(e) => setFbRound(e.target.value)} placeholder="e.g. Client Technical Evaluation" className="w-full rounded-xl border border-slate-200 px-3 py-2" />
            </div>
            <div>
              <label className="font-bold text-slate-700 block mb-1">Also Move Pipeline Stage (Optional)</label>
              <select value={fbNextStage} onChange={(e) => setFbNextStage(e.target.value)} className="w-full rounded-xl border border-slate-200 px-3 py-2 font-semibold">
                <option value="">Keep current stage</option>
                <option value="CLIENT_REVIEW">Client Review</option>
                <option value="INTERVIEW_IN_PROGRESS">Interview in Progress</option>
                <option value="SELECTED">Selected (Admin/TL)</option>
                <option value="REJECTED">Rejected</option>
                <option value="ON_HOLD">On Hold</option>
              </select>
            </div>
            <div>
              <label className="font-bold text-slate-700 block mb-1">Client Comments</label>
              <textarea rows={2} value={fbComments} onChange={(e) => setFbComments(e.target.value)} className="w-full rounded-xl border border-slate-200 px-3 py-2" />
            </div>
            {(fbDecision === 'REJECTED' || fbNextStage === 'REJECTED') && (
              <div>
                <label className="font-bold text-rose-700 block mb-1">Rejection Reason *</label>
                <input required value={fbRejectionReason} onChange={(e) => setFbRejectionReason(e.target.value)} placeholder="Mandatory rejection reason" className="w-full rounded-xl border border-rose-200 px-3 py-2" />
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button type="button" onClick={() => setFeedbackModalTarget(null)} className="px-4 py-2 rounded-xl bg-slate-100 font-bold cursor-pointer">Cancel</button>
              <button type="submit" disabled={savingFeedback} className="px-4 py-2 rounded-xl bg-slate-900 text-white font-bold cursor-pointer">
                {savingFeedback ? 'Saving...' : 'Save Response'}
              </button>
            </div>
          </form>
        </div>
      )}

      <Footer />
    </div>
  );
}
