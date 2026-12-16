'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import Header from '@/components/Header';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';
import { getResolvedBackendUrl } from '@/lib/backendUrl';

interface ProfileResponse {
  success: boolean;
  candidate: any;
  applications: any[];
  evaluations: any[];
  documents: any[];
  notes: any[];
  activityHistory: any[];
  submissionDetails?: any[];
  latestSubmission?: {
    fatherName?: string;
    dob?: string;
    altMobileNumber?: string;
    maritalStatus?: string;
    qualification?: string;
    languagesKnown?: string;
    aadhaarNumber?: string;
    panNumber?: string;
    process?: string;
    currentCtc?: string;
    expectedCtc?: string;
    noticePeriod?: string;
    experience?: string;
    currentLocation?: string;
    contactNumber?: string;
    email?: string;
    clientName?: string;
    jobTitle?: string;
    recruiterNotes?: string;
    submittedByName?: string;
    submittedByEmail?: string;
    submittedAt?: string;
    updatedAt?: string;
    originalCvFileName?: string;
  } | null;
}

const SOURCE_OPTIONS = [
  'manual_entry',
  'resume_upload',
  'naukri',
  'linkedin',
  'referral',
  'job_board',
  'career_portal',
  'vendor',
  'other',
];

const DOC_TYPES = ['UPDATED_CV', 'ID_PROOF', 'PAYSLIP', 'OFFER_LETTER', 'CERTIFICATE', 'OTHER'];
const NOTE_CATEGORIES = ['GENERAL', 'SCREENING', 'INTERVIEW', 'SALARY', 'FOLLOW_UP'];

