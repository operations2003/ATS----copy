'use client';

import React, { useEffect, useState } from 'react';
import { getResolvedBackendUrl } from '@/lib/backendUrl';

const LOCAL_DETAILS_KEY = 'tasknera_candidate_details_v1';

export interface CandidateDetailAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: string;
  uploadedByName?: string;
  uploadedByEmail?: string;
}

export interface CandidateSubmissionDetails {
  id: string;
  candidateId: string;
  jobId?: string;
  jobTitle?: string;
  clientName?: string;
  atsScore?: number | null;
  name: string;
  fatherName: string;
  contactNumber: string;
  email: string;
  dob: string;
  qualification: string;
  currentLocation: string;
  currentCtc: string;
  experience: string;
  process: string;
  languagesKnown: string;
  aadhaarNumber: string;
  panNumber: string;
  maritalStatus: string;
  altMobileNumber: string;
  submittedByName?: string;
  submittedByEmail?: string;
  submittedAt?: string;
  updatedAt?: string;
  files?: CandidateDetailAttachment[];
}

interface CandidateSubmitDetailsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmitted: (detail: CandidateSubmissionDetails) => void | Promise<void>;
  candidate: {
    id: string;
    name?: string;
    email?: string;
    phone?: string;
    location?: string;
    experience?: string;
    languages?: string;
    qualification?: string;
    atsScore?: number | null;
  } | null;
  job?: {
    id?: string;
    title?: string;
    client?: string;
  } | null;
  token?: string | null;
}

const INITIAL_FORM = {
  name: '',
  fatherName: '',
  contactNumber: '',
  altMobileNumber: '',
  email: '',
  dob: '',
  qualification: '',
  currentLocation: '',
  currentCtc: '',
  experience: '',
  process: '',
  languagesKnown: '',
  aadhaarNumber: '',
  panNumber: '',
  maritalStatus: '',
};

const saveLocalCandidateDetail = (detail: CandidateSubmissionDetails) => {
  if (typeof window === 'undefined') return;
  try {
    const raw = localStorage.getItem(LOCAL_DETAILS_KEY);
    const list: CandidateSubmissionDetails[] = raw ? JSON.parse(raw) : [];
    const safeList = Array.isArray(list) ? list : [];
    const idx = safeList.findIndex(
      (d) =>
        d.id === detail.id ||
        (d.candidateId === detail.candidateId && (!detail.jobId || d.jobId === detail.jobId))
    );
    if (idx >= 0) {
      safeList[idx] = { ...safeList[idx], ...detail };
    } else {
      safeList.unshift(detail);
    }
    localStorage.setItem(LOCAL_DETAILS_KEY, JSON.stringify(safeList));
  } catch {}
};

const requestDetailsEndpoint = async (path: string, init?: RequestInit): Promise<Response> => {
  const primaryBase = getResolvedBackendUrl();
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const proxyPath = normalizedPath.replace(/^\/candidates\/submission-details/, '/candidate-details');
  try {
    const res = await fetch(`${primaryBase}${normalizedPath}`, init);
    if (primaryBase !== '/api' && (res.status === 404 || res.status >= 502)) {
      return fetch(`/api${proxyPath}`, init);
    }
    return res;
  } catch (err) {
    if (primaryBase !== '/api') {
      return fetch(`/api${proxyPath}`, init);
    }
    throw err;
  }
};

