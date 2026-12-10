'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';
import { getResolvedBackendUrl } from '@/lib/backendUrl';
import { downloadOriginalJd, MissingOriginalJdError, uploadOriginalJd } from '@/lib/downloadJdDocument';
import CandidateLinkModal from '@/components/CandidateLinkModal';
import EditJobModal from '@/components/jobs/EditJobModal';
import AssignRecruitersModal from '@/components/jobs/AssignRecruitersModal';

interface Requirement {
  id: string;
  requirement: string;
  category: string;
  is_mandatory: boolean;
  weight: number;
}

interface AssignedRecruiter {
  id: string;
  userId: string;
  name: string;
  email?: string | null;
  role?: string;
  assignmentRole: string;
  assignedAt?: string;
}

interface ApplicationRow {
  id: string;
  applicationCode?: string | null;
  candidateId: string;
  candidateCode?: string | null;
  candidateName: string;
  candidateEmail?: string | null;
  candidatePhone?: string | null;
  location?: string | null;
  experience?: string | null;
  currentTitle?: string | null;
  currentStage: string;
  outcome?: string | null;
  source?: string | null;
  stageEnteredAt?: string | null;
  status: string;
  matchScore?: number | null;
  decision?: string;
  assignedRecruiterName?: string | null;
  updatedAt?: string;
}

interface JobDetail {
  id: string;
  jobCode?: string | null;
  clientId?: string | null;
  clientPortalId?: string | null;
  client: string;
  position: string;
  department?: string | null;
  location?: string | null;
  work_mode?: string | null;
  salary?: string | null;
  openingsCount?: number;
  priority?: string;
  minExperience?: number | null;
  maxExperience?: number | null;
  mandatorySkills?: string[];
  preferredSkills?: string[];
  skillsRequired?: string[];
  targetClosureDate?: string | null;
  pausedAt?: string | null;
  closedAt?: string | null;
  jd_text?: string | null;
  jd_file_url?: string | null;
  status: string;
  ownerId?: string | null;
  owner?: { id: string; name?: string | null; email: string; role: string } | null;
  user?: { id: string; name?: string | null; email: string; role: string } | null;
  created_at: string;
  updated_at?: string;
  requirements: Requirement[];
  assignedRecruiters?: AssignedRecruiter[];
  workedBy?: Array<{ id: string; name: string; email?: string; role?: string; action?: string; assignmentRole?: string; isCreator?: boolean }>;
  applicationsCount?: number;
  submittedCount?: number;
  selectedCount?: number;
  joinedCount?: number;
  remainingVacancies?: number;
  closureProgress?: number;
  applications?: ApplicationRow[];
  activityHistory?: Array<{
    id: string;
    action: string;
    summary: string;
    actorEmail?: string | null;
    createdAt: string;
  }>;
}

const STATUS_BADGE: Record<string, string> = {
  active: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  published: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  paused: 'bg-amber-50 text-amber-800 border-amber-200',
  draft: 'bg-slate-100 text-slate-700 border-slate-300',
  closed: 'bg-rose-50 text-rose-700 border-rose-200',
  archived: 'bg-slate-200 text-slate-600 border-slate-300',
};

const PRIORITY_BADGE: Record<string, string> = {
  URGENT: 'bg-rose-50 text-rose-700 border-rose-200',
  HIGH: 'bg-orange-50 text-orange-700 border-orange-200',
  MEDIUM: 'bg-blue-50 text-blue-700 border-blue-200',
  LOW: 'bg-slate-100 text-slate-600 border-slate-200',
};

