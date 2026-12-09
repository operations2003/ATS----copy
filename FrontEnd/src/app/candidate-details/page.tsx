'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { getResolvedBackendUrl } from '@/lib/backendUrl';
import CandidateSubmitDetailsModal, {
  CandidateDetailAttachment,
  CandidateSubmissionDetails,
} from '@/components/evaluation/CandidateSubmitDetailsModal';

const LOCAL_DETAILS_KEY = 'tasknera_candidate_details_v1';

const formatFileSize = (bytes?: number) => {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
};

export default function CandidateDetailsPage() {
  const { token, isAuthenticated } = useAuth();
  const [details, setDetails] = useState<CandidateSubmissionDetails[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [processFilter, setProcessFilter] = useState('ALL');
  const [selectedDetail, setSelectedDetail] = useState<CandidateSubmissionDetails | null>(null);
  const [editingDetail, setEditingDetail] = useState<CandidateSubmissionDetails | null>(null);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [uploadingDetailId, setUploadingDetailId] = useState<string | null>(null);
  const [uploadingCvDetailId, setUploadingCvDetailId] = useState<string | null>(null);
  const [fileBusyId, setFileBusyId] = useState<string | null>(null);
  const [cvBusyId, setCvBusyId] = useState<string | null>(null);
  const uploadTargetDetailRef = useRef<CandidateSubmissionDetails | null>(null);
  const uploadOriginalCvTargetRef = useRef<CandidateSubmissionDetails | null>(null);
  const rowFileInputRef = useRef<HTMLInputElement | null>(null);
  const originalCvInputRef = useRef<HTMLInputElement | null>(null);

  const requestFileEndpoint = useCallback(
    async (detailId: string, subPath = '', init?: RequestInit): Promise<Response> => {
      const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
      const primaryBase = getResolvedBackendUrl();
      const encodedId = encodeURIComponent(detailId);
      const backendPath = `${primaryBase}/candidates/submission-details/${encodedId}/files${subPath}`;
      const proxyPath = `/api/candidate-details/${encodedId}/files${subPath}`;
      const headers = {
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        ...(init?.headers || {}),
      };
      try {
        const res = await fetch(backendPath, { ...init, headers });
        if (primaryBase !== '/api' && (res.status === 404 || res.status >= 502)) {
          return fetch(proxyPath, { ...init, headers });
        }
        return res;
      } catch (err) {
        if (primaryBase !== '/api') {
          return fetch(proxyPath, { ...init, headers });
        }
        throw err;
      }
    },
    [token]
  );

  const applyUpdatedDetail = useCallback((updated: CandidateSubmissionDetails) => {
    setDetails((prev) => {
      const next = prev.map((d) => (d.id === updated.id ? updated : d));
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(LOCAL_DETAILS_KEY, JSON.stringify(next));
        } catch {}
      }
      return next;
    });
    setSelectedDetail((prev) => (prev && prev.id === updated.id ? updated : prev));
  }, []);

  const triggerUploadForCandidate = (detail: CandidateSubmissionDetails) => {
    uploadTargetDetailRef.current = detail;
    rowFileInputRef.current?.click();
  };

  const handleUploadFilesForDetail = async (detail: CandidateSubmissionDetails, fileList: FileList | null) => {
    if (!detail || !fileList || fileList.length === 0) return;
    const filesArr = Array.from(fileList);
    for (const f of filesArr) {
      if (f.size > 10 * 1024 * 1024) {
        alert(`File "${f.name}" exceeds the 10MB limit.`);
        return;
      }
    }

    setUploadingDetailId(detail.id);
    setError(null);
    try {
      const fd = new FormData();
      filesArr.forEach((f) => fd.append('files', f));
      const res = await requestFileEndpoint(detail.id, '', {
        method: 'POST',
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to upload file.');
      }
      if (data?.detail) {
        applyUpdatedDetail(data.detail);
      } else {
        await fetchDetails();
      }
    } catch (err: any) {
      setError(err?.message || 'File upload failed.');
    } finally {
      setUploadingDetailId(null);
      uploadTargetDetailRef.current = null;
      if (rowFileInputRef.current) rowFileInputRef.current.value = '';
    }
  };

  const handleOpenOrDownloadFile = async (
    detail: CandidateSubmissionDetails,
    file: CandidateDetailAttachment,
    download = false
  ) => {
    setFileBusyId(file.id);
    setError(null);
    try {
      const qs = download ? '?download=1' : '';
      const res = await requestFileEndpoint(detail.id, `/${encodeURIComponent(file.id)}${qs}`, {
        cache: 'no-store',
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error || 'Could not load file.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      if (download) {
        const a = document.createElement('a');
        a.href = url;
        a.download = file.fileName || 'candidate-file';
        a.click();
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err: any) {
      setError(err?.message || 'Unable to open saved file.');
    } finally {
      setFileBusyId(null);
    }
  };

  const handleOpenOrDownloadOriginalCv = async (detail: CandidateSubmissionDetails, download = true) => {
    if (!detail.candidateId) {
      setError('No linked candidate ID found for downloading original CV.');
      return;
    }

    setCvBusyId(detail.id);
    setError(null);
    try {
      const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
      const primaryBase = getResolvedBackendUrl();
      const encodedCandId = encodeURIComponent(detail.candidateId);
      const qs = download ? '?download=1' : '?inline=1';
      const backendPath = `${primaryBase}/candidates/${encodedCandId}/cv${qs}`;
      const proxyPath = `/api/candidates/${encodedCandId}/cv${qs}`;
      const headers: HeadersInit = authToken ? { Authorization: `Bearer ${authToken}` } : {};

      let res: Response | null = await fetch(backendPath, { headers, cache: 'no-store' }).catch(() => null);
      if (!res || (primaryBase !== '/api' && (res.status === 404 || res.status >= 502))) {
        res = await fetch(proxyPath, { headers, cache: 'no-store' });
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error || 'Original CV is not stored on the server for this candidate.');
      }

      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') || '';
      const utfMatch = disp.match(/filename\*=UTF-8''([^;\n]+)/i);
      const plainMatch = disp.match(/filename="([^"]+)"/i);
      const headerName =
        (utfMatch?.[1] ? decodeURIComponent(utfMatch[1]) : '') ||
        plainMatch?.[1] ||
        res.headers.get('x-candidate-file-name') ||
        detail.originalCvFileName ||
        `${(detail.name || 'Candidate').replace(/\s+/g, '_')}_CV.pdf`;
      const url = URL.createObjectURL(blob);

      if (download) {
        const a = document.createElement('a');
        a.href = url;
        a.download = headerName;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err: any) {
      setError(err?.message || 'Unable to download original uploaded CV.');
    } finally {
      setCvBusyId(null);
    }
  };

  const triggerOriginalCvUpload = (detail: CandidateSubmissionDetails) => {
    uploadOriginalCvTargetRef.current = detail;
    originalCvInputRef.current?.click();
  };

  const handleUploadOriginalCvForDetail = async (detail: CandidateSubmissionDetails, fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!detail?.candidateId || !file) return;
    if (file.size > 10 * 1024 * 1024) {
      setError(`File "${file.name}" exceeds the 10MB limit.`);
      return;
    }

    setUploadingCvDetailId(detail.id);
    setError(null);
    try {
      const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
      const primaryBase = getResolvedBackendUrl();
      const encodedCandId = encodeURIComponent(detail.candidateId);
      const fd = new FormData();
      fd.append('file', file);
      const headers: HeadersInit = authToken ? { Authorization: `Bearer ${authToken}` } : {};

      let res = await fetch(`${primaryBase}/candidates/${encodedCandId}/cv`, {
        method: 'POST',
        headers,
        body: fd,
      }).catch(() => null);
      if (!res || (primaryBase !== '/api' && (res.status === 404 || res.status >= 502))) {
        res = await fetch(`/api/candidates/${encodedCandId}/cv`, {
          method: 'POST',
          headers,
          body: fd,
        });
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to save original CV file.');
      }
      applyUpdatedDetail({
        ...detail,
        originalCvFileName: data?.originalCvFileName || file.name,
        hasOriginalCv: true,
        hasOriginalCvBinary: true,
      });
    } catch (err: any) {
      setError(err?.message || 'Original CV upload failed.');
    } finally {
      setUploadingCvDetailId(null);
      uploadOriginalCvTargetRef.current = null;
      if (originalCvInputRef.current) originalCvInputRef.current.value = '';
    }
  };

  const handleDeleteDetailFile = async (detail: CandidateSubmissionDetails, file: CandidateDetailAttachment) => {
    if (!confirm(`Delete "${file.fileName}" from ${detail.name}'s saved files?`)) return;
    setFileBusyId(file.id);
    setError(null);
    try {
      const res = await requestFileEndpoint(detail.id, `/${encodeURIComponent(file.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to delete file.');
      }
      if (data?.detail) {
        applyUpdatedDetail(data.detail);
      } else {
        await fetchDetails();
      }
    } catch (err: any) {
      setError(err?.message || 'Could not remove file.');
    } finally {
      setFileBusyId(null);
    }
  };

  const fetchDetails = useCallback(async () => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken) {
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    setError(null);
    try {
      const primaryBase = getResolvedBackendUrl();
      const reqInit: RequestInit = {
        headers: { Authorization: `Bearer ${authToken}` },
        cache: 'no-store',
      };
      let res = await fetch(`${primaryBase}/candidates/submission-details`, reqInit).catch(() => null);
      if (!res || (primaryBase !== '/api' && (res.status === 404 || res.status >= 502))) {
        res = await fetch('/api/candidate-details', reqInit);
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to load candidate details');
      }

      let list: CandidateSubmissionDetails[] = Array.isArray(data.details) ? data.details : [];
      if (typeof window !== 'undefined') {
        try {
          if (data.fallback) {
            const rawLocal = localStorage.getItem(LOCAL_DETAILS_KEY);
            const localList: CandidateSubmissionDetails[] = rawLocal ? JSON.parse(rawLocal) : [];
            if (Array.isArray(localList) && localList.length > 0) {
              const seen = new Set(list.map((item) => item.id));
              list = [...list, ...localList.filter((item) => !seen.has(item.id))];
            }
          } else {
            localStorage.setItem(LOCAL_DETAILS_KEY, JSON.stringify(list));
          }
        } catch {}
      }

      setDetails(list);
      setSelectedDetail((prev) => {
        if (!prev) return null;
        return list.find((d: CandidateSubmissionDetails) => d.id === prev.id) || prev;
      });
    } catch (err: any) {
      setError(err?.message || 'Could not load submitted candidate details.');
    } finally {
      setIsLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (isAuthenticated || (typeof window !== 'undefined' && localStorage.getItem('tasknera_token'))) {
      fetchDetails();
    } else {
      setIsLoading(false);
    }

    const onSync = () => fetchDetails();
    window.addEventListener('tasknera_portal_sync', onSync);
    return () => window.removeEventListener('tasknera_portal_sync', onSync);
  }, [fetchDetails, isAuthenticated]);

  const processOptions = useMemo(() => {
    const set = new Set<string>();
    for (const d of details) {
      if (d.process?.trim()) set.add(d.process.trim());
    }
    return Array.from(set).sort();
  }, [details]);

  const filteredDetails = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return details.filter((d) => {
      if (processFilter !== 'ALL' && (d.process || '').trim() !== processFilter) {
        return false;
      }
      if (!q) return true;
      const hay = [
        d.name,
        d.fatherName,
        d.contactNumber,
        d.altMobileNumber,
        d.email,
        d.dob,
        d.qualification,
        d.currentLocation,
        d.currentCtc,
        d.experience,
        d.process,
        d.languagesKnown,
        d.maritalStatus,
        d.clientName,
        d.jobTitle,
        d.submittedByName,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [details, searchQuery, processFilter]);

  const exportCsv = () => {
    const headers = [
      'Name',
      'Father Name',
      'Contact Number',
      'Alt. Mobile Number',
      'Email ID',
      'DOB',
      'Qualification',
      'Current Location',
      'Current CTC',
      'Experience',
      'Process',
      'Language Known',
      'Marital Status',
      'Client',
      'Job Title',
      'Submitted By',
      'Submitted At',
    ];
    const esc = (v?: string | null) => `"${String(v || '').replace(/"/g, '""')}"`;
    const rows = filteredDetails.map((d) =>
      [
        d.name,
        d.fatherName,
        d.contactNumber,
        d.altMobileNumber,
        d.email,
        d.dob,
        d.qualification,
        d.currentLocation,
        d.currentCtc,
        d.experience,
        d.process,
        d.languagesKnown,
        d.maritalStatus,
        d.clientName,
        d.jobTitle,
        d.submittedByName || d.submittedByEmail,
        d.submittedAt ? new Date(d.submittedAt).toLocaleString() : '',
      ]
        .map(esc)
        .join(',')
    );
    const csv = [headers.map(esc).join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `candidate-details-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen bg-[#EEF2F6] flex flex-col font-sans">
      <Header />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Top Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <h1 className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">
              Candidate Details
            </h1>
            <p className="text-sm text-slate-500 mt-1">
              Complete dossier of candidates submitted after CV evaluation, including personal, contact, and compensation records.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => setIsCreateModalOpen(true)}
              className="px-4 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold shadow-xs cursor-pointer"
            >
              + Add Candidate Details
            </button>
            <button
              type="button"
              onClick={fetchDetails}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 shadow-2xs cursor-pointer"
            >
              ↻ Refresh
            </button>
            <button
              type="button"
              disabled={filteredDetails.length === 0}
              onClick={exportCsv}
              className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-bold shadow-xs cursor-pointer"
            >
              ⬇ Export CSV
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
            <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Submitted Profiles</div>
            <div className="text-2xl font-black text-slate-900 mt-1">{details.length}</div>
          </div>
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
            <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Active Processes</div>
            <div className="text-2xl font-black text-brand-orange mt-1">{processOptions.length}</div>
          </div>
        </div>

        {/* Filters */}
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs mb-6 flex flex-col sm:flex-row gap-3">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by name, father name, phone, email, location, process..."
            className="flex-1 px-4 py-2 text-sm rounded-xl border border-slate-200 focus:border-brand-orange focus:ring-2 focus:ring-brand-orange/20 outline-none"
          />
          <select
            value={processFilter}
            onChange={(e) => setProcessFilter(e.target.value)}
            className="px-3.5 py-2 text-sm rounded-xl border border-slate-200 bg-white text-slate-700 font-semibold outline-none focus:border-brand-orange"
          >
            <option value="ALL">All Processes</option>
            {processOptions.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>

        {error && (
          <div className="mb-6 p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-sm font-semibold">
            {error}
          </div>
        )}

        {/* Table */}
        {isLoading ? (
          <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center text-sm text-slate-500 shadow-2xs">
            Loading submitted candidate details...
          </div>
        ) : filteredDetails.length === 0 ? (
          <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center shadow-2xs">
            <h3 className="text-base font-bold text-slate-900">
              {details.length === 0 ? 'No candidate details submitted yet' : 'No matching candidate records'}
            </h3>
            <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
              {details.length === 0
                ? 'When you select Submit on an evaluated candidate in Jobs & Requisitions, the candidate details form will save their complete record here.'
                : 'Try clearing your search or changing the process filter.'}
            </p>
          </div>
        ) : (
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
                    <th className="py-3.5 px-4">Candidate & Father Name</th>
                    <th className="py-3.5 px-4">Contact & Alt Mobile</th>
                    <th className="py-3.5 px-4">Email & Location</th>
                    <th className="py-3.5 px-4">Process / Client</th>
                    <th className="py-3.5 px-4">Exp & Current CTC</th>
                    <th className="py-3.5 px-4">Original CV</th>
                    <th className="py-3.5 px-4">Saved Files</th>
                    <th className="py-3.5 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {filteredDetails.map((d) => (
                    <tr
                      key={d.id}
                      onClick={() => setSelectedDetail(d)}
                      className="hover:bg-slate-50/80 transition-colors cursor-pointer"
                    >
                      <td className="py-3.5 px-4">
                        <div className="font-extrabold text-slate-900 text-sm">{d.name}</div>
                        <div className="text-slate-500 mt-0.5">
                          S/o D/o: <span className="font-medium text-slate-700">{d.fatherName || '—'}</span>
                        </div>
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="font-mono font-bold text-slate-800">{d.contactNumber || '—'}</div>
                        {d.altMobileNumber && (
                          <div className="font-mono text-slate-500 mt-0.5">Alt: {d.altMobileNumber}</div>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="text-slate-800 font-medium truncate max-w-[200px]">{d.email || '—'}</div>
                        <div className="text-slate-500 mt-0.5">{d.currentLocation || '—'}</div>
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="font-bold text-slate-900">{d.process || d.jobTitle || '—'}</div>
                        {d.clientName && <div className="text-slate-500 mt-0.5">{d.clientName}</div>}
                      </td>
                      <td className="py-3.5 px-4">
                        <div className="font-semibold text-slate-800">{d.experience || '—'}</div>
                        <div className="text-slate-500 mt-0.5">CTC: {d.currentCtc || '—'}</div>
                      </td>
                      <td className="py-3.5 px-4" onClick={(e) => e.stopPropagation()}>
                        <div className="flex flex-col items-start gap-1 max-w-[180px]">
                          <span
                            className="text-[11px] font-semibold text-slate-700 truncate max-w-[175px]"
                            title={d.originalCvFileName || `${d.name}_CV.pdf`}
                          >
                            {d.originalCvFileName || `${d.name}_CV.pdf`}
                          </span>
                          <button
                            type="button"
                            disabled={cvBusyId === d.id}
                            onClick={() => handleOpenOrDownloadOriginalCv(d, true)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#EFF4FF] hover:bg-blue-100 text-[#2851D6] border border-blue-200 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                          >
                            {cvBusyId === d.id ? 'Downloading...' : '⬇ Download CV'}
                          </button>
                        </div>
                      </td>
                      <td className="py-3.5 px-4" onClick={(e) => e.stopPropagation()}>
                        <div className="flex flex-col items-start gap-1.5 max-w-[200px]">
                          {Array.isArray(d.files) && d.files.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {d.files.map((f) => (
                                <button
                                  key={f.id}
                                  type="button"
                                  disabled={fileBusyId === f.id}
                                  onClick={() => handleOpenOrDownloadFile(d, f, false)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-[11px] font-semibold cursor-pointer max-w-[175px]"
                                  title={`View ${f.fileName} (${formatFileSize(f.fileSize)})`}
                                >
                                  <span className="truncate">{f.fileName}</span>
                                </button>
                              ))}
                            </div>
                          ) : (
                            <span className="text-[11px] text-slate-400">No files saved</span>
                          )}
                          <button
                            type="button"
                            disabled={uploadingDetailId === d.id}
                            onClick={() => triggerUploadForCandidate(d)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-100 hover:bg-orange-50 text-slate-700 hover:text-brand-orange border border-slate-200 hover:border-brand-orange/40 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                          >
                            <span>{uploadingDetailId === d.id ? 'Uploading...' : '+ Upload File'}</span>
                          </button>
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedDetail(d)}
                            className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs cursor-pointer"
                          >
                            View Details
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingDetail(d)}
                            className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:border-brand-orange hover:text-brand-orange text-slate-700 font-bold text-xs cursor-pointer"
                          >
                            Edit
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      <input
        ref={rowFileInputRef}
        type="file"
        multiple
        accept=".pdf,.doc,.docx,.txt,.png,.jpg,.jpeg,.webp"
        className="hidden"
        onChange={(e) => {
          if (uploadTargetDetailRef.current) {
            handleUploadFilesForDetail(uploadTargetDetailRef.current, e.target.files);
          }
        }}
      />
      <input
        ref={originalCvInputRef}
        type="file"
        accept=".pdf,.doc,.docx,.txt,.rtf,.odt,.png,.jpg,.jpeg,.webp"
        className="hidden"
        onChange={(e) => {
          if (uploadOriginalCvTargetRef.current) {
            handleUploadOriginalCvForDetail(uploadOriginalCvTargetRef.current, e.target.files);
          }
        }}
      />

      {/* Detailed Candidate View Drawer */}
      {selectedDetail && (
        <div
          className="fixed inset-0 z-[220] bg-slate-900/60 backdrop-blur-xs flex justify-end"
          onClick={() => setSelectedDetail(null)}
        >
          <div
            className="w-full max-w-2xl bg-white h-full shadow-2xl border-l border-slate-200 flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-5 bg-slate-900 text-white flex items-center justify-between shrink-0">
              <div>
                <h2 className="text-lg font-extrabold tracking-tight">{selectedDetail.name}</h2>
                <p className="text-xs text-slate-300 mt-0.5">
                  {selectedDetail.process || selectedDetail.jobTitle || 'Submitted Candidate'}
                  {selectedDetail.clientName ? ` • ${selectedDetail.clientName}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEditingDetail(selectedDetail)}
                  className="px-3 py-1.5 rounded-lg bg-brand-orange hover:bg-orange-600 text-white text-xs font-bold cursor-pointer"
                >
                  Edit Details
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedDetail(null)}
                  className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-6 space-y-6">
              {/* Personal Info */}
              <section>
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-500 mb-3">
                  Personal Information
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 p-4 rounded-2xl border border-slate-200 text-xs">
                  <div>
                    <div className="text-slate-400 font-semibold">Name</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.name || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">Father Name</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.fatherName || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">DOB</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.dob || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">Marital Status</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.maritalStatus || '—'}</div>
                  </div>
                  <div className="sm:col-span-2">
                    <div className="text-slate-400 font-semibold">Language Known</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.languagesKnown || '—'}</div>
                  </div>
                </div>
              </section>

              {/* Contact Info */}
              <section>
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-500 mb-3">
                  Contact & Location
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 p-4 rounded-2xl border border-slate-200 text-xs">
                  <div>
                    <div className="text-slate-400 font-semibold">Contact Number</div>
                    <div className="text-slate-900 font-mono font-bold mt-0.5">{selectedDetail.contactNumber || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">Alt. Mobile Number</div>
                    <div className="text-slate-900 font-mono font-bold mt-0.5">{selectedDetail.altMobileNumber || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">Email ID</div>
                    <div className="text-slate-900 font-bold mt-0.5 break-all">{selectedDetail.email || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">Current Location</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.currentLocation || '—'}</div>
                  </div>
                </div>
              </section>

              {/* Professional Info */}
              <section>
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-500 mb-3">
                  Professional & Compensation
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 p-4 rounded-2xl border border-slate-200 text-xs">
                  <div>
                    <div className="text-slate-400 font-semibold">Qualification</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.qualification || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">Experience</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.experience || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">Current CTC</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.currentCtc || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">Process</div>
                    <div className="text-slate-900 font-bold mt-0.5">{selectedDetail.process || '—'}</div>
                  </div>
                </div>
              </section>

              {/* Original CV (Uploaded During Evaluation) */}
              <section>
                <div className="flex items-center justify-between gap-3 mb-3">
                  <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-500">
                    Original Uploaded CV (From Evaluation)
                  </h3>
                  {selectedDetail.hasOriginalCvBinary ? (
                    <span className="inline-flex items-center rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700">
                      Original File Stored
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-full bg-amber-50 border border-amber-200 px-2.5 py-0.5 text-[11px] font-bold text-amber-800">
                      Plain-Text Fallback Only
                    </span>
                  )}
                </div>
                <div className="bg-blue-50/40 p-4 rounded-2xl border border-blue-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                  <div className="min-w-0">
                    <div className="font-bold text-slate-900 truncate">
                      {selectedDetail.originalCvFileName || `${selectedDetail.name || 'Candidate'}_CV.pdf`}
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {selectedDetail.hasOriginalCvBinary
                        ? 'Exact original file bytes stored in database and downloaded in original format.'
                        : 'This older candidate only has extracted CV text stored. Upload the original PDF/DOCX once to store the formatted file.'}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={uploadingCvDetailId === selectedDetail.id}
                      onClick={() => triggerOriginalCvUpload(selectedDetail)}
                      className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                    >
                      {uploadingCvDetailId === selectedDetail.id
                        ? 'Saving...'
                        : selectedDetail.hasOriginalCvBinary
                        ? 'Replace Original CV'
                        : '⬆ Upload Original CV'}
                    </button>
                    <button
                      type="button"
                      disabled={cvBusyId === selectedDetail.id}
                      onClick={() => handleOpenOrDownloadOriginalCv(selectedDetail, false)}
                      className="px-3 py-1.5 rounded-lg bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 font-bold text-xs cursor-pointer disabled:opacity-50"
                    >
                      View CV
                    </button>
                    <button
                      type="button"
                      disabled={cvBusyId === selectedDetail.id}
                      onClick={() => handleOpenOrDownloadOriginalCv(selectedDetail, true)}
                      className="px-3.5 py-1.5 rounded-lg bg-[#3563E9] hover:bg-[#2851D6] text-white font-bold text-xs shadow-xs cursor-pointer disabled:opacity-50"
                    >
                      {cvBusyId === selectedDetail.id ? 'Downloading...' : '⬇ Download CV'}
                    </button>
                  </div>
                </div>
              </section>

              {/* Saved Candidate Files & Documents */}
              <section>
                <div className="flex items-center justify-between gap-3 mb-3">
                  <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-500">
                    Uploaded Files &amp; Documents ({selectedDetail.files?.length || 0})
                  </h3>
                  <button
                    type="button"
                    disabled={uploadingDetailId === selectedDetail.id}
                    onClick={() => triggerUploadForCandidate(selectedDetail)}
                    className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {uploadingDetailId === selectedDetail.id ? 'Uploading...' : '+ Upload File'}
                  </button>
                </div>
                <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200 space-y-2.5 text-xs">
                  {!selectedDetail.files || selectedDetail.files.length === 0 ? (
                    <div className="text-slate-500 text-center py-3">
                      No files uploaded for {selectedDetail.name} yet. Upload PDF, image, or document files to share with everyone.
                    </div>
                  ) : (
                    selectedDetail.files.map((f) => (
                      <div
                        key={f.id}
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-white p-3 rounded-xl border border-slate-200"
                      >
                        <div className="min-w-0">
                          <div className="font-bold text-slate-900 truncate">{f.fileName}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {formatFileSize(f.fileSize)}
                            {f.uploadedByName ? ` • Uploaded by ${f.uploadedByName}` : ''}
                            {f.uploadedAt ? ` • ${new Date(f.uploadedAt).toLocaleString()}` : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={fileBusyId === f.id}
                            onClick={() => handleOpenOrDownloadFile(selectedDetail, f, false)}
                            className="px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold text-[11px] cursor-pointer"
                          >
                            View
                          </button>
                          <button
                            type="button"
                            disabled={fileBusyId === f.id}
                            onClick={() => handleOpenOrDownloadFile(selectedDetail, f, true)}
                            className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-[11px] cursor-pointer"
                          >
                            Download
                          </button>
                          <button
                            type="button"
                            disabled={fileBusyId === f.id}
                            onClick={() => handleDeleteDetailFile(selectedDetail, f)}
                            className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold text-[11px] cursor-pointer"
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </section>

              {/* Audit Meta */}
              <section className="text-xs text-slate-500 border-t border-slate-200 pt-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  Submitted by:{' '}
                  <strong className="text-slate-800">
                    {selectedDetail.submittedByName || selectedDetail.submittedByEmail || 'Recruiter'}
                  </strong>
                </div>
                <div>
                  Updated:{' '}
                  <strong className="text-slate-800">
                    {selectedDetail.updatedAt ? new Date(selectedDetail.updatedAt).toLocaleString() : '—'}
                  </strong>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}

      {/* Add / Edit Modal */}
      <CandidateSubmitDetailsModal
        isOpen={Boolean(editingDetail) || isCreateModalOpen}
        allowCreate={isCreateModalOpen}
        onClose={() => {
          setEditingDetail(null);
          setIsCreateModalOpen(false);
        }}
        candidate={
          editingDetail
            ? {
                id: editingDetail.candidateId,
                name: editingDetail.name,
                email: editingDetail.email,
                phone: editingDetail.contactNumber,
                location: editingDetail.currentLocation,
                experience: editingDetail.experience,
                languages: editingDetail.languagesKnown,
                qualification: editingDetail.qualification,
                fileName: editingDetail.originalCvFileName,
                atsScore: editingDetail.atsScore ?? null,
              }
            : null
        }
        job={
          editingDetail
            ? {
                id: editingDetail.jobId,
                title: editingDetail.jobTitle || editingDetail.process,
                client: editingDetail.clientName,
              }
            : null
        }
        token={token}
        onSubmitted={async (updated) => {
          setEditingDetail(null);
          setIsCreateModalOpen(false);
          await fetchDetails();
          if (selectedDetail && selectedDetail.id === updated.id) {
            setSelectedDetail(updated);
          }
        }}
      />

      <Footer />
    </div>
  );
}
