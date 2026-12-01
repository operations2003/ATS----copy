'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { getResolvedBackendUrl } from '@/lib/backendUrl';
import CandidateSubmitDetailsModal, {
  CandidateSubmissionDetails,
} from '@/components/evaluation/CandidateSubmitDetailsModal';

const LOCAL_DETAILS_KEY = 'tasknera_candidate_details_v1';

export default function CandidateDetailsPage() {
  const { token, isAuthenticated } = useAuth();
  const [details, setDetails] = useState<CandidateSubmissionDetails[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [processFilter, setProcessFilter] = useState('ALL');
  const [selectedDetail, setSelectedDetail] = useState<CandidateSubmissionDetails | null>(null);
  const [editingDetail, setEditingDetail] = useState<CandidateSubmissionDetails | null>(null);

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
        d.aadhaarNumber,
        d.panNumber,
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
      'Aadhaar Number',
      'PAN Number',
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
        d.aadhaarNumber,
        d.panNumber,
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

  const fullKycCount = useMemo(
    () => details.filter((d) => Boolean(d.aadhaarNumber?.trim() && d.panNumber?.trim())).length,
    [details]
  );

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
              Complete dossier of candidates submitted after CV evaluation, including personal, contact, compensation, and KYC records.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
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
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
            <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Submitted Profiles</div>
            <div className="text-2xl font-black text-slate-900 mt-1">{details.length}</div>
          </div>
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
            <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Active Processes</div>
            <div className="text-2xl font-black text-brand-orange mt-1">{processOptions.length}</div>
          </div>
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs">
            <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Complete KYC (Aadhaar & PAN)</div>
            <div className="text-2xl font-black text-emerald-700 mt-1">{fullKycCount}</div>
          </div>
        </div>

        {/* Filters */}
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs mb-6 flex flex-col sm:flex-row gap-3">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by name, father name, phone, email, location, process, PAN, Aadhaar..."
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
                    <th className="py-3.5 px-4">KYC (Aadhaar / PAN)</th>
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
                      <td className="py-3.5 px-4 font-mono">
                        <div className="text-slate-800">{d.aadhaarNumber || '—'}</div>
                        <div className="text-slate-500 mt-0.5">{d.panNumber || '—'}</div>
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

              {/* KYC Info */}
              <section>
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-500 mb-3">
                  Identity & KYC Details
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 p-4 rounded-2xl border border-slate-200 text-xs">
                  <div>
                    <div className="text-slate-400 font-semibold">Aadhaar Number</div>
                    <div className="text-slate-900 font-mono font-bold mt-0.5">{selectedDetail.aadhaarNumber || '—'}</div>
                  </div>
                  <div>
                    <div className="text-slate-400 font-semibold">PAN Number</div>
                    <div className="text-slate-900 font-mono font-bold mt-0.5">{selectedDetail.panNumber || '—'}</div>
                  </div>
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

      {/* Edit Modal */}
      <CandidateSubmitDetailsModal
        isOpen={Boolean(editingDetail)}
        onClose={() => setEditingDetail(null)}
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
                atsScore: editingDetail.atsScore ?? null,
              }
            : null
        }
        job={{
          id: editingDetail?.jobId,
          title: editingDetail?.jobTitle || editingDetail?.process,
          client: editingDetail?.clientName,
        }}
        token={token}
        onSubmitted={async (updated) => {
          setEditingDetail(null);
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