export default function JobDetailPage() {
  const params = useParams();
  const router = useRouter();
  const { token, isLoading: authLoading } = useAuth();
  const jobId = String(params.id || '');

  const [job, setJob] = useState<JobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [isCandidateLinkOpen, setIsCandidateLinkOpen] = useState(false);
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isAssignOpen, setIsAssignOpen] = useState(false);
  const [appSearch, setAppSearch] = useState('');
  const [stageFilter, setStageFilter] = useState('ALL');
  const [jdExpanded, setJdExpanded] = useState(false);
  const [missingJdBinary, setMissingJdBinary] = useState(false);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const fetchJob = useCallback(async () => {
    if (!jobId) return;
    try {
      setLoading(true);
      setErrorMsg('');
      const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
      const data = await fetchApi<{ job?: JobDetail; error?: string }>(
        `/api/jobs/${encodeURIComponent(jobId)}`,
        { cache: 'no-store' },
        authToken
      );
      if (!data?.job) {
        throw new Error(data?.error || 'Job requisition not found');
      }
      setJob(data.job);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load job details');
    } finally {
      setLoading(false);
    }
  }, [jobId, token]);

  useEffect(() => {
    if (!authLoading && jobId) {
      fetchJob();
    }
  }, [authLoading, jobId, fetchJob]);

  const handleStatusUpdate = async (nextStatus: 'active' | 'paused' | 'closed' | 'draft') => {
    if (!job) return;
    setBusyAction(nextStatus);
    try {
      const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
      await fetchApi(
        `/api/jobs/${encodeURIComponent(job.id)}/status`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        },
        authToken
      );
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('tasknera_jobs_updated'));
        window.dispatchEvent(new Event('tasknera_portal_sync'));
      }
      showToast(`Job status updated to ${nextStatus.toUpperCase()}`);
      await fetchJob();
    } catch (err: any) {
      showToast(err?.message || 'Status update failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDuplicate = async () => {
    if (!job) return;
    setBusyAction('duplicate');
    try {
      const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
      const res = await fetchApi<{ job?: { id: string; jobCode?: string } }>(
        `/api/jobs/${encodeURIComponent(job.id)}/duplicate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'draft' }),
        },
        authToken
      );
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('tasknera_jobs_updated'));
      }
      if (res?.job?.id) {
        showToast(`Duplicated as ${res.job.jobCode || 'New Draft'}`);
        router.push(`/jobs/${res.job.id}`);
      }
    } catch (err: any) {
      showToast(err?.message || 'Could not duplicate job');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadOriginalJd = async () => {
    if (!job) return;
    setBusyAction('download_jd');
    setMissingJdBinary(false);
    try {
      const result = await downloadOriginalJd(job.id, {
        fallbackFileName: job.jd_file_url || job.position,
        token,
      });
      showToast(`Downloaded original JD: ${result.fileName}`);
    } catch (err: any) {
      if (err instanceof MissingOriginalJdError) {
        setMissingJdBinary(true);
      }
      showToast(err?.message || 'Original uploaded JD file is not available yet.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleAttachOriginalJd = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !job) return;
    setBusyAction('upload_jd');
    try {
      const res = await uploadOriginalJd(job.id, file, token);
      setMissingJdBinary(false);
      showToast(`Attached original JD: ${res.fileName}`);
      await fetchJob();
    } catch (err: any) {
      showToast(err?.message || 'Could not upload original JD file.');
    } finally {
      setBusyAction(null);
    }
  };

  const mandatorySkills = useMemo(() => {
    if (!job) return [];
    if (Array.isArray(job.mandatorySkills) && job.mandatorySkills.length > 0) return job.mandatorySkills;
    return (job.requirements || []).filter((r) => r.is_mandatory).map((r) => r.requirement);
  }, [job]);

  const preferredSkills = useMemo(() => {
    if (!job) return [];
    if (Array.isArray(job.preferredSkills) && job.preferredSkills.length > 0) return job.preferredSkills;
    return (job.requirements || []).filter((r) => !r.is_mandatory).map((r) => r.requirement);
  }, [job]);

  const filteredApplications = useMemo(() => {
    const apps = job?.applications || [];
    const q = appSearch.toLowerCase().trim();
    return apps.filter((a) => {
      const stageMatch = stageFilter === 'ALL' || String(a.currentStage).toUpperCase() === stageFilter;
      const textMatch =
        !q ||
        a.candidateName.toLowerCase().includes(q) ||
        String(a.candidateCode || '').toLowerCase().includes(q) ||
        String(a.candidateEmail || '').toLowerCase().includes(q) ||
        String(a.candidatePhone || '').toLowerCase().includes(q);
      return stageMatch && textMatch;
    });
  }, [job?.applications, appSearch, stageFilter]);

  const totalVacancies = Math.max(1, Number(job?.openingsCount || 1));
  const joinedCount = Number(job?.joinedCount || 0);
  const selectedCount = Number(job?.selectedCount || 0);
  const submittedCount = Number(job?.submittedCount || 0);
  const applicationsCount = Number(job?.applicationsCount || (job?.applications || []).length || 0);
  const closureProgress =
    typeof job?.closureProgress === 'number'
      ? job.closureProgress
      : Math.min(100, Math.round((joinedCount / totalVacancies) * 100));
  const remainingVacancies = Math.max(0, totalVacancies - joinedCount);

  const normalizedStatus = String(job?.status || 'active').toLowerCase();
  const priorityKey = String(job?.priority || 'MEDIUM').toUpperCase();
  const experienceLabel = useMemo(() => {
    if (!job) return 'Not Specified';
    if (job.minExperience !== null && job.minExperience !== undefined && job.maxExperience !== null && job.maxExperience !== undefined) {
      return `${job.minExperience} – ${job.maxExperience} yrs`;
    }
    if (job.minExperience !== null && job.minExperience !== undefined) {
      return `${job.minExperience}+ yrs`;
    }
    if (job.maxExperience !== null && job.maxExperience !== undefined) {
      return `Up to ${job.maxExperience} yrs`;
    }
    return 'Not Specified';
  }, [job]);

  const recruitersList = useMemo(() => {
    if (!job) return [];
    if (Array.isArray(job.assignedRecruiters) && job.assignedRecruiters.length > 0) {
      return job.assignedRecruiters;
    }
    return (job.workedBy || []).map((w) => ({
      id: w.id,
      userId: w.id,
      name: w.name,
      email: w.email || null,
      role: w.role || 'RECRUITER',
      assignmentRole: w.assignmentRole || (w.isCreator ? 'LEAD_RECRUITER' : 'RECRUITER'),
    }));
  }, [job]);

  const targetDateMeta = useMemo(() => {
    if (!job?.targetClosureDate) return null;
    const target = new Date(job.targetClosureDate);
    if (Number.isNaN(target.getTime())) return null;
    const diffDays = Math.ceil((target.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
    return {
      formatted: target.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
      diffDays,
    };
  }, [job?.targetClosureDate]);

  return (
    <div className="min-h-screen bg-[#EEF2F6] text-[#1E293B] flex flex-col justify-between">
      <Header />

      <main className="max-w-7xl mx-auto px-4 sm:px-6 pt-24 pb-16 w-full flex-1">
        {/* Top Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <Link
            href="/jobs"
            className="inline-flex items-center gap-2 text-xs font-bold text-slate-600 hover:text-brand-orange transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
            Back to Jobs Directory
          </Link>

          {job && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busyAction === 'download_jd'}
                onClick={handleDownloadOriginalJd}
                className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold rounded-xl border border-slate-200 shadow-2xs disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5"
                title="Download Original Uploaded JD"
              >
                <span>↓</span>
                <span>{busyAction === 'download_jd' ? 'Downloading...' : 'Download JD'}</span>
              </button>
              {missingJdBinary && (
                <label className="px-3.5 py-2 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 text-xs font-bold rounded-xl cursor-pointer inline-flex items-center gap-1.5">
                  <input
                    type="file"
                    accept=".pdf,.doc,.docx,.txt,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
                    className="hidden"
                    disabled={busyAction === 'upload_jd'}
                    onChange={handleAttachOriginalJd}
                  />
                  <span>{busyAction === 'upload_jd' ? 'Uploading...' : 'Attach Original JD'}</span>
                </label>
              )}
              <button
                type="button"
                onClick={() => setIsEditOpen(true)}
                className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold rounded-xl border border-slate-200 shadow-2xs cursor-pointer"
              >
                Edit Job
              </button>
              <button
                type="button"
                onClick={() => setIsAssignOpen(true)}
                className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold rounded-xl border border-slate-200 shadow-2xs cursor-pointer"
              >
                Assign Recruiters ({recruitersList.length})
              </button>
              <button
                type="button"
                disabled={busyAction === 'duplicate'}
                onClick={handleDuplicate}
                className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold rounded-xl border border-slate-200 shadow-2xs disabled:opacity-50 cursor-pointer"
              >
                {busyAction === 'duplicate' ? 'Duplicating...' : 'Duplicate Job'}
              </button>
              {normalizedStatus === 'paused' || normalizedStatus === 'closed' || normalizedStatus === 'draft' ? (
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => handleStatusUpdate('active')}
                  className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-2xs cursor-pointer"
                >
                  {normalizedStatus === 'paused' ? 'Resume Job' : 'Activate Job'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => handleStatusUpdate('paused')}
                  className="px-3.5 py-2 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-xs font-bold rounded-xl cursor-pointer"
                >
                  Pause Job
                </button>
              )}
              {normalizedStatus !== 'closed' && (
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => handleStatusUpdate('closed')}
                  className="px-3.5 py-2 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold rounded-xl cursor-pointer"
                >
                  Close Job
                </button>
              )}
              <button
                type="button"
                onClick={() => setIsCandidateLinkOpen(true)}
                className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold rounded-xl border border-slate-200 shadow-2xs cursor-pointer"
              >
                Apply Link
              </button>
              <Link
                href={`/jobs/${jobId}/requirements`}
                className="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl border border-slate-200"
              >
                Criteria
              </Link>
              <Link
                href={`/jobs/${jobId}/candidates`}
                className="px-4 py-2 bg-brand-orange hover:bg-brand-orange-hover text-white text-xs font-bold rounded-xl shadow-orange"
              >
                Manage & Evaluate CVs →
              </Link>
            </div>
          )}
        </div>

        {loading && (
          <div className="p-16 text-center text-slate-400 bg-white border border-slate-200 rounded-3xl">
            <div className="w-8 h-8 border-2 border-brand-orange border-t-transparent rounded-full animate-spin mx-auto mb-3" />
            <span>Loading job overview, recruiters, applications, and closure metrics...</span>
          </div>
        )}

        {errorMsg && !loading && (
          <div className="p-6 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 text-sm mb-8">
            <span className="font-bold block mb-1">Error Loading Job</span>
            <span>{errorMsg}</span>
          </div>
        )}

        {job && !loading && (
          <div className="space-y-6">
            {/* Overview Hero Card */}
            <div className="bg-white border border-slate-200/90 rounded-3xl p-6 md:p-8 shadow-sm">
              <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-6 pb-6 border-b border-slate-100">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {job.jobCode && (
                      <span className="px-2.5 py-1 bg-slate-900 text-white rounded-lg text-[11px] font-mono font-bold">
                        {job.jobCode}
                      </span>
                    )}
                    <span className={`px-3 py-1 rounded-full text-xs font-bold border uppercase ${STATUS_BADGE[normalizedStatus] || STATUS_BADGE.active}`}>
                      {job.status}
                    </span>
                    <span className={`px-3 py-1 rounded-full text-xs font-bold border uppercase ${PRIORITY_BADGE[priorityKey] || PRIORITY_BADGE.MEDIUM}`}>
                      Priority: {priorityKey}
                    </span>
                    <span className="px-3 py-1 bg-brand-orange-pale text-brand-orange border border-brand-orange-border rounded-full text-xs font-bold">
                      {job.work_mode || 'Hybrid'}
                    </span>
                    {job.department && (
                      <span className="px-3 py-1 bg-slate-100 text-slate-700 border border-slate-200 rounded-full text-xs font-semibold">
                        {job.department}
                      </span>
                    )}
                  </div>

                  <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
                    {job.position}
                  </h1>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                    <span>
                      Client:{' '}
                      {job.clientPortalId ? (
                        <Link href={`/clients/${job.clientPortalId}`} className="font-bold text-brand-orange hover:underline">
                          {job.client}
                        </Link>
                      ) : (
                        <strong className="text-slate-900">{job.client}</strong>
                      )}
                    </span>
                    <span>•</span>
                    <span>Location: <strong className="text-slate-800">{job.location || 'Not Specified'}</strong></span>
                    <span>•</span>
                    <span>Experience: <strong className="text-slate-800">{experienceLabel}</strong></span>
                    <span>•</span>
                    <span>Owner: <strong className="text-slate-800">{job.owner?.name || job.user?.name || job.owner?.email || 'Administrator'}</strong></span>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row lg:flex-col gap-3 shrink-0">
                  <div className="bg-[#F8FAFC] px-4 py-3 rounded-2xl border border-slate-200 min-w-[220px]">
                    <span className="text-[10px] text-slate-400 uppercase tracking-wider block font-bold">Compensation Range</span>
                    <span className="text-base font-extrabold text-emerald-600">{job.salary || 'Not Specified'}</span>
                  </div>
                  <div className="bg-[#F8FAFC] px-4 py-3 rounded-2xl border border-slate-200 min-w-[220px]">
                    <span className="text-[10px] text-slate-400 uppercase tracking-wider block font-bold">Target Closure Date</span>
                    {targetDateMeta ? (
                      <div className="flex items-center justify-between gap-2 mt-0.5">
                        <span className="text-sm font-extrabold text-slate-900">{targetDateMeta.formatted}</span>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                          targetDateMeta.diffDays < 0
                            ? 'bg-rose-50 text-rose-700'
                            : targetDateMeta.diffDays <= 7
                            ? 'bg-amber-50 text-amber-800'
                            : 'bg-emerald-50 text-emerald-700'
                        }`}>
                          {targetDateMeta.diffDays < 0
                            ? `${Math.abs(targetDateMeta.diffDays)}d overdue`
                            : `${targetDateMeta.diffDays}d left`}
                        </span>
                      </div>
                    ) : (
                      <span className="text-xs font-semibold text-slate-500">Not scheduled</span>
                    )}
                  </div>
                </div>
              </div>

              {/* 6 Metrics + Closure Progress Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pt-6">
                <div className="p-4 rounded-2xl bg-[#F8FAFC] border border-slate-200">
                  <span className="text-[10px] text-slate-500 uppercase font-bold block mb-1">Total Vacancies</span>
                  <span className="text-2xl font-extrabold text-slate-900">{totalVacancies}</span>
                  <span className="text-[11px] text-slate-500 block mt-0.5">{remainingVacancies} open</span>
                </div>
                <div className="p-4 rounded-2xl bg-indigo-50/70 border border-indigo-200">
                  <span className="text-[10px] text-indigo-700 uppercase font-bold block mb-1">Applications</span>
                  <span className="text-2xl font-extrabold text-indigo-700">{applicationsCount}</span>
                  <span className="text-[11px] text-indigo-600/80 block mt-0.5">Associated CVs</span>
                </div>
                <div className="p-4 rounded-2xl bg-amber-50/70 border border-amber-200">
                  <span className="text-[10px] text-amber-800 uppercase font-bold block mb-1">Submitted</span>
                  <span className="text-2xl font-extrabold text-amber-700">{submittedCount}</span>
                  <span className="text-[11px] text-amber-700/80 block mt-0.5">Shortlisted+</span>
                </div>
                <div className="p-4 rounded-2xl bg-blue-50/70 border border-blue-200">
                  <span className="text-[10px] text-blue-800 uppercase font-bold block mb-1">Selected</span>
                  <span className="text-2xl font-extrabold text-blue-700">{selectedCount}</span>
                  <span className="text-[11px] text-blue-700/80 block mt-0.5">Selected / Offered</span>
                </div>
                <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-200">
                  <span className="text-[10px] text-emerald-800 uppercase font-bold block mb-1">Joined</span>
                  <span className="text-2xl font-extrabold text-emerald-700">{joinedCount}</span>
                  <span className="text-[11px] text-emerald-700/80 block mt-0.5">Onboarded</span>
                </div>
                <div className="p-4 rounded-2xl bg-orange-50/70 border border-brand-orange-border">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[10px] text-brand-orange uppercase font-bold">Closure Progress</span>
                    <span className="text-xs font-extrabold text-brand-orange">{closureProgress}%</span>
                  </div>
                  <div className="w-full h-2.5 bg-white rounded-full overflow-hidden border border-orange-200 mt-2">
                    <div
                      className="h-full bg-brand-orange rounded-full transition-all"
                      style={{ width: `${closureProgress}%` }}
                    />
                  </div>
                  <span className="text-[11px] text-slate-600 block mt-1.5">
                    {joinedCount} of {totalVacancies} filled
                  </span>
                </div>
              </div>
            </div>

            {/* Mandatory & Preferred Skills + Assigned Recruiters */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* Skills Configuration */}
              <div className="lg:col-span-2 bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm space-y-5">
                <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                  <h2 className="text-base font-bold text-slate-900">Skills & Evaluation Configuration</h2>
                  <button
                    type="button"
                    onClick={() => setIsEditOpen(true)}
                    className="text-xs font-bold text-brand-orange hover:underline cursor-pointer"
                  >
                    Configure Skills →
                  </button>
                </div>

                <div>
                  <div className="text-xs font-bold text-rose-700 uppercase tracking-wider mb-2">
                    Mandatory Skills ({mandatorySkills.length})
                  </div>
                  {mandatorySkills.length === 0 ? (
                    <p className="text-xs text-slate-400 italic">No mandatory skills configured yet.</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {mandatorySkills.map((skill) => (
                        <span
                          key={`mand-${skill}`}
                          className="px-3 py-1 rounded-xl text-xs font-bold bg-rose-50 text-rose-700 border border-rose-200"
                        >
                          {skill}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <div className="text-xs font-bold text-blue-700 uppercase tracking-wider mb-2">
                    Preferred Skills ({preferredSkills.length})
                  </div>
                  {preferredSkills.length === 0 ? (
                    <p className="text-xs text-slate-400 italic">No preferred skills configured yet.</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {preferredSkills.map((skill) => (
                        <span
                          key={`pref-${skill}`}
                          className="px-3 py-1 rounded-xl text-xs font-semibold bg-blue-50 text-blue-700 border border-blue-200"
                        >
                          {skill}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* Job Description Preview */}
                <div className="pt-3 border-t border-slate-100">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-bold text-slate-700 uppercase tracking-wider">Job Description</span>
                    <div className="flex items-center gap-3">
                      {job.jd_file_url && (
                        <a
                          href={`${getResolvedBackendUrl()}/jobs/${encodeURIComponent(job.id)}/document?download=1`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs font-bold text-brand-orange hover:underline"
                        >
                          Download JD File
                        </a>
                      )}
                      {job.jd_text && job.jd_text.length > 350 && (
                        <button
                          type="button"
                          onClick={() => setJdExpanded(!jdExpanded)}
                          className="text-xs font-bold text-slate-600 hover:text-slate-900 cursor-pointer"
                        >
                          {jdExpanded ? 'Collapse JD' : 'Expand Full JD'}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className={`p-4 rounded-2xl bg-[#F8FAFC] border border-slate-200 text-xs text-slate-700 whitespace-pre-wrap leading-relaxed ${jdExpanded ? '' : 'max-h-48 overflow-y-auto'}`}>
                    {job.jd_text || 'No job description text saved. Click "Edit Job" to add or update the job description.'}
                  </div>
                </div>
              </div>

              {/* Assigned Recruiters Panel */}
              <div className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm flex flex-col">
                <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
                  <h2 className="text-base font-bold text-slate-900">Assigned Recruiters ({recruitersList.length})</h2>
                  <button
                    type="button"
                    onClick={() => setIsAssignOpen(true)}
                    className="text-xs font-bold text-brand-orange hover:underline cursor-pointer"
                  >
                    + Assign
                  </button>
                </div>

                <div className="space-y-3 flex-1">
                  {recruitersList.length === 0 ? (
                    <p className="text-xs text-slate-400 italic">No recruiters explicitly assigned yet.</p>
                  ) : (
                    recruitersList.map((rec) => (
                      <div key={rec.userId || rec.id} className="p-3 rounded-2xl bg-[#F8FAFC] border border-slate-200 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-slate-900 truncate">{rec.name}</div>
                          {rec.email && <div className="text-[11px] text-slate-500 truncate">{rec.email}</div>}
                        </div>
                        <span className={`px-2 py-0.5 rounded-lg text-[10px] font-bold shrink-0 border ${
                          rec.assignmentRole === 'LEAD_RECRUITER'
                            ? 'bg-orange-50 text-brand-orange border-brand-orange-border'
                            : 'bg-white text-slate-700 border-slate-200'
                        }`}>
                          {rec.assignmentRole.replace(/_/g, ' ')}
                        </span>
                      </div>
                    ))
                  )}
                </div>

                <div className="mt-4 pt-4 border-t border-slate-100 text-[11px] text-slate-500 space-y-1">
                  <div>Created: <strong className="text-slate-700">{new Date(job.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}</strong></div>
                  <div>Ownership: <strong className="text-slate-700">{job.owner?.name || job.user?.name || 'Administrator'}</strong></div>
                </div>
              </div>
            </div>

            {/* Associated Applications Table */}
            <div className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-100 mb-4">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    Associated Applications ({applicationsCount})
                  </h2>
                  <p className="text-xs text-slate-500">All candidates evaluated or progressing independently on this requisition.</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    placeholder="Filter applications by name, CAND-ID, email..."
                    value={appSearch}
                    onChange={(e) => setAppSearch(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-xs outline-none focus:border-brand-orange"
                  />
                  <select
                    value={stageFilter}
                    onChange={(e) => setStageFilter(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-slate-200 bg-[#F8FAFC] text-xs font-semibold outline-none cursor-pointer"
                  >
                    <option value="ALL">All Stages</option>
                    <option value="SCREENING">Screening</option>
                    <option value="SHORTLISTED">Shortlisted</option>
                    <option value="ROUND_1">Round 1</option>
                    <option value="ROUND_2">Round 2</option>
                    <option value="ROUND_3">Round 3</option>
                    <option value="SELECTED">Selected</option>
                    <option value="OFFERED">Offered</option>
                    <option value="JOINED">Joined</option>
                    <option value="REJECTED">Rejected</option>
                  </select>
                </div>
              </div>

              {filteredApplications.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  No associated applications match your current filter.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead>
                      <tr className="border-b border-slate-200 bg-[#F8FAFC] text-[10px] font-bold uppercase text-slate-500 tracking-wider">
                        <th className="px-4 py-3">App ID / Candidate</th>
                        <th className="px-4 py-3">Contact & Source</th>
                        <th className="px-4 py-3 text-center">Stage / Entry</th>
                        <th className="px-4 py-3 text-center">Outcome</th>
                        <th className="px-4 py-3 text-center">ATS Score</th>
                        <th className="px-4 py-3">Assigned Recruiter</th>
                        <th className="px-4 py-3 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {filteredApplications.map((app) => (
                        <tr key={app.id} className="hover:bg-slate-50/70">
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2">
                              {app.applicationCode && (
                                <Link href={`/applications/${app.id}`} className="px-1.5 py-0.5 rounded bg-slate-900 text-white text-[10px] font-mono font-bold hover:bg-brand-orange">
                                  {app.applicationCode}
                                </Link>
                              )}
                              {app.candidateCode && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-[10px] font-mono font-bold text-slate-600">
                                  {app.candidateCode}
                                </span>
                              )}
                              <span className="font-bold text-slate-900">{app.candidateName}</span>
                            </div>
                            <div className="text-[11px] text-slate-500 mt-0.5">
                              {[app.currentTitle, app.experience, app.location].filter(Boolean).join(' • ') || 'Candidate Profile'}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-slate-600">
                            <div>{app.candidateEmail || '—'}</div>
                            <div className="text-[11px] text-slate-400">
                              {app.candidatePhone || '—'} {app.source ? `• ${app.source}` : ''}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-center">
                            <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
                              {app.currentStage.replace(/_/g, ' ')}
                            </span>
                            {app.stageEnteredAt && (
                              <div className="text-[10px] text-slate-400 mt-1">
                                Since {new Date(app.stageEnteredAt).toLocaleDateString('en-GB')}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-center">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700">
                              {app.outcome || 'IN_PROGRESS'}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-center font-extrabold">
                            {typeof app.matchScore === 'number' ? (
                              <span className={app.matchScore >= 75 ? 'text-emerald-600' : app.matchScore >= 50 ? 'text-amber-600' : 'text-rose-600'}>
                                {Math.round(app.matchScore)}%
                              </span>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-slate-700 font-medium">
                            {app.assignedRecruiterName || 'Unassigned'}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <Link
                                href={`/applications/${app.id}`}
                                className="px-2.5 py-1.5 rounded-lg bg-brand-orange hover:bg-brand-orange-hover text-white font-bold"
                              >
                                Application
                              </Link>
                              <Link
                                href={`/candidates/${app.candidateId}`}
                                className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold"
                              >
                                Profile →
                              </Link>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Activity Audit History */}
            {(job.activityHistory || []).length > 0 && (
              <div className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm">
                <h2 className="text-base font-bold text-slate-900 mb-4 pb-2 border-b border-slate-100">
                  Requisition Audit History
                </h2>
                <div className="space-y-2.5">
                  {job.activityHistory!.map((ev) => (
                    <div key={ev.id} className="flex items-start justify-between gap-4 text-xs p-3 rounded-xl bg-[#F8FAFC] border border-slate-200/70">
                      <div>
                        <span className="font-bold text-slate-900 mr-2">[{ev.action}]</span>
                        <span className="text-slate-700">{ev.summary}</span>
                        {ev.actorEmail && <span className="text-slate-400 ml-2">by {ev.actorEmail}</span>}
                      </div>
                      <span className="text-[11px] text-slate-400 shrink-0">
                        {new Date(ev.createdAt).toLocaleString('en-GB')}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <CandidateLinkModal
          isOpen={isCandidateLinkOpen}
          onClose={() => setIsCandidateLinkOpen(false)}
          jobId={jobId}
          jobTitle={job?.position || 'Job Requisition'}
        />
        <EditJobModal
          isOpen={isEditOpen}
          onClose={() => setIsEditOpen(false)}
          job={job}
          token={token}
          onSaved={() => {
            showToast('Job requisition updated successfully');
            fetchJob();
          }}
        />
        <AssignRecruitersModal
          isOpen={isAssignOpen}
          onClose={() => setIsAssignOpen(false)}
          jobId={jobId}
          jobTitle={job?.position || 'Job Requisition'}
          clientName={job?.client || ''}
          initialOwnerId={job?.ownerId || job?.user?.id}
          token={token}
          onSaved={() => {
            showToast('Assigned recruiters updated');
            fetchJob();
          }}
        />

        {toast && (
          <div className="fixed bottom-6 right-6 z-50 bg-slate-900 text-white text-xs font-bold px-4 py-3 rounded-2xl shadow-2xl border border-slate-700">
            {toast}
          </div>
        )}
      </main>

      <Footer />
    </div>
  );
}