export default function CandidateSubmitDetailsModal({
  isOpen,
  onClose,
  onSubmitted,
  candidate,
  job,
  token,
}: CandidateSubmitDetailsModalProps) {
  const [form, setForm] = useState(INITIAL_FORM);
  const [queuedFiles, setQueuedFiles] = useState<File[]>([]);
  const [savedFiles, setSavedFiles] = useState<CandidateDetailAttachment[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [isLoadingExisting, setIsLoadingExisting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || !candidate) return;

    setError(null);
    setQueuedFiles([]);
    setSavedFiles([]);
    setForm({
      ...INITIAL_FORM,
      name: candidate.name || '',
      contactNumber: candidate.phone || '',
      email: candidate.email || '',
      currentLocation: candidate.location || '',
      experience: candidate.experience || '',
      qualification: candidate.qualification || '',
      process: job?.title || '',
      languagesKnown: candidate.languages || '',
    });

    const authToken =
      token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken || !candidate.id) return;

    let cancelled = false;
    setIsLoadingExisting(true);
    const qs = job?.id ? `?jobId=${encodeURIComponent(job.id)}` : '';

    requestDetailsEndpoint(`/candidates/${encodeURIComponent(candidate.id)}/submission-details${qs}`, {
      headers: { Authorization: `Bearer ${authToken}` },
      cache: 'no-store',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        let d = data?.detail as CandidateSubmissionDetails | undefined;
        if (!d && typeof window !== 'undefined') {
          try {
            const raw = localStorage.getItem(LOCAL_DETAILS_KEY);
            const list: CandidateSubmissionDetails[] = raw ? JSON.parse(raw) : [];
            if (Array.isArray(list)) {
              d =
                list.find(
                  (item) => item.candidateId === candidate.id && (!job?.id || item.jobId === job.id)
                ) || list.find((item) => item.candidateId === candidate.id);
            }
          } catch {}
        }
        if (!d) return;
        setSavedFiles(Array.isArray(d.files) ? d.files : []);
        setForm({
          name: d.name || candidate.name || '',
          fatherName: d.fatherName || '',
          contactNumber: d.contactNumber || candidate.phone || '',
          altMobileNumber: d.altMobileNumber || '',
          email: d.email || candidate.email || '',
          dob: d.dob || '',
          qualification: d.qualification || candidate.qualification || '',
          currentLocation: d.currentLocation || candidate.location || '',
          currentCtc: d.currentCtc || '',
          experience: d.experience || candidate.experience || '',
          process: d.process || job?.title || '',
          languagesKnown: d.languagesKnown || candidate.languages || '',
          aadhaarNumber: d.aadhaarNumber || '',
          panNumber: d.panNumber || '',
          maritalStatus: d.maritalStatus || '',
        });
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setIsLoadingExisting(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, candidate, job?.id, job?.title, token]);

  if (!isOpen || !candidate) return null;

  const updateField = (key: keyof typeof INITIAL_FORM, value: string) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!form.name.trim()) {
      setError('Candidate Name is required.');
      return;
    }

    const authToken =
      token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    setIsSaving(true);
    try {
      const payload = {
        candidateId: candidate.id,
        jobId: job?.id || '',
        jobTitle: job?.title || form.process || '',
        clientName: job?.client || '',
        atsScore: typeof candidate.atsScore === 'number' ? candidate.atsScore : null,
        ...form,
        name: form.name.trim(),
        panNumber: form.panNumber.trim().toUpperCase(),
      };

      let savedDetail: CandidateSubmissionDetails = {
        id: job?.id ? `${candidate.id}:::${job.id}` : candidate.id,
        ...payload,
        submittedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const res = await requestDetailsEndpoint('/candidates/submission-details', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to save candidate details.');
      }

      if (data?.detail) {
        savedDetail = data.detail;
      }

      if (queuedFiles.length > 0 && authToken) {
        const fd = new FormData();
        queuedFiles.forEach((file) => fd.append('files', file));
        const uploadRes = await requestDetailsEndpoint(
          `/candidates/submission-details/${encodeURIComponent(savedDetail.id)}/files`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${authToken}` },
            body: fd,
          }
        );
        const uploadData = await uploadRes.json().catch(() => ({}));
        if (!uploadRes.ok) {
          throw new Error(uploadData?.error || 'Candidate details saved, but file upload failed.');
        }
        if (uploadData?.detail) {
          savedDetail = uploadData.detail;
        }
      }

      saveLocalCandidateDetail(savedDetail);
      if (typeof window !== 'undefined') {
        try {
          const rawPipe = localStorage.getItem('tasknera_recruitment_pipeline_v1');
          const pipeList: any[] = rawPipe ? JSON.parse(rawPipe) : [];
          if (Array.isArray(pipeList)) {
            const existingIdx = pipeList.findIndex(
              (p) => p.id === candidate.id || (savedDetail.name && p.name === savedDetail.name)
            );
            const entry = {
              id: candidate.id,
              name: savedDetail.name,
              role: savedDetail.jobTitle || savedDetail.process || 'Candidate',
              score: typeof savedDetail.atsScore === 'number' ? Math.round(savedDetail.atsScore) : 80,
              stage: 'Shortlisted',
              requisitionId: savedDetail.jobId || 'other',
              requisitionTitle: savedDetail.jobTitle || savedDetail.process || 'General Requisition',
              clientName: savedDetail.clientName || '',
              decision: 'SUBMIT',
              emailId: savedDetail.email,
              phoneNumber: savedDetail.contactNumber,
              currentLocation: savedDetail.currentLocation,
              totalWorkExperience: savedDetail.experience,
              currentCtc: savedDetail.currentCtc,
            };
            if (existingIdx >= 0) {
              pipeList[existingIdx] = {
                ...pipeList[existingIdx],
                ...entry,
                stage: pipeList[existingIdx].stage && pipeList[existingIdx].stage !== 'Screening'
                  ? pipeList[existingIdx].stage
                  : 'Shortlisted',
              };
            } else {
              pipeList.unshift(entry);
            }
            localStorage.setItem('tasknera_recruitment_pipeline_v1', JSON.stringify(pipeList));
          }
        } catch {}

        const syncDetail = { candidateId: candidate.id, jobId: savedDetail.jobId, decision: 'SUBMIT' };
        window.dispatchEvent(new CustomEvent('tasknera_portal_sync', { detail: syncDetail }));
        window.dispatchEvent(new CustomEvent('tasknera_pipeline_sync', { detail: syncDetail }));
      }

      await onSubmitted(savedDetail);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Could not submit candidate details.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[260] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSaving) onClose();
      }}
    >
      <div
        className="bg-white w-full max-w-3xl rounded-2xl border border-slate-200 shadow-2xl overflow-hidden my-auto max-h-[92vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between shrink-0">
          <div>
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-400" />
              <h2 className="text-base sm:text-lg font-extrabold tracking-tight">
                Candidate Submission Details Form
              </h2>
            </div>
            <p className="text-xs text-slate-300 mt-0.5">
              Complete candidate profile before submitting
              {job?.title ? ` for ${job.title}` : ''}
              {job?.client ? ` (${job.client})` : ''}
            </p>
          </div>
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
            title="Close form"
          >
            ✕
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-6 space-y-5">
          {error && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">
              {error}
            </div>
          )}

          {isLoadingExisting && (
            <div className="text-xs font-medium text-slate-500 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
              Loading saved candidate details...
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Name <span className="text-rose-500">*</span>
              </label>
              <input
                type="text"
                required
                value={form.name}
                onChange={(e) => updateField('name', e.target.value)}
                placeholder="Candidate full name"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Father Name
              </label>
              <input
                type="text"
                value={form.fatherName}
                onChange={(e) => updateField('fatherName', e.target.value)}
                placeholder="Father's full name"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Contact Number
              </label>
              <input
                type="text"
                value={form.contactNumber}
                onChange={(e) => updateField('contactNumber', e.target.value)}
                placeholder="+91 9876543210"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Alt. Mobile Number
              </label>
              <input
                type="text"
                value={form.altMobileNumber}
                onChange={(e) => updateField('altMobileNumber', e.target.value)}
                placeholder="Alternate mobile number"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Email ID
              </label>
              <input
                type="text"
                value={form.email}
                onChange={(e) => updateField('email', e.target.value)}
                placeholder="candidate@email.com"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                DOB
              </label>
              <input
                type="date"
                value={form.dob}
                onChange={(e) => updateField('dob', e.target.value)}
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Qualification
              </label>
              <input
                type="text"
                value={form.qualification}
                onChange={(e) => updateField('qualification', e.target.value)}
                placeholder="e.g. B.Tech, MBA, B.Com, Graduate"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Current Location
              </label>
              <input
                type="text"
                value={form.currentLocation}
                onChange={(e) => updateField('currentLocation', e.target.value)}
                placeholder="City, State"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Current CTC
              </label>
              <input
                type="text"
                value={form.currentCtc}
                onChange={(e) => updateField('currentCtc', e.target.value)}
                placeholder="e.g. 6.5 LPA / Fresher"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Experience
              </label>
              <input
                type="text"
                value={form.experience}
                onChange={(e) => updateField('experience', e.target.value)}
                placeholder="e.g. 3.5 Years / Fresher"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Process
              </label>
              <input
                type="text"
                value={form.process}
                onChange={(e) => updateField('process', e.target.value)}
                placeholder="e.g. Voice / Non-Voice / Backend / Sales"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Language Known
              </label>
              <input
                type="text"
                value={form.languagesKnown}
                onChange={(e) => updateField('languagesKnown', e.target.value)}
                placeholder="e.g. English, Hindi, Marathi"
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Aadhaar Number
              </label>
              <input
                type="text"
                value={form.aadhaarNumber}
                onChange={(e) => updateField('aadhaarNumber', e.target.value)}
                placeholder="XXXX XXXX XXXX"
                maxLength={14}
                className="w-full px-3.5 py-2 text-sm font-mono rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                PAN Number
              </label>
              <input
                type="text"
                value={form.panNumber}
                onChange={(e) => updateField('panNumber', e.target.value.toUpperCase())}
                placeholder="ABCDE1234F"
                maxLength={10}
                className="w-full px-3.5 py-2 text-sm font-mono uppercase rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Marital Status
              </label>
              <select
                value={form.maritalStatus}
                onChange={(e) => updateField('maritalStatus', e.target.value)}
                className="w-full px-3.5 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none bg-white"
              >
                <option value="">Select marital status</option>
                <option value="Single">Single</option>
                <option value="Married">Married</option>
                <option value="Divorced">Divorced</option>
                <option value="Widowed">Widowed</option>
                <option value="Other">Other</option>
              </select>
            </div>

            <div className="sm:col-span-2 pt-2 border-t border-slate-100">
              <label className="block text-xs font-bold text-slate-700 mb-1.5">
                Upload Candidate Documents / Files (Optional)
              </label>
              <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-3 space-y-2">
                <input
                  type="file"
                  multiple
                  accept=".pdf,.doc,.docx,.txt,.png,.jpg,.jpeg,.webp"
                  onChange={(e) => {
                    const selected = Array.from(e.target.files || []);
                    if (selected.length > 0) {
                      setQueuedFiles((prev) => [...prev, ...selected]);
                    }
                    e.target.value = '';
                  }}
                  className="block w-full text-xs text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-bold file:bg-slate-900 file:text-white hover:file:bg-slate-800 file:cursor-pointer cursor-pointer"
                />
                <p className="text-[11px] text-slate-500">
                  Saved files remain visible for every authorized viewer under Candidate Details (PDF, DOC, DOCX, TXT, PNG, JPG, WEBP up to 10MB each).
                </p>

                {queuedFiles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {queuedFiles.map((qf, idx) => (
                      <span
                        key={`${qf.name}-${idx}`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-orange-50 text-orange-800 border border-orange-200 text-[11px] font-semibold"
                      >
                        <span className="truncate max-w-[180px]">{qf.name}</span>
                        <button
                          type="button"
                          onClick={() => setQueuedFiles((prev) => prev.filter((_, i) => i !== idx))}
                          className="text-orange-700 hover:text-rose-700 font-bold cursor-pointer"
                          title="Remove from queue"
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {savedFiles.length > 0 && (
                  <div className="pt-1 space-y-1">
                    <div className="text-[11px] font-bold text-slate-600">Already Saved Files:</div>
                    <div className="flex flex-wrap gap-1.5">
                      {savedFiles.map((sf) => (
                        <span
                          key={sf.id}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-200 text-[11px] font-semibold"
                        >
                          <span className="truncate max-w-[180px]">{sf.fileName}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="pt-4 border-t border-slate-200 flex items-center justify-end gap-3">
            <button
              type="button"
              disabled={isSaving}
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-bold transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold shadow-xs disabled:opacity-50 transition-all cursor-pointer inline-flex items-center gap-1.5"
            >
              {isSaving ? 'Saving & Submitting...' : '✓ Save & Submit Candidate'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
