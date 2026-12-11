'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';
import { getResolvedBackendUrl } from '@/lib/backendUrl';

const STAGE_OPTIONS = [
  'NEW_CV',
  'AI_SCREENING',
  'RECRUITER_REVIEW',
  'SHORTLISTED',
  'SUBMITTED_TO_CLIENT',
  'CLIENT_REVIEW',
  'INTERVIEW_IN_PROGRESS',
  'SELECTED',
  'REJECTED',
  'OFFERED',
  'JOINED',
  'DROPPED',
  'WITHDRAWN',
  'ON_HOLD',
];

const OUTCOME_OPTIONS = [
  'IN_PROGRESS',
  'SHORTLISTED',
  'SUBMITTED',
  'INTERVIEWING',
  'SELECTED',
  'OFFERED',
  'HIRED',
  'REJECTED',
  'ON_HOLD',
  'WITHDRAWN',
];

const SOURCE_OPTIONS = [
  'manual_assignment',
  'manual_entry',
  'resume_upload',
  'naukri',
  'linkedin',
  'referral',
  'job_board',
  'career_portal',
  'internal_pool',
  'vendor',
  'other',
];

export default function ApplicationDetailPage() {
  const params = useParams<{ id: string }>();
  const appId = String(params?.id || '');
  const { token, isAuthenticated, isLoading: authLoading } = useAuth();

  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Independent Application Edit Controls
  const [stage, setStage] = useState('SCREENING');
  const [outcome, setOutcome] = useState('IN_PROGRESS');
  const [assignedRecruiterId, setAssignedRecruiterId] = useState('');
  const [source, setSource] = useState('manual_assignment');
  const [currentRound, setCurrentRound] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');
  const [updateNote, setUpdateNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [evaluatingApp, setEvaluatingApp] = useState(false);
  const [offerStatus, setOfferStatus] = useState('DRAFT');
  const [offeredCtc, setOfferedCtc] = useState('');
  const [offerDate, setOfferDate] = useState('');
  const [expectedJoiningDate, setExpectedJoiningDate] = useState('');
  const [actualJoiningDate, setActualJoiningDate] = useState('');
  const [offerReason, setOfferReason] = useState('');
  const [replacementPeriodDays, setReplacementPeriodDays] = useState('90');
  const [replacementStatus, setReplacementStatus] = useState('');
  const [invoiceStatus, setInvoiceStatus] = useState('NOT_APPLICABLE');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceAmount, setInvoiceAmount] = useState('');
  const [offerNotes, setOfferNotes] = useState('');
  const [savingOffer, setSavingOffer] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const loadApplication = useCallback(async () => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !appId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetchApi<any>(`/api/applications/${encodeURIComponent(appId)}`, { cache: 'no-store' }, authToken);
      setData(res);
      const a = res?.application;
      if (a) {
        setStage(a.currentStage || a.stage || 'SCREENING');
        setOutcome(a.outcome || 'IN_PROGRESS');
        setAssignedRecruiterId(a.assignedRecruiterId || '');
        setSource(a.source || 'manual_assignment');
        setCurrentRound(a.currentRound || '');
        setRejectionReason(a.rejectionReason || '');
        if (a.offerPlacement) {
          setOfferStatus(a.offerPlacement.offerStatus || 'DRAFT');
          setOfferedCtc(a.offerPlacement.offeredCtc || '');
          setOfferDate(a.offerPlacement.offerDate ? String(a.offerPlacement.offerDate).slice(0, 10) : '');
          setExpectedJoiningDate(
            a.offerPlacement.expectedJoiningDate ? String(a.offerPlacement.expectedJoiningDate).slice(0, 10) : ''
          );
          setActualJoiningDate(
            a.offerPlacement.actualJoiningDate ? String(a.offerPlacement.actualJoiningDate).slice(0, 10) : ''
          );
          setOfferReason(
            a.offerPlacement.declineReason || a.offerPlacement.noShowReason || a.offerPlacement.dropoutReason || ''
          );
          setReplacementPeriodDays(
            a.offerPlacement.replacementPeriodDays !== null && a.offerPlacement.replacementPeriodDays !== undefined
              ? String(a.offerPlacement.replacementPeriodDays)
              : '90'
          );
          setReplacementStatus(a.offerPlacement.replacementStatus || '');
          setInvoiceStatus(a.offerPlacement.invoiceStatus || 'NOT_APPLICABLE');
          setInvoiceNumber(a.offerPlacement.invoiceNumber || '');
          setInvoiceAmount(a.offerPlacement.invoiceAmount || '');
          setOfferNotes(a.offerPlacement.notes || '');
        } else {
          setOfferStatus('DRAFT');
          setOfferedCtc('');
          setOfferDate('');
          setExpectedJoiningDate('');
          setActualJoiningDate('');
          setOfferReason('');
          setReplacementPeriodDays('90');
          setReplacementStatus('');
          setInvoiceStatus('NOT_APPLICABLE');
          setInvoiceNumber('');
          setInvoiceAmount('');
          setOfferNotes('');
        }
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load application details');
    } finally {
      setLoading(false);
    }
  }, [token, appId]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      loadApplication();
    } else if (!authLoading && !isAuthenticated) {
      setLoading(false);
    }
  }, [authLoading, isAuthenticated, loadApplication]);

  const handleSaveApplication = async (e: React.FormEvent) => {
    e.preventDefault();
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !data?.application?.id) return;
    setSaving(true);
    try {
      await fetchApi(
        `/api/applications/${encodeURIComponent(data.application.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            currentStage: stage,
            outcome,
            assignedRecruiterId: assignedRecruiterId || null,
            source,
            currentRound: currentRound.trim() || null,
            rejectionReason: rejectionReason.trim() || null,
            note: updateNote.trim() || undefined,
          }),
        },
        authToken
      );
      setUpdateNote('');
      showToast(`Saved independent progress for ${data.application.applicationCode || 'application'}`);
      await loadApplication();
    } catch (err: any) {
      showToast(err?.message || 'Could not update application');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveOffer = async (e: React.FormEvent) => {
    e.preventDefault();
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !data?.application?.id) return;
    setSavingOffer(true);
    try {
      const payload: Record<string, any> = {
        offerStatus,
        offeredCtc: offeredCtc.trim() || null,
        offerDate: offerDate || null,
        expectedJoiningDate: expectedJoiningDate || null,
        actualJoiningDate: actualJoiningDate || null,
        replacementPeriodDays: replacementPeriodDays !== '' ? Number(replacementPeriodDays) : undefined,
        ...(replacementStatus ? { replacementStatus } : {}),
        invoiceStatus,
        invoiceNumber: invoiceNumber.trim() || null,
        invoiceAmount: invoiceAmount.trim() || null,
        notes: offerNotes.trim() || null,
      };
      if (offerStatus === 'DECLINED' || offerStatus === 'WITHDRAWN') payload.declineReason = offerReason.trim() || null;
      if (offerStatus === 'NO_SHOW') payload.noShowReason = offerReason.trim() || null;
      if (offerStatus === 'DROPPED') payload.dropoutReason = offerReason.trim() || null;

      await fetchApi(
        `/api/applications/${encodeURIComponent(data.application.id)}/offer`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        authToken
      );
      showToast('Offer & joining status updated (follow-up triggers synced)');
      await loadApplication();
    } catch (err: any) {
      showToast(err?.message || 'Could not update offer details');
    } finally {
      setSavingOffer(false);
    }
  };

  const handleRunApplicationEvaluation = async () => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !data?.application?.id) return;
    setEvaluatingApp(true);
    try {
      const res = await fetchApi<any>(
        `/api/applications/${encodeURIComponent(data.application.id)}/evaluate`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' } },
        authToken
      );
      showToast(`JD evaluation v${res?.currentVersion || 1} completed (${res?.overallScore ?? 0}% match)`);
      await loadApplication();
    } catch (err: any) {
      showToast(err?.message || 'Could not evaluate application against JD');
    } finally {
      setEvaluatingApp(false);
    }
  };

  const handleOpenCv = async (download: boolean) => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    const cand = data?.candidate;
    if (!authToken || !cand?.id) return;
    const jobPath = data?.job?.id || 'pool';
    const urlPath = `/jobs/${encodeURIComponent(jobPath)}/candidates/${encodeURIComponent(cand.id)}/cv${download ? '?download=1' : ''}`;
    const base = getResolvedBackendUrl();
    let res = await fetch(`${base}${urlPath}`, { headers: { Authorization: `Bearer ${authToken}` } }).catch(() => null);
    if (!res || !res.ok) {
      res = await fetch(`/api${urlPath}`, { headers: { Authorization: `Bearer ${authToken}` } }).catch(() => null);
    }
    if (!res || !res.ok) {
      showToast('Original CV file is unavailable for this candidate.');
      return;
    }
    const blob = await res.blob();
    const objectUrl = window.URL.createObjectURL(blob);
    if (download) {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = cand.resume_file_url || `${cand.name || 'Candidate'}_CV.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } else {
      window.open(objectUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const app = data?.application;
  const cand = data?.candidate;
  const job = data?.job;
  const siblings: any[] = data?.siblingApplications || [];
  const recruiters: any[] = data?.recruiters || [];

  return (
    <div className="min-h-screen bg-[#EEF2F6] text-[#1E293B] flex flex-col justify-between">
      <Header />

      <main className="max-w-7xl mx-auto px-4 sm:px-6 pt-24 pb-16 w-full flex-1">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div className="flex items-center gap-3 text-xs font-bold">
            <Link href="/applications" className="text-slate-600 hover:text-brand-orange">
              ← Applications Directory
            </Link>
            {cand?.id && (
              <>
                <span className="text-slate-300">|</span>
                <Link href={`/candidates/${cand.id}`} className="text-[#3563E9] hover:underline">
                  Permanent Profile: {cand.name}
                </Link>
              </>
            )}
            {job?.id && (
              <>
                <span className="text-slate-300">|</span>
                <Link href={`/jobs/${job.id}`} className="text-slate-700 hover:text-brand-orange">
                  Job: {job.jobCode ? `${job.jobCode} • ` : ''}{job.position}
                </Link>
              </>
            )}
          </div>
        </div>

        {loading && (
          <div className="p-16 text-center bg-white rounded-3xl border border-slate-200 text-slate-400">
            Loading application record and candidate details...
          </div>
        )}

        {error && !loading && (
          <div className="p-6 rounded-2xl bg-rose-50 border border-rose-200 text-rose-700 text-sm font-semibold">
            {error}
          </div>
        )}

        {app && !loading && (
          <div className="space-y-6">
            {/* Application Header Card */}
            <div className="bg-white border border-slate-200/90 rounded-3xl p-6 md:p-8 shadow-sm">
              <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-6 pb-6 border-b border-slate-100">
                <div>
                  <div className="flex flex-wrap items-center gap-2 mb-2">
                    <span className="px-2.5 py-1 rounded-lg bg-slate-900 text-white text-xs font-mono font-bold">
                      {app.applicationCode || app.id.slice(0, 8)}
                    </span>
                    <span className="px-3 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs font-bold">
                      Stage: {String(app.currentStage || app.stage).replace(/_/g, ' ')}
                    </span>
                    <span className={`px-3 py-1 rounded-full text-xs font-bold border ${
                      app.outcome === 'HIRED' || app.outcome === 'SELECTED'
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                        : app.outcome === 'REJECTED'
                        ? 'bg-rose-50 text-rose-700 border-rose-200'
                        : 'bg-amber-50 text-amber-800 border-amber-200'
                    }`}>
                      Outcome: {app.outcome || 'IN_PROGRESS'}
                    </span>
                    <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 border border-slate-200 text-xs font-semibold">
                      Source: {app.source || 'manual_upload'}
                    </span>
                  </div>

                  <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900">
                    {cand?.name || 'Candidate'} → {job?.position || 'Job Requisition'}
                  </h1>
                  <p className="text-xs text-slate-500 mt-1">
                    Client: <strong className="text-slate-800">{job?.client || '—'}</strong>
                    {' • '}Assigned Recruiter: <strong className="text-slate-800">{app.assignedRecruiter?.name || app.assignedRecruiter?.email || 'Unassigned'}</strong>
                    {typeof app.match_score === 'number' && (
                      <>
                        {' • '}AI Match Score: <strong className="text-brand-orange">{Math.round(app.match_score)}%</strong>
                      </>
                    )}
                  </p>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 shrink-0 text-xs">
                  <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-slate-200">
                    <span className="text-[10px] font-bold uppercase text-slate-400 block">Created Date</span>
                    <span className="font-bold text-slate-900">
                      {new Date(app.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                    </span>
                  </div>
                  <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-slate-200">
                    <span className="text-[10px] font-bold uppercase text-slate-400 block">Stage-Entry Date</span>
                    <span className="font-bold text-slate-900">
                      {app.stageEnteredAt
                        ? new Date(app.stageEnteredAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
                        : new Date(app.updated_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                    </span>
                  </div>
                  <div className="p-3 rounded-2xl bg-[#F8FAFC] border border-slate-200">
                    <span className="text-[10px] font-bold uppercase text-slate-400 block">Status</span>
                    <span className="font-bold text-slate-900 uppercase">{app.status || 'active'}</span>
                  </div>
                </div>
              </div>

              {/* Independent Progress Isolation Banner */}
              <div className="mt-4 p-3 rounded-2xl bg-blue-50/70 border border-blue-200 text-xs text-blue-900 flex items-center justify-between gap-4 flex-wrap">
                <span>
                  <strong>Independent Application State:</strong> Updating stage, outcome, or recruiter here applies strictly to{' '}
                  <strong>{app.applicationCode || 'this application'}</strong> ({job?.position}) and never alters {cand?.name}&apos;s other job applications.
                </span>
                {siblings.length > 0 && (
                  <span className="font-bold text-blue-800">{siblings.length} other application(s) on file</span>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              {/* Left 2 cols: Candidate Details inside this Application + Stage/Outcome Controls */}
              <div className="lg:col-span-2 space-y-6">
                {/* Embedded Candidate Details */}
                {cand && (
                  <div className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm">
                    <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100 mb-4">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-base font-extrabold text-slate-900">Candidate Details</span>
                          {cand.candidateCode && (
                            <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px] font-mono font-bold text-slate-700">
                              {cand.candidateCode}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500">Permanent candidate dossier attached to this application</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleOpenCv(true)}
                          className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold cursor-pointer"
                        >
                          Download CV
                        </button>
                        <Link
                          href={`/candidates/${cand.id}`}
                          className="px-3 py-1.5 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold"
                        >
                          Open Full Profile →
                        </Link>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-xs">
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Full Name</span>
                        <span className="font-bold text-slate-900">{cand.name || '—'}</span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Email</span>
                        <span className="font-semibold text-slate-800 break-all">{cand.email || '—'}</span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Phone</span>
                        <span className="font-semibold text-slate-800">{cand.phone || '—'}</span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Location</span>
                        <span className="font-semibold text-slate-800">{cand.location || '—'}</span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Current Title / Co.</span>
                        <span className="font-semibold text-slate-800">
                          {[cand.current_title, cand.current_company].filter(Boolean).join(' @ ') || '—'}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Experience</span>
                        <span className="font-semibold text-slate-800">{cand.total_experience || '—'}</span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Current / Expected CTC</span>
                        <span className="font-semibold text-slate-800">
                          {cand.currentCtc || '—'} / {cand.expectedCtc || '—'}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Notice Period</span>
                        <span className="font-semibold text-slate-800">{cand.noticePeriod || '—'}</span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold uppercase text-slate-400 block">Profile Source</span>
                        <span className="font-semibold text-slate-800">{cand.source || '—'}</span>
                      </div>
                    </div>

                    {Array.isArray(cand.skills) && cand.skills.length > 0 && (
                      <div className="mt-4 pt-3 border-t border-slate-100">
                        <span className="text-[10px] font-bold uppercase text-slate-400 block mb-2">Key Skills</span>
                        <div className="flex flex-wrap gap-1.5">
                          {cand.skills.slice(0, 16).map((sk: any) => (
                            <span key={sk.id || sk.skill} className="px-2.5 py-1 rounded-lg bg-slate-100 text-slate-800 text-[11px] font-semibold">
                              {sk.skill}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    {cand.summary && (
                      <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-700 leading-relaxed">
                        <span className="text-[10px] font-bold uppercase text-slate-400 block mb-1">Summary</span>
                        {cand.summary}
                      </div>
                    )}
                  </div>
                )}

                {/* Progress Timeline & Evaluation */}
                <div className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm space-y-5">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-3 flex-wrap gap-2">
                    <h2 className="text-base font-bold text-slate-900">
                      Application Timeline ({(app.events || []).length} events)
                    </h2>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={handleRunApplicationEvaluation}
                        disabled={evaluatingApp}
                        className="px-3 py-1.5 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
                      >
                        {evaluatingApp ? 'Evaluating...' : app.evaluations?.[0] ? '↻ Re-evaluate JD' : '✦ Run JD Evaluation'}
                      </button>
                      {app.evaluations?.[0] && (
                        <Link
                          href={`/evaluations/${app.evaluations[0].id || cand.id}?jobId=${app.job_id}`}
                          className="text-xs font-bold text-brand-orange hover:underline"
                        >
                          View AI Scorecard ({Math.round(app.evaluations[0].score)}% • v{app.evaluations[0].currentVersion || 1}) →
                        </Link>
                      )}
                    </div>
                  </div>

                  {(!app.events || app.events.length === 0) ? (
                    <p className="text-xs text-slate-400">
                      Created on {new Date(app.created_at).toLocaleString()}
                    </p>
                  ) : (
                    <div className="space-y-3 border-l-2 border-slate-200 pl-4 ml-1">
                      {app.events.map((ev: any) => (
                        <div key={ev.id} className="text-xs">
                          <div className="font-bold text-slate-900">
                            {ev.title}
                            {ev.toStage ? ` (${ev.fromStage ? `${ev.fromStage} → ` : ''}${ev.toStage})` : ''}
                          </div>
                          {ev.description && <div className="text-slate-600 mt-0.5">{ev.description}</div>}
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            {ev.actorName ? `${ev.actorName} • ` : ''}
                            {new Date(ev.createdAt).toLocaleString('en-GB')}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Right Col: Independent Update Form + Sibling Applications */}
              <div className="space-y-6">
                <form onSubmit={handleSaveApplication} className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm space-y-4">
                  <div className="border-b border-slate-100 pb-3">
                    <h2 className="text-base font-bold text-slate-900">Update Application</h2>
                    <p className="text-[11px] text-slate-500">Applies strictly to {app.applicationCode || 'this job application'}.</p>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">Pipeline Stage</label>
                    <select
                      value={stage}
                      onChange={(e) => setStage(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-900 outline-none focus:border-brand-orange"
                    >
                      {STAGE_OPTIONS.map((st) => (
                        <option key={st} value={st}>{st.replace(/_/g, ' ')}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">Application Outcome</label>
                    <select
                      value={outcome}
                      onChange={(e) => setOutcome(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-900 outline-none focus:border-brand-orange"
                    >
                      {OUTCOME_OPTIONS.map((o) => (
                        <option key={o} value={o}>{o.replace(/_/g, ' ')}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">Assigned Recruiter</label>
                    <select
                      value={assignedRecruiterId}
                      onChange={(e) => setAssignedRecruiterId(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-900 outline-none focus:border-brand-orange"
                    >
                      <option value="">Unassigned</option>
                      {recruiters.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name || r.email} ({r.role})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">Application Source</label>
                    <select
                      value={source}
                      onChange={(e) => setSource(e.target.value)}
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-900 outline-none focus:border-brand-orange"
                    >
                      {SOURCE_OPTIONS.map((s) => (
                        <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>
                      ))}
                      {!SOURCE_OPTIONS.includes(source) && <option value={source}>{source}</option>}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">Current Round (optional)</label>
                    <input
                      type="text"
                      value={currentRound}
                      onChange={(e) => setCurrentRound(e.target.value)}
                      placeholder="e.g. Technical Round 1"
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs outline-none focus:border-brand-orange"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">Rejection / Hold Reason (if applicable)</label>
                    <input
                      type="text"
                      value={rejectionReason}
                      onChange={(e) => setRejectionReason(e.target.value)}
                      placeholder="Reason for rejection or hold..."
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs outline-none focus:border-brand-orange"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">Activity Note</label>
                    <textarea
                      rows={2}
                      value={updateNote}
                      onChange={(e) => setUpdateNote(e.target.value)}
                      placeholder="Optional note added to timeline..."
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs outline-none focus:border-brand-orange resize-none"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={saving}
                    className="w-full py-2.5 rounded-xl bg-brand-orange hover:bg-brand-orange-hover text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
                  >
                    {saving ? 'Saving Updates...' : 'Save Application Update'}
                  </button>
                </form>

                {/* Offer & Placement Management (linked strictly to this application) */}
                <form onSubmit={handleSaveOffer} className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm space-y-3.5">
                  <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-2.5">
                    <div>
                      <div className="flex items-center gap-2">
                        <h2 className="text-sm font-bold text-slate-900">Offer &amp; Placement Tracker</h2>
                        {app.offerPlacement?.placementCode && (
                          <span className="font-mono text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800">
                            {app.offerPlacement.placementCode}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500">
                        Accepting creates a joining task; Joined starts placement &amp; replacement tracking.
                      </p>
                    </div>
                    <Link href="/offers" className="text-[11px] font-bold text-[#3563E9] hover:underline shrink-0">
                      Console →
                    </Link>
                  </div>

                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Offer Status</label>
                      <select
                        value={offerStatus}
                        onChange={(e) => setOfferStatus(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-bold text-slate-900"
                      >
                        {['DRAFT', 'EXTENDED', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'JOINED', 'NO_SHOW', 'DROPPED'].map((st) => (
                          <option key={st} value={st}>{st.replace(/_/g, ' ')}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Offered CTC / Package</label>
                      <input
                        type="text"
                        value={offeredCtc}
                        onChange={(e) => setOfferedCtc(e.target.value)}
                        placeholder="e.g. 16 LPA Fixed"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Offer Date</label>
                      <input
                        type="date"
                        value={offerDate}
                        onChange={(e) => setOfferDate(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Expected Join</label>
                      <input
                        type="date"
                        value={expectedJoiningDate}
                        onChange={(e) => setExpectedJoiningDate(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Actual Join</label>
                      <input
                        type="date"
                        value={actualJoiningDate}
                        onChange={(e) => setActualJoiningDate(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-slate-900"
                      />
                    </div>
                  </div>

                  {['DECLINED', 'WITHDRAWN', 'NO_SHOW', 'DROPPED'].includes(offerStatus) && (
                    <div className="text-xs">
                      <label className="block font-bold text-rose-700 mb-1">
                        {offerStatus === 'NO_SHOW' ? 'No-Show Reason' : offerStatus === 'DROPPED' ? 'Dropout Reason' : 'Rejection Reason'}
                      </label>
                      <input
                        type="text"
                        value={offerReason}
                        onChange={(e) => setOfferReason(e.target.value)}
                        placeholder="Reason for offer decline / no-show / dropout..."
                        className="w-full rounded-xl border border-rose-200 bg-rose-50/40 px-3 py-2"
                      />
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Replacement (Days)</label>
                      <input
                        type="number"
                        min={0}
                        max={730}
                        value={replacementPeriodDays}
                        onChange={(e) => setReplacementPeriodDays(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Replacement Status</label>
                      <select
                        value={replacementStatus}
                        onChange={(e) => setReplacementStatus(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 font-semibold"
                      >
                        <option value="">Auto</option>
                        <option value="NOT_APPLICABLE">Not Applicable</option>
                        <option value="ACTIVE">Active</option>
                        <option value="COMPLETED">Completed</option>
                        <option value="REPLACEMENT_REQUESTED">Requested</option>
                        <option value="REPLACED">Replaced</option>
                        <option value="WAIVED">Waived</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Invoice Status</label>
                      <select
                        value={invoiceStatus}
                        onChange={(e) => setInvoiceStatus(e.target.value)}
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2 py-2 font-semibold"
                      >
                        <option value="NOT_APPLICABLE">N/A</option>
                        <option value="PENDING">Pending</option>
                        <option value="RAISED">Raised</option>
                        <option value="PAID">Paid</option>
                        <option value="OVERDUE">Overdue</option>
                        <option value="CANCELLED">Cancelled</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Invoice #</label>
                      <input
                        type="text"
                        value={invoiceNumber}
                        onChange={(e) => setInvoiceNumber(e.target.value)}
                        placeholder="INV-001"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">Amount</label>
                      <input
                        type="text"
                        value={invoiceAmount}
                        onChange={(e) => setInvoiceAmount(e.target.value)}
                        placeholder="1.5L INR"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={savingOffer}
                    className="w-full py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {savingOffer ? 'Saving Offer & Placement...' : 'Save Offer & Placement'}
                  </button>
                </form>

                {/* Linked Follow-up Tasks */}
                <div className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
                    <h2 className="text-sm font-bold text-slate-900">
                      Follow-up Tasks ({Array.isArray(app.tasks) ? app.tasks.length : 0})
                    </h2>
                    <Link
                      href={`/tasks?create=1&applicationId=${encodeURIComponent(app.id)}&candidateId=${encodeURIComponent(cand?.id || '')}&jobId=${encodeURIComponent(job?.id || '')}`}
                      className="text-xs font-bold text-[#3563E9] hover:underline"
                    >
                      + Add Task
                    </Link>
                  </div>
                  {!Array.isArray(app.tasks) || app.tasks.length === 0 ? (
                    <p className="text-xs text-slate-400 italic">No follow-up tasks linked yet.</p>
                  ) : (
                    <div className="space-y-2">
                      {app.tasks.map((tk: any) => (
                        <Link
                          key={tk.id}
                          href="/tasks"
                          className="block p-3 rounded-2xl bg-slate-50 hover:bg-blue-50/40 border border-slate-200 transition-colors"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-bold text-slate-900 truncate">{tk.title}</span>
                            <span className="px-2 py-0.5 rounded-full bg-white border border-slate-200 text-[10px] font-bold text-slate-700 shrink-0">
                              {tk.status}
                            </span>
                          </div>
                          <div className="text-[10px] text-slate-500 mt-1">
                            {tk.taskType?.replace(/_/g, ' ')} • {tk.dueAt ? `Due ${new Date(tk.dueAt).toLocaleDateString()}` : 'No due date'}
                          </div>
                        </Link>
                      ))}
                    </div>
                  )}
                </div>

                {/* Other Independent Applications for Same Candidate */}
                <div className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-sm">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-3">
                    <h2 className="text-sm font-bold text-slate-900">
                      Other Applications ({siblings.length})
                    </h2>
                    {cand?.id && (
                      <Link href={`/candidates/${cand.id}`} className="text-xs font-bold text-[#3563E9] hover:underline">
                        View All →
                      </Link>
                    )}
                  </div>
                  {siblings.length === 0 ? (
                    <p className="text-xs text-slate-400 italic">No other job applications for {cand?.name}.</p>
                  ) : (
                    <div className="space-y-2.5">
                      {siblings.map((sib) => (
                        <Link
                          key={sib.id}
                          href={`/applications/${sib.id}`}
                          className="block p-3 rounded-2xl bg-[#F8FAFC] hover:bg-orange-50/40 border border-slate-200 transition-colors"
                        >
                          <div className="flex items-center justify-between gap-2 mb-1">
                            <span className="text-[10px] font-mono font-bold text-slate-600">
                              {sib.applicationCode || sib.id.slice(0, 8)}
                            </span>
                            <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[10px] font-bold">
                              {String(sib.currentStage || sib.stage).replace(/_/g, ' ')}
                            </span>
                          </div>
                          <div className="text-xs font-bold text-slate-900 truncate">{sib.job?.position || 'Job'}</div>
                          <div className="text-[11px] text-slate-500">
                            {sib.job?.client || '—'} • Outcome: {sib.outcome || 'IN_PROGRESS'}
                          </div>
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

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