export default function CandidateProfilePage() {
  const params = useParams<{ id: string }>();
  const candidateId = String(params?.id || '');
  const { token, isAuthenticated, isLoading: authLoading } = useAuth();

  const [profile, setProfile] = useState<ProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'applications' | 'documents' | 'notes' | 'resume'>('applications');

  // Edit Profile Modal
  const [showEditModal, setShowEditModal] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<any>({});

  // Create Independent Application Modal
  const [showCreateAppModal, setShowCreateAppModal] = useState(false);
  const [appJobsList, setAppJobsList] = useState<any[]>([]);
  const [appRecruitersList, setAppRecruitersList] = useState<any[]>([]);
  const [appJobId, setAppJobId] = useState('');
  const [appRecruiterId, setAppRecruiterId] = useState('');
  const [appSource, setAppSource] = useState('manual_assignment');
  const [appStage, setAppStage] = useState('SCREENING');
  const [appNotes, setAppNotes] = useState('');
  const [appRunEval, setAppRunEval] = useState(true);
  const [creatingApp, setCreatingApp] = useState(false);
  const [createAppError, setCreateAppError] = useState<string | null>(null);

  // Run AI Evaluation Modal
  const [showEvalModal, setShowEvalModal] = useState(false);
  const [availableJobs, setAvailableJobs] = useState<any[]>([]);
  const [selectedJobId, setSelectedJobId] = useState('');
  const [evaluating, setEvaluating] = useState(false);
  const [evalError, setEvalError] = useState<string | null>(null);

  // Document Upload Form
  const [docTitle, setDocTitle] = useState('');
  const [docType, setDocType] = useState('UPDATED_CV');
  const [docFile, setDocFile] = useState<File | null>(null);
  const [uploadingDoc, setUploadingDoc] = useState(false);

  // Recruiter Note Form
  const [noteText, setNoteText] = useState('');
  const [noteCategory, setNoteCategory] = useState('GENERAL');
  const [notePinned, setNotePinned] = useState(false);
  const [savingNote, setSavingNote] = useState(false);

  const loadProfile = useCallback(async () => {
    if (!token || !candidateId) return;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchApi<ProfileResponse>(
        `/candidates/${encodeURIComponent(candidateId)}/profile`,
        {},
        token
      );
      setProfile(data);
      const c = data.candidate;
      const sub = data.latestSubmission || {};
      setEditForm({
        name: c.name || '',
        email: c.email || '',
        phone: c.phone || '',
        location: c.location || '',
        currentTitle: c.currentTitle || '',
        currentCompany: c.currentCompany || '',
        totalExperience: c.totalExperience || '',
        relevantExperience: c.relevantExperience || '',
        skills: Array.isArray(c.skills) ? c.skills.join(', ') : '',
        currentCtc: c.currentCtc || sub.currentCtc || '',
        expectedCtc: c.expectedCtc || sub.expectedCtc || '',
        noticePeriod: c.noticePeriod || sub.noticePeriod || '',
        source: c.source || 'manual_entry',
        linkedinUrl: c.linkedinUrl || '',
        summary: c.summary || '',
        fatherName: sub.fatherName || '',
        dob: sub.dob || '',
        altMobileNumber: sub.altMobileNumber || '',
        maritalStatus: sub.maritalStatus || '',
        qualification: sub.qualification || '',
        languagesKnown: sub.languagesKnown || '',
        aadhaarNumber: sub.aadhaarNumber || '',
        panNumber: sub.panNumber || '',
        process: sub.process || '',
      });
    } catch (err: any) {
      setError(err?.message || 'Failed to load candidate profile');
    } finally {
      setLoading(false);
    }
  }, [token, candidateId]);

  useEffect(() => {
    if (!authLoading && isAuthenticated && token) {
      loadProfile();
    } else if (!authLoading && !isAuthenticated) {
      setLoading(false);
    }
  }, [authLoading, isAuthenticated, token, loadProfile]);

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setEditSaving(true);
    setEditError(null);
    try {
      await fetchApi(
        `/candidates/${encodeURIComponent(candidateId)}`,
        { method: 'PATCH', body: JSON.stringify(editForm) },
        token
      );
      setShowEditModal(false);
      await loadProfile();
    } catch (err: any) {
      setEditError(err?.message || 'Failed to update candidate profile');
    } finally {
      setEditSaving(false);
    }
  };

  const openCreateAppModal = async () => {
    if (!token) return;
    setShowCreateAppModal(true);
    setCreateAppError(null);
    try {
      const [jobsRes, usersRes] = await Promise.all([
        fetchApi<{ jobs?: any[] }>(`/candidates/${encodeURIComponent(candidateId)}/available-jobs`, {}, token),
        fetchApi<{ users?: any[] }>('/api/users', {}, token).catch(() => ({ users: [] })),
      ]);
      const jList = Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : [];
      const uList = Array.isArray(usersRes?.users) ? usersRes.users : [];
      setAppJobsList(jList);
      setAppRecruitersList(uList);
      if (jList[0]?.id) setAppJobId(jList[0].id);
    } catch (err: any) {
      setCreateAppError(err?.message || 'Could not load jobs list');
    }
  };

  const handleCreateApplication = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !appJobId) return;
    setCreatingApp(true);
    setCreateAppError(null);
    try {
      await fetchApi(
        '/api/applications',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            candidateId,
            jobId: appJobId,
            assignedRecruiterId: appRecruiterId || undefined,
            source: appSource,
            stage: appStage,
            notes: appNotes.trim() || undefined,
            runEvaluation: appRunEval,
          }),
        },
        token
      );
      setShowCreateAppModal(false);
      setAppNotes('');
      await loadProfile();
      setActiveTab('applications');
    } catch (err: any) {
      setCreateAppError(err?.message || 'Failed to create application');
    } finally {
      setCreatingApp(false);
    }
  };

  const openEvaluateModal = async () => {
    if (!token) return;
    setShowEvalModal(true);
    setEvalError(null);
    try {
      const res = await fetchApi<{ jobs?: any[] }>(
        `/candidates/${encodeURIComponent(candidateId)}/available-jobs`,
        {},
        token
      );
      const list = Array.isArray(res?.jobs) ? res.jobs : [];
      setAvailableJobs(list);
      if (list[0]?.id) setSelectedJobId(list[0].id);
    } catch (err: any) {
      setEvalError(err?.message || 'Could not load open jobs');
    }
  };

  const handleRunEvaluation = async () => {
    if (!token || !selectedJobId) return;
    setEvaluating(true);
    setEvalError(null);
    try {
      await fetchApi(
        `/candidates/${encodeURIComponent(candidateId)}/match-with-job`,
        { method: 'POST', body: JSON.stringify({ jobId: selectedJobId }) },
        token
      );
      setShowEvalModal(false);
      await loadProfile();
      setActiveTab('applications');
    } catch (err: any) {
      setEvalError(err?.message || 'AI evaluation failed');
    } finally {
      setEvaluating(false);
    }
  };

  const handleOpenBinary = async (pathUrl: string, fileName: string, download: boolean) => {
    if (!token) return;
    const backendBase = getResolvedBackendUrl();
    const sep = pathUrl.includes('?') ? '&' : '?';
    const query = download ? `${sep}download=1` : '';
    try {
      let res = await fetch(`${backendBase}${pathUrl}${query}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        res = await fetch(`/api${pathUrl}${query}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
      }
      if (!res.ok) {
        alert('Document binary is unavailable.');
        return;
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      if (download) {
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    } catch {
      alert('Failed to retrieve document.');
    }
  };

  const handleUploadDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !docFile) return;
    setUploadingDoc(true);
    const fd = new FormData();
    fd.append('title', docTitle.trim() || docFile.name);
    fd.append('documentType', docType);
    fd.append('files', docFile);

    const backendBase = getResolvedBackendUrl();
    try {
      let res: Response;
      try {
        res = await fetch(`${backendBase}/candidates/${encodeURIComponent(candidateId)}/documents`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: fd,
        });
      } catch {
        res = await fetch(`/api/candidates/${encodeURIComponent(candidateId)}/documents`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: fd,
        });
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error || 'Upload failed');
      }
      setDocTitle('');
      setDocFile(null);
      await loadProfile();
    } catch (err: any) {
      alert(err?.message || 'Document upload failed');
    } finally {
      setUploadingDoc(false);
    }
  };

  const handleDeleteDocument = async (docId: string) => {
    if (!token || !confirm('Delete this document permanently?')) return;
    try {
      await fetchApi(
        `/candidates/${encodeURIComponent(candidateId)}/documents/${encodeURIComponent(docId)}`,
        { method: 'DELETE' },
        token
      );
      await loadProfile();
    } catch (err: any) {
      alert(err?.message || 'Failed to delete document');
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !noteText.trim()) return;
    setSavingNote(true);
    try {
      await fetchApi(
        `/candidates/${encodeURIComponent(candidateId)}/notes`,
        {
          method: 'POST',
          body: JSON.stringify({ note: noteText.trim(), category: noteCategory, isPinned: notePinned }),
        },
        token
      );
      setNoteText('');
      setNotePinned(false);
      await loadProfile();
    } catch (err: any) {
      alert(err?.message || 'Failed to add recruiter note');
    } finally {
      setSavingNote(false);
    }
  };

  const handleTogglePinNote = async (note: any) => {
    if (!token) return;
    await fetchApi(
      `/candidates/${encodeURIComponent(candidateId)}/notes/${encodeURIComponent(note.id)}`,
      { method: 'PATCH', body: JSON.stringify({ isPinned: !note.isPinned }) },
      token
    );
    await loadProfile();
  };

  const handleDeleteNote = async (noteId: string) => {
    if (!token) return;
    await fetchApi(
      `/candidates/${encodeURIComponent(candidateId)}/notes/${encodeURIComponent(noteId)}`,
      { method: 'DELETE' },
      token
    );
    await loadProfile();
  };

  const c = profile?.candidate;
  const applications = profile?.applications || [];
  const documents = profile?.documents || [];
  const notes = profile?.notes || [];
  const activityHistory = profile?.activityHistory || [];
  const submissionDetails = profile?.submissionDetails || [];
  const latestSubmission = profile?.latestSubmission || null;

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900">
      <Header />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="mb-5">
          <Link
            href="/candidates"
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 shadow-xs"
          >
            ← Back to Candidate Database
          </Link>
        </div>

        {loading ? (
          <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center text-sm text-slate-500">
            Loading candidate profile...
          </div>
        ) : error || !c ? (
          <div className="bg-white rounded-2xl border border-rose-200 p-8 text-center text-rose-700 font-semibold">
            {error || 'Candidate profile not found.'}
          </div>
        ) : (
          <>
            {/* Top Profile Summary Card */}
            <div className="bg-white rounded-2xl border border-slate-200/90 p-6 shadow-xs mb-6">
              <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4 pb-5 border-b border-slate-100">
                <div>
                  <div className="flex flex-wrap items-center gap-2 mb-2">
                    <span className="px-2.5 py-0.5 rounded-md bg-blue-50 text-[#3563E9] border border-blue-200 text-xs font-mono font-bold">
                      {c.candidateCode || c.id.slice(0, 8).toUpperCase()}
                    </span>
                    <span className="px-2.5 py-0.5 rounded-md bg-slate-100 text-slate-700 text-xs font-semibold capitalize">
                      Source: {String(c.source || 'manual_upload').replace(/_/g, ' ')}
                    </span>
                    <span className="px-2.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold">
                      {c.parsingStatus || 'PARSED'}
                    </span>
                  </div>
                  <h1 className="text-2xl font-extrabold text-slate-900">{c.name}</h1>
                  <p className="text-sm text-slate-600 mt-0.5">
                    {[c.currentTitle, c.currentCompany].filter(Boolean).join(' @ ') || 'Role & company not specified'}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setShowEditModal(true)}
                    className="px-4 py-2 rounded-xl border border-slate-300 bg-white text-slate-800 text-xs font-bold hover:bg-slate-50 cursor-pointer"
                  >
                    Edit Profile
                  </button>
                  <button
                    type="button"
                    onClick={openCreateAppModal}
                    className="px-4 py-2 rounded-xl bg-brand-orange text-white text-xs font-bold hover:bg-brand-orange-hover cursor-pointer shadow-xs"
                  >
                    + Create Application
                  </button>
                  <button
                    type="button"
                    onClick={openEvaluateModal}
                    className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-700 cursor-pointer"
                  >
                    Run AI Evaluation on Job
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenBinary(`/candidates/${c.id}/cv`, c.originalCvFileName || `${c.name}_CV.pdf`, false)}
                    className="px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-slate-800 text-xs font-bold hover:bg-slate-50 cursor-pointer"
                  >
                    View CV
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenBinary(`/candidates/${c.id}/cv`, c.originalCvFileName || `${c.name}_CV.pdf`, true)}
                    className="px-4 py-2 rounded-xl bg-[#3563E9] text-white text-xs font-bold hover:bg-[#2851D6] cursor-pointer"
                  >
                    Download CV
                  </button>
                </div>
              </div>

              {/* Key Metadata Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-4 pt-5 text-xs">
                <div>
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Email</div>
                  <div className="font-semibold text-slate-800 mt-0.5 break-all">{c.email || '—'}</div>
                </div>
                <div>
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Phone</div>
                  <div className="font-semibold text-slate-800 mt-0.5">{c.phone || '—'}</div>
                </div>
                <div>
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Location</div>
                  <div className="font-semibold text-slate-800 mt-0.5">{c.location || '—'}</div>
                </div>
                <div>
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Experience</div>
                  <div className="font-semibold text-slate-800 mt-0.5">
                    {c.totalExperience || '—'}
                    {c.relevantExperience ? ` (Rel: ${c.relevantExperience})` : ''}
                  </div>
                </div>
                <div>
                  <div className="text-slate-400 font-bold uppercase text-[10px]">CTC (Current / Exp)</div>
                  <div className="font-semibold text-slate-800 mt-0.5">
                    {c.currentCtc || '—'} / {c.expectedCtc || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-400 font-bold uppercase text-[10px]">Notice Period</div>
                  <div className="font-semibold text-slate-800 mt-0.5">{c.noticePeriod || '—'}</div>
                </div>
              </div>

              {/* Submission & Personal Details */}
              <div className="mt-5 pt-5 border-t border-slate-100">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                  <div className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
                    Submission & Personal Details
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowEditModal(true)}
                    className="text-[11px] font-bold text-[#3563E9] hover:underline cursor-pointer"
                  >
                    + Edit Submission Details
                  </button>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 rounded-xl bg-slate-50/90 border border-slate-200/80 p-4 text-xs">
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Father&apos;s Name</div>
                    <div className="font-semibold text-slate-800 mt-0.5">{latestSubmission?.fatherName || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Date of Birth (DOB)</div>
                    <div className="font-semibold text-slate-800 mt-0.5">{latestSubmission?.dob || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Alternate Mobile</div>
                    <div className="font-semibold text-slate-800 mt-0.5">{latestSubmission?.altMobileNumber || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Marital Status</div>
                    <div className="font-semibold text-slate-800 mt-0.5">{latestSubmission?.maritalStatus || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Qualification</div>
                    <div className="font-semibold text-slate-800 mt-0.5">{latestSubmission?.qualification || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Languages Known</div>
                    <div className="font-semibold text-slate-800 mt-0.5">{latestSubmission?.languagesKnown || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Aadhaar Number</div>
                    <div className="font-semibold text-slate-800 mt-0.5 font-mono">{latestSubmission?.aadhaarNumber || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">PAN Number</div>
                    <div className="font-semibold text-slate-800 mt-0.5 font-mono uppercase">{latestSubmission?.panNumber || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Process</div>
                    <div className="font-semibold text-slate-800 mt-0.5">{latestSubmission?.process || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-bold uppercase text-[10px]">Submitted By</div>
                    <div className="font-semibold text-slate-800 mt-0.5">
                      {latestSubmission?.submittedByName || latestSubmission?.submittedByEmail || '—'}
                      {latestSubmission?.submittedAt ? (
                        <div className="text-[10px] font-medium text-slate-400 mt-0.5">
                          {new Date(latestSubmission.submittedAt).toLocaleString('en-GB', {
                            day: '2-digit',
                            month: 'short',
                            year: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
                {latestSubmission?.recruiterNotes && (
                  <div className="mt-3 rounded-xl bg-blue-50/60 border border-blue-200/70 px-3.5 py-2.5 text-xs text-slate-700">
                    <span className="font-bold text-slate-900">Submission Remarks: </span>
                    {latestSubmission.recruiterNotes}
                  </div>
                )}
              </div>

              {/* Skills & Summary */}
              {Array.isArray(c.skills) && c.skills.length > 0 && (
                <div className="mt-5 pt-4 border-t border-slate-100">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-2">Skills</div>
                  <div className="flex flex-wrap gap-1.5">
                    {c.skills.map((sk: string, idx: number) => (
                      <span
                        key={`skill-${idx}`}
                        className="px-2.5 py-1 rounded-lg bg-slate-100 text-slate-800 text-xs font-semibold"
                      >
                        {sk}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {c.summary && (
                <div className="mt-4 pt-4 border-t border-slate-100">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Summary</div>
                  <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-line">{c.summary}</p>
                </div>
              )}
            </div>

            {/* Section Tabs */}
            <div className="flex flex-wrap gap-2 mb-5">
              {[
                { key: 'applications', label: `Applications & History (${applications.length})` },
                { key: 'documents', label: `Documents (${documents.length + 1})` },
                { key: 'notes', label: `Recruiter Notes & Activity (${notes.length})` },
                { key: 'resume', label: 'Parsed Experience & Resume Text' },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setActiveTab(t.key as any)}
                  className={`px-4 py-2 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
                    activeTab === t.key
                      ? 'bg-slate-900 text-white'
                      : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* Tab 1: Complete Application History */}
            {activeTab === 'applications' && (
              <div className="space-y-4">
                <div className="flex items-center justify-between bg-white rounded-2xl border border-slate-200 px-5 py-3.5 shadow-xs">
                  <div className="text-xs text-slate-600">
                    Each application below maintains its own independent stage, recruiter, source, stage-entry date, and outcome.
                  </div>
                  <button
                    type="button"
                    onClick={openCreateAppModal}
                    className="px-3.5 py-2 rounded-xl bg-brand-orange hover:bg-brand-orange-hover text-white text-xs font-bold cursor-pointer shrink-0"
                  >
                    + New Application
                  </button>
                </div>

                {applications.length === 0 ? (
                  <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center">
                    <p className="text-sm font-semibold text-slate-700">No job applications recorded for this candidate yet.</p>
                    <button
                      type="button"
                      onClick={openCreateAppModal}
                      className="mt-3 px-4 py-2 rounded-xl bg-[#3563E9] text-white text-xs font-bold cursor-pointer"
                    >
                      Create Application for a Job
                    </button>
                  </div>
                ) : (
                  applications.map((app: any) => {
                    const latestEval = app.evaluations?.[0];
                    const scoreVal = latestEval?.score ?? app.match_score;
                    return (
                      <div key={app.id} className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs">
                        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 pb-4 border-b border-slate-100">
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              {app.applicationCode && (
                                <span className="px-2 py-0.5 rounded bg-slate-900 text-white text-[10px] font-mono font-bold">
                                  {app.applicationCode}
                                </span>
                              )}
                              <Link href={`/applications/${app.id}`} className="font-extrabold text-base text-slate-900 hover:text-brand-orange">
                                {app.job?.jobCode ? `${app.job.jobCode} • ` : ''}{app.job?.position || 'Job Requisition'}
                              </Link>
                              <span className="px-2.5 py-0.5 rounded-md bg-blue-50 text-[#3563E9] border border-blue-200 text-[11px] font-bold">
                                {String(app.currentStage || app.stage || 'SCREENING').replace(/_/g, ' ')}
                              </span>
                              <span className={`px-2.5 py-0.5 rounded-md border text-[11px] font-bold ${
                                app.outcome === 'HIRED' || app.outcome === 'SELECTED'
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : app.outcome === 'REJECTED'
                                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                                  : 'bg-amber-50 text-amber-800 border-amber-200'
                              }`}>
                                Outcome: {app.outcome || 'IN_PROGRESS'}
                              </span>
                              {app.status === 'archived_orphan' && (
                                <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px] font-bold">
                                  ARCHIVED
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-slate-500 mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                              <span>Client: <strong className="text-slate-700">{app.job?.client || '—'}</strong></span>
                              <span>Source: <strong className="text-slate-700">{String(app.source || 'manual_upload').replace(/_/g, ' ')}</strong></span>
                              <span>Recruiter: <strong className="text-slate-700">{app.assignedRecruiter?.name || app.assignedRecruiter?.email || 'Unassigned'}</strong></span>
                              <span>Created: <strong className="text-slate-700">{new Date(app.created_at).toLocaleDateString('en-GB')}</strong></span>
                              <span>Stage Entry: <strong className="text-slate-700">{new Date(app.stageEnteredAt || app.updated_at).toLocaleDateString('en-GB')}</strong></span>
                            </div>
                            {app.rejectionReason && (
                              <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1 mt-2 inline-block">
                                Rejection Reason: {app.rejectionReason}
                              </div>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {typeof scoreVal === 'number' && (
                              <span className="px-3 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-extrabold">
                                AI Score: {Math.round(scoreVal)}%
                              </span>
                            )}
                            <Link
                              href={`/applications/${app.id}`}
                              className="px-3 py-1.5 rounded-lg bg-brand-orange text-white text-xs font-bold hover:bg-brand-orange-hover"
                            >
                              Open Application →
                            </Link>
                            {latestEval && (
                              <Link
                                href={`/evaluations/${c.id}?jobId=${app.job_id}`}
                                className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50"
                              >
                                View AI Scorecard
                              </Link>
                            )}
                            <Link
                              href={`/jobs/${app.job_id}`}
                              className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-bold text-[#3563E9] hover:bg-blue-50"
                            >
                              View Job
                            </Link>
                          </div>
                        </div>

                        {/* Submission / Offer Snapshot */}
                        {(app.submissions?.length > 0 || app.offerPlacement || app.clientFeedbacks?.length > 0) && (
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 py-3 border-b border-slate-100 text-xs">
                            {app.submissions?.[0] && (
                              <div className="p-2.5 rounded-xl bg-slate-50">
                                <div className="font-bold text-slate-700">Submission</div>
                                <div className="text-slate-500 mt-0.5">
                                  Status: {app.submissions[0].status} ({new Date(app.submissions[0].submittedAt).toLocaleDateString()})
                                </div>
                              </div>
                            )}
                            {app.clientFeedbacks?.[0] && (
                              <div className="p-2.5 rounded-xl bg-slate-50">
                                <div className="font-bold text-slate-700">Latest Client Feedback</div>
                                <div className="text-slate-500 mt-0.5">
                                  {app.clientFeedbacks[0].decision || app.clientFeedbacks[0].roundName}: {app.clientFeedbacks[0].comments || app.clientFeedbacks[0].rejectionReason || 'Recorded'}
                                </div>
                              </div>
                            )}
                            {app.offerPlacement && (
                              <div className="p-2.5 rounded-xl bg-slate-50">
                                <div className="font-bold text-slate-700">Offer & Placement</div>
                                <div className="text-slate-500 mt-0.5">
                                  Status: {app.offerPlacement.offerStatus} / {app.offerPlacement.placementStatus}
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Application Event Timeline */}
                        <div className="pt-3">
                          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">
                            Progress Timeline ({(app.events || []).length} events)
                          </div>
                          {(!app.events || app.events.length === 0) ? (
                            <p className="text-xs text-slate-400">Created on {new Date(app.created_at).toLocaleString()}</p>
                          ) : (
                            <div className="space-y-2 border-l-2 border-slate-200 pl-3 ml-1">
                              {app.events.map((ev: any) => (
                                <div key={ev.id} className="text-xs">
                                  <div className="font-semibold text-slate-800">
                                    {ev.title}
                                    {ev.toStage ? ` (${ev.fromStage ? `${ev.fromStage} → ` : ''}${ev.toStage})` : ''}
                                  </div>
                                  {ev.description && <div className="text-slate-600">{ev.description}</div>}
                                  <div className="text-[11px] text-slate-400">
                                    {ev.actorName ? `${ev.actorName} • ` : ''}
                                    {new Date(ev.createdAt).toLocaleString()}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}

                {submissionDetails.length > 0 && (
                  <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs space-y-3">
                    <h3 className="text-sm font-extrabold text-slate-900">
                      Recorded Submission Forms ({submissionDetails.length})
                    </h3>
                    <div className="space-y-3">
                      {submissionDetails.map((sub: any) => (
                        <div key={sub.id} className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-bold text-slate-900">
                              {[sub.jobCode, sub.jobTitle || sub.process || 'Submission'].filter(Boolean).join(' · ')}
                              {sub.clientName ? ` — ${sub.clientName}` : ''}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {sub.submittedByName || sub.submittedByEmail || 'Recruiter'}
                              {sub.submittedAt ? ` • ${new Date(sub.submittedAt).toLocaleString('en-GB')}` : ''}
                            </div>
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-[11px]">
                            <div><span className="text-slate-400 font-bold">Father:</span> <span className="font-semibold text-slate-800">{sub.fatherName || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">DOB:</span> <span className="font-semibold text-slate-800">{sub.dob || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Alt Mobile:</span> <span className="font-semibold text-slate-800">{sub.altMobileNumber || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Marital:</span> <span className="font-semibold text-slate-800">{sub.maritalStatus || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Qualification:</span> <span className="font-semibold text-slate-800">{sub.qualification || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Languages:</span> <span className="font-semibold text-slate-800">{sub.languagesKnown || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Aadhaar:</span> <span className="font-semibold text-slate-800 font-mono">{sub.aadhaarNumber || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">PAN:</span> <span className="font-semibold text-slate-800 font-mono uppercase">{sub.panNumber || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Current CTC:</span> <span className="font-semibold text-slate-800">{sub.currentCtc || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Expected CTC:</span> <span className="font-semibold text-slate-800">{sub.expectedCtc || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Notice Period:</span> <span className="font-semibold text-slate-800">{sub.noticePeriod || '—'}</span></div>
                            <div><span className="text-slate-400 font-bold">Location:</span> <span className="font-semibold text-slate-800">{sub.currentLocation || '—'}</span></div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Tab 2: Candidate Documents */}
            {activeTab === 'documents' && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="lg:col-span-1 bg-white rounded-2xl border border-slate-200 p-5 shadow-xs h-fit">
                  <h3 className="text-sm font-extrabold text-slate-900 mb-3">Upload Candidate Document</h3>
                  <form onSubmit={handleUploadDocument} className="space-y-3 text-xs">
                    <div>
                      <label className="block font-bold text-slate-600 mb-1">Document Title</label>
                      <input
                        value={docTitle}
                        onChange={(e) => setDocTitle(e.target.value)}
                        placeholder="e.g. Updated Resume / PAN Card"
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-600 mb-1">Document Type</label>
                      <select
                        value={docType}
                        onChange={(e) => setDocType(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      >
                        {DOC_TYPES.map((dt) => (
                          <option key={dt} value={dt}>{dt.replace(/_/g, ' ')}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block font-bold text-slate-600 mb-1">File (Max 10MB)</label>
                      <input
                        type="file"
                        accept=".pdf,.doc,.docx,.txt,.png,.jpg,.jpeg,.webp"
                        onChange={(e) => setDocFile(e.target.files?.[0] || null)}
                        className="w-full text-xs"
                        required
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={uploadingDoc || !docFile}
                      className="w-full py-2.5 rounded-xl bg-[#3563E9] text-white font-bold hover:bg-[#2851D6] disabled:opacity-50 cursor-pointer"
                    >
                      {uploadingDoc ? 'Uploading...' : 'Upload Document'}
                    </button>
                  </form>
                </div>

                <div className="lg:col-span-2 bg-white rounded-2xl border border-slate-200 p-5 shadow-xs space-y-3">
                  <h3 className="text-sm font-extrabold text-slate-900 mb-2">Stored Documents</h3>
                  <div className="flex items-center justify-between p-3.5 rounded-xl bg-blue-50/60 border border-blue-200/80 text-xs">
                    <div>
                      <div className="font-bold text-slate-900">
                        {c.originalCvFileName || 'Primary Candidate CV'}
                      </div>
                      <div className="text-slate-500">
                        Primary Resume • {c.hasOriginalCvBinary ? 'Original Binary Stored' : 'Text / PDF Fallback'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleOpenBinary(`/candidates/${c.id}/cv`, c.originalCvFileName || `${c.name}_CV.pdf`, false)}
                        className="px-3 py-1.5 rounded-lg bg-white border border-slate-200 font-bold text-slate-700 cursor-pointer"
                      >
                        View
                      </button>
                      <button
                        type="button"
                        onClick={() => handleOpenBinary(`/candidates/${c.id}/cv`, c.originalCvFileName || `${c.name}_CV.pdf`, true)}
                        className="px-3 py-1.5 rounded-lg bg-[#3563E9] text-white font-bold cursor-pointer"
                      >
                        Download
                      </button>
                    </div>
                  </div>

                  {documents.map((d: any) => {
                    const docPath = d.isLegacyDetailFile
                      ? `/candidates/submission-details/${encodeURIComponent(d.detailId)}/files/${encodeURIComponent(d.id)}`
                      : `/candidates/${encodeURIComponent(c.id)}/documents/${encodeURIComponent(d.id)}`;
                    return (
                      <div key={d.id} className="flex items-center justify-between p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs">
                        <div>
                          <div className="font-bold text-slate-900">{d.title || d.fileName}</div>
                          <div className="text-slate-500">
                            {String(d.documentType || 'OTHER').replace(/_/g, ' ')} • {d.fileName} •{' '}
                            {d.uploadedByName || 'Recruiter'}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleOpenBinary(docPath, d.fileName, false)}
                            className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 font-bold text-slate-700 cursor-pointer"
                          >
                            View
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenBinary(docPath, d.fileName, true)}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-900 text-white font-bold cursor-pointer"
                          >
                            Download
                          </button>
                          {!d.isLegacyDetailFile && (
                            <button
                              type="button"
                              onClick={() => handleDeleteDocument(d.id)}
                              className="px-2.5 py-1.5 rounded-lg bg-rose-50 text-rose-700 font-bold hover:bg-rose-100 cursor-pointer"
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Tab 3: Recruiter Notes & Activity */}
            {activeTab === 'notes' && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="lg:col-span-1 bg-white rounded-2xl border border-slate-200 p-5 shadow-xs h-fit">
                  <h3 className="text-sm font-extrabold text-slate-900 mb-3">Add Recruiter Note</h3>
                  <form onSubmit={handleAddNote} className="space-y-3 text-xs">
                    <div>
                      <label className="block font-bold text-slate-600 mb-1">Category</label>
                      <select
                        value={noteCategory}
                        onChange={(e) => setNoteCategory(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      >
                        {NOTE_CATEGORIES.map((cat) => (
                          <option key={cat} value={cat}>{cat}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block font-bold text-slate-600 mb-1">Note *</label>
                      <textarea
                        rows={4}
                        required
                        value={noteText}
                        onChange={(e) => setNoteText(e.target.value)}
                        placeholder="Add screening discussion, salary expectations, notice buyout options..."
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                      />
                    </div>
                    <label className="flex items-center gap-2 font-semibold text-slate-700">
                      <input
                        type="checkbox"
                        checked={notePinned}
                        onChange={(e) => setNotePinned(e.target.checked)}
                      />
                      Pin this note to top
                    </label>
                    <button
                      type="submit"
                      disabled={savingNote || !noteText.trim()}
                      className="w-full py-2.5 rounded-xl bg-[#3563E9] text-white font-bold hover:bg-[#2851D6] disabled:opacity-50 cursor-pointer"
                    >
                      {savingNote ? 'Saving Note...' : 'Save Note'}
                    </button>
                  </form>
                </div>

                <div className="lg:col-span-2 space-y-4">
                  <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs space-y-3">
                    <h3 className="text-sm font-extrabold text-slate-900">Recruiter Notes</h3>
                    {notes.length === 0 ? (
                      <p className="text-xs text-slate-400">No recruiter notes recorded yet.</p>
                    ) : (
                      notes.map((n: any) => (
                        <div
                          key={n.id}
                          className={`p-3.5 rounded-xl border text-xs ${
                            n.isPinned ? 'bg-amber-50/50 border-amber-200' : 'bg-slate-50 border-slate-200'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 mb-1.5">
                            <div className="flex items-center gap-2">
                              <span className="px-2 py-0.5 rounded bg-white border border-slate-200 font-bold text-[10px]">
                                {n.category}
                              </span>
                              {n.isPinned && (
                                <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold text-[10px]">
                                  PINNED
                                </span>
                              )}
                              <span className="font-semibold text-slate-700">{n.authorName || 'Recruiter'}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleTogglePinNote(n)}
                                className="text-[11px] font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
                              >
                                {n.isPinned ? 'Unpin' : 'Pin'}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteNote(n.id)}
                                className="text-[11px] font-semibold text-rose-600 hover:underline cursor-pointer"
                              >
                                Delete
                              </button>
                            </div>
                          </div>
                          <p className="text-slate-800 whitespace-pre-line">{n.note}</p>
                          <div className="text-[10px] text-slate-400 mt-1.5">
                            {new Date(n.createdAt).toLocaleString()}
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {activityHistory.length > 0 && (
                    <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs">
                      <h3 className="text-sm font-extrabold text-slate-900 mb-3">Profile Activity Audit</h3>
                      <div className="space-y-2">
                        {activityHistory.map((act: any) => (
                          <div key={act.id} className="text-xs flex items-center justify-between border-b border-slate-100 pb-2 last:border-0">
                            <div>
                              <span className="font-semibold text-slate-800">{act.summary}</span>
                              <span className="text-slate-400 ml-2">({act.actorEmail || act.actorRole || 'System'})</span>
                            </div>
                            <span className="text-[11px] text-slate-400">{new Date(act.createdAt).toLocaleString()}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Tab 4: Experience & Resume Text */}
            {activeTab === 'resume' && (
              <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-xs space-y-6">
                <div>
                  <h3 className="text-sm font-extrabold text-slate-900 mb-3">Work Experience</h3>
                  {(!c.experience || c.experience.length === 0) ? (
                    <p className="text-xs text-slate-400">No structured work experience entries parsed.</p>
                  ) : (
                    <div className="space-y-3">
                      {c.experience.map((ex: any, i: number) => (
                        <div key={`exp-${i}`} className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs">
                          <div className="font-bold text-slate-900 text-sm">{ex.title || 'Role'}</div>
                          <div className="text-slate-600 font-semibold">
                            {ex.company || 'Company'} {[ex.startDate, ex.endDate].filter(Boolean).length ? `(${[ex.startDate, ex.endDate].filter(Boolean).join(' – ')})` : ''}
                          </div>
                          {ex.description && <p className="text-slate-600 mt-1.5 whitespace-pre-line">{ex.description}</p>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {c.rawText && (
                  <div>
                    <h3 className="text-sm font-extrabold text-slate-900 mb-2">Extracted Resume Text</h3>
                    <pre className="p-4 rounded-xl bg-slate-900 text-slate-100 text-xs overflow-x-auto whitespace-pre-wrap max-h-96">
                      {c.rawText}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </main>

      {/* Edit Profile Modal */}
      {showEditModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto p-6 shadow-xl border border-slate-200">
            <div className="flex items-center justify-between mb-4 pb-3 border-b border-slate-100">
              <h3 className="text-lg font-extrabold text-slate-900">Edit Candidate Profile</h3>
              <button type="button" onClick={() => setShowEditModal(false)} className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer">✕</button>
            </div>
            {editError && (
              <div className="mb-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">{editError}</div>
            )}
            <form onSubmit={handleSaveEdit} className="space-y-3 text-sm">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input required value={editForm.name || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, name: e.target.value }))} placeholder="Full Name" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input type="email" value={editForm.email || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, email: e.target.value }))} placeholder="Email" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.phone || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, phone: e.target.value }))} placeholder="Phone" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.location || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, location: e.target.value }))} placeholder="Location" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.currentTitle || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, currentTitle: e.target.value }))} placeholder="Current Title" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.currentCompany || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, currentCompany: e.target.value }))} placeholder="Current Company" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.totalExperience || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, totalExperience: e.target.value }))} placeholder="Total Experience" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.relevantExperience || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, relevantExperience: e.target.value }))} placeholder="Relevant Experience" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.currentCtc || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, currentCtc: e.target.value }))} placeholder="Current CTC" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.expectedCtc || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, expectedCtc: e.target.value }))} placeholder="Expected CTC" className="px-3 py-2 rounded-xl border border-slate-200" />
                <input value={editForm.noticePeriod || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, noticePeriod: e.target.value }))} placeholder="Notice Period" className="px-3 py-2 rounded-xl border border-slate-200" />
                <select value={editForm.source || 'manual_entry'} onChange={(e) => setEditForm((p: any) => ({ ...p, source: e.target.value }))} className="px-3 py-2 rounded-xl border border-slate-200 bg-white">
                  {SOURCE_OPTIONS.map((s) => (
                    <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>
                  ))}
                </select>
              </div>
              <input value={editForm.skills || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, skills: e.target.value }))} placeholder="Skills (comma-separated)" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
              <input value={editForm.linkedinUrl || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, linkedinUrl: e.target.value }))} placeholder="LinkedIn URL" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
              <textarea rows={3} value={editForm.summary || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, summary: e.target.value }))} placeholder="Summary" className="w-full px-3 py-2 rounded-xl border border-slate-200" />
              <div className="pt-2 border-t border-slate-100">
                <div className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500 mb-2">
                  Submission & Personal Dossier Details
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input value={editForm.fatherName || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, fatherName: e.target.value }))} placeholder="Father's Name" className="px-3 py-2 rounded-xl border border-slate-200" />
                  <input value={editForm.dob || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, dob: e.target.value }))} placeholder="Date of Birth (e.g. 1998-05-14)" className="px-3 py-2 rounded-xl border border-slate-200" />
                  <input value={editForm.altMobileNumber || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, altMobileNumber: e.target.value }))} placeholder="Alternate Mobile Number" className="px-3 py-2 rounded-xl border border-slate-200" />
                  <input value={editForm.maritalStatus || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, maritalStatus: e.target.value }))} placeholder="Marital Status (Single / Married)" className="px-3 py-2 rounded-xl border border-slate-200" />
                  <input value={editForm.qualification || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, qualification: e.target.value }))} placeholder="Qualification (e.g. B.Tech / BCA / Graduate)" className="px-3 py-2 rounded-xl border border-slate-200" />
                  <input value={editForm.languagesKnown || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, languagesKnown: e.target.value }))} placeholder="Languages Known (e.g. English, Hindi)" className="px-3 py-2 rounded-xl border border-slate-200" />
                  <input value={editForm.aadhaarNumber || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, aadhaarNumber: e.target.value }))} placeholder="Aadhaar Number" className="px-3 py-2 rounded-xl border border-slate-200" />
                  <input value={editForm.panNumber || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, panNumber: e.target.value.toUpperCase() }))} placeholder="PAN Number" className="px-3 py-2 rounded-xl border border-slate-200 uppercase" />
                  <input value={editForm.process || ''} onChange={(e) => setEditForm((p: any) => ({ ...p, process: e.target.value }))} placeholder="Process" className="px-3 py-2 rounded-xl border border-slate-200 sm:col-span-2" />
                </div>
              </div>
              <div className="flex justify-end gap-3 pt-2">
                <button type="button" onClick={() => setShowEditModal(false)} className="px-4 py-2 rounded-xl border border-slate-200 text-slate-700 font-semibold cursor-pointer">Cancel</button>
                <button type="submit" disabled={editSaving} className="px-5 py-2 rounded-xl bg-[#3563E9] text-white font-bold cursor-pointer">
                  {editSaving ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create Independent Application Modal */}
      {showCreateAppModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-200">
            <div className="flex items-center justify-between mb-4 pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-lg font-extrabold text-slate-900">Create Job Application</h3>
                <p className="text-xs text-slate-500">Creates a dedicated application for {c?.name || 'this candidate'} without duplicating their profile.</p>
              </div>
              <button type="button" onClick={() => setShowCreateAppModal(false)} className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer">✕</button>
            </div>
            {createAppError && (
              <div className="mb-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">{createAppError}</div>
            )}
            <form onSubmit={handleCreateApplication} className="space-y-3.5 text-xs">
              <div>
                <label className="block font-bold text-slate-700 mb-1">Select Job Requisition *</label>
                <select
                  required
                  value={appJobId}
                  onChange={(e) => setAppJobId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-semibold"
                >
                  {appJobsList.length === 0 && <option value="">No open jobs found</option>}
                  {appJobsList.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.position} — {j.client}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Initial Stage</label>
                  <select value={appStage} onChange={(e) => setAppStage(e.target.value)} className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-semibold">
                    <option value="SOURCED">Sourced</option>
                    <option value="SCREENING">AI Screening</option>
                    <option value="SHORTLISTED">Shortlisted</option>
                    <option value="ROUND_1">Round 1</option>
                  </select>
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Application Source</label>
                  <select value={appSource} onChange={(e) => setAppSource(e.target.value)} className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-semibold">
                    {SOURCE_OPTIONS.map((s) => (
                      <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>
                    ))}
                    <option value="manual_assignment">manual assignment</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block font-bold text-slate-700 mb-1">Assign Recruiter</label>
                <select value={appRecruiterId} onChange={(e) => setAppRecruiterId(e.target.value)} className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-semibold">
                  <option value="">Current User (Default)</option>
                  {appRecruitersList.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name || u.email} ({u.role})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-bold text-slate-700 mb-1">Initial Note (optional)</label>
                <textarea
                  rows={2}
                  value={appNotes}
                  onChange={(e) => setAppNotes(e.target.value)}
                  placeholder="Optional recruiter rationale..."
                  className="w-full px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>
              <label className="flex items-center gap-2 font-semibold text-slate-700 cursor-pointer">
                <input type="checkbox" checked={appRunEval} onChange={(e) => setAppRunEval(e.target.checked)} />
                <span>Also compute AI match evaluation score against selected job</span>
              </label>
              <div className="flex justify-end gap-3 pt-2">
                <button type="button" onClick={() => setShowCreateAppModal(false)} className="px-4 py-2 rounded-xl border border-slate-200 text-slate-700 font-bold cursor-pointer">
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingApp || !appJobId}
                  className="px-5 py-2 rounded-xl bg-brand-orange text-white font-bold hover:bg-brand-orange-hover disabled:opacity-50 cursor-pointer"
                >
                  {creatingApp ? 'Creating...' : 'Create Application'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* AI Evaluation Modal */}
      {showEvalModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-xl border border-slate-200">
            <div className="flex items-center justify-between mb-4 pb-3 border-b border-slate-100">
              <h3 className="text-lg font-extrabold text-slate-900">Evaluate Candidate Against Job</h3>
              <button type="button" onClick={() => setShowEvalModal(false)} className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer">✕</button>
            </div>
            {evalError && (
              <div className="mb-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">{evalError}</div>
            )}
            <div className="space-y-4 text-sm">
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">Select Open Job Requisition</label>
                <select
                  value={selectedJobId}
                  onChange={(e) => setSelectedJobId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                >
                  {availableJobs.length === 0 && <option value="">No active requisitions found</option>}
                  {availableJobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.position} — {j.client}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex justify-end gap-3">
                <button type="button" onClick={() => setShowEvalModal(false)} className="px-4 py-2 rounded-xl border border-slate-200 text-slate-700 font-semibold cursor-pointer">
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={evaluating || !selectedJobId}
                  onClick={handleRunEvaluation}
                  className="px-5 py-2 rounded-xl bg-indigo-600 text-white font-bold hover:bg-indigo-700 disabled:opacity-50 cursor-pointer"
                >
                  {evaluating ? 'Running AI Evaluation...' : 'Run AI Evaluation'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
