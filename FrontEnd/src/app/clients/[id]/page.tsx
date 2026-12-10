'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';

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
  submissionStats?: {
    total?: number;
    pendingReview?: number;
    sentForInterview?: number;
    selected?: number;
    submittedCount?: number;
  };
}

interface ClientPortalItem {
  id: string;
  clientName: string;
  targetRole?: string;
  contactName?: string;
  clientEmail?: string;
  clientPhone?: string;
  jds: ClientJd[];
  summaryStats?: {
    total?: number;
    pendingReview?: number;
    sentForInterview?: number;
    selected?: number;
    submittedCount?: number;
  };
}

interface PipelineCandidateRow {
  id: string;
  requisitionId?: string;
  requisitionTitle?: string;
  clientName?: string;
  stage?: string;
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

export default function ClientJobsGridPage() {
  const params = useParams();
  const router = useRouter();
  const { user, token, isLoading: authLoading } = useAuth();
  const isSuperAdmin =
    user?.role === 'SUPER_ADMIN' ||
    user?.email?.toLowerCase().trim() === 'operations@tasknera.com' ||
    user?.email?.toLowerCase().trim() === 'admin@gmail.com';
  let canUploadJd = isSuperAdmin || user?.allowJdUpload !== false;
  if (!isSuperAdmin && typeof window !== 'undefined') {
    try {
      const overrides = JSON.parse(localStorage.getItem('tasknera_org_jd_permissions') || '{}');
      const orgId = user?.organizationId;
      const uEmail = user?.email?.toLowerCase().trim();
      if (orgId && overrides[orgId] !== undefined) {
        canUploadJd = overrides[orgId] === true;
      } else if (uEmail && overrides[uEmail] !== undefined) {
        canUploadJd = overrides[uEmail] === true;
      }
    } catch { }
  }

  const clientId = decodeURIComponent(String(params?.id || '').trim());

  const [client, setClient] = useState<ClientPortalItem | null>(null);
  const [jobsList, setJobsList] = useState<ClientJd[]>([]);
  const [pipelineRows, setPipelineRows] = useState<PipelineCandidateRow[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadClientJobs = useCallback(async () => {
    const activeToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!activeToken || !clientId) {
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    setError(null);
    try {
      const [portalsRes, jobsRes, pipeRes] = await Promise.all([
        fetchApi<{ clientPortals?: ClientPortalItem[] }>('/api/client-portals', { cache: 'no-store' }, activeToken).catch(() => null),
        fetchApi<{ jobs?: any[] }>('/api/jobs', { cache: 'no-store' }, activeToken).catch(() => null),
        fetchApi<{ candidates?: PipelineCandidateRow[] }>('/api/pipeline/candidates', { cache: 'no-store' }, activeToken).catch(() => null),
      ]);

      const portals = Array.isArray(portalsRes?.clientPortals) ? portalsRes.clientPortals : [];
      const foundClient = portals.find((p) => p.id === clientId) || null;

      if (!foundClient) {
        setClient(null);
        setJobsList([]);
        setError('Client account not found.');
        return;
      }

      setClient(foundClient);
      setPipelineRows(Array.isArray(pipeRes?.candidates) ? pipeRes.candidates : []);

      // Merge portal JDs with any Jobs associated with this client name
      const clientKey = (foundClient.clientName || '').toLowerCase().trim();
      const mergedMap = new Map<string, ClientJd>();

      for (const jd of foundClient.jds || []) {
        const key = String(jd.jobId || jd.id || jd.title).toLowerCase();
        mergedMap.set(key, {
          ...jd,
          jobId: jd.jobId || jd.id,
        });
      }

      const systemJobs = Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : [];
      for (const job of systemJobs) {
        const jobClient = String(job.client || '').toLowerCase().trim();
        if (!clientKey || jobClient !== clientKey) continue;
        const jobKey = String(job.id || '').toLowerCase();
        const titleDup = Array.from(mergedMap.entries()).find(
          ([, existing]) =>
            existing.id === job.id ||
            existing.jobId === job.id ||
            existing.title.toLowerCase().trim() === String(job.position || job.title || '').toLowerCase().trim()
        );
        if (titleDup) {
          const [dupKey, dupVal] = titleDup;
          mergedMap.set(dupKey, {
            ...dupVal,
            jobId: job.id,
            title: job.position || dupVal.title,
            location: job.location ?? dupVal.location,
            workMode: job.work_mode || job.workMode || dupVal.workMode,
            salary: job.salary ?? dupVal.salary,
            status: job.status || dupVal.status,
          });
        } else if (job.id) {
          mergedMap.set(jobKey, {
            id: job.id,
            jobId: job.id,
            title: job.position || job.title || 'Untitled Position',
            location: job.location,
            workMode: job.work_mode || job.workMode,
            salary: job.salary,
            status: job.status || 'Active',
            createdAt: job.created_at || job.createdAt,
            submissionStats: {
              total: Number(job.candidatesCount || job._count?.applications || 0),
            },
          });
        }
      }

      setJobsList(Array.from(mergedMap.values()));
    } catch (err: any) {
      setError(err?.message || 'Failed to load client jobs.');
    } finally {
      setIsLoading(false);
    }
  }, [clientId, token]);

  useEffect(() => {
    if (!authLoading) {
      loadClientJobs();
    }
    const onSync = () => loadClientJobs();
    window.addEventListener('tasknera_portal_sync', onSync);
    window.addEventListener('tasknera_pipeline_sync', onSync);
    return () => {
      window.removeEventListener('tasknera_portal_sync', onSync);
      window.removeEventListener('tasknera_pipeline_sync', onSync);
    };
  }, [authLoading, loadClientJobs]);

  const stageCountsByJob = useMemo(() => {
    const map = new Map<string, { screened: number; shortlisted: number; rounds: number; selectedJoined: number; total: number }>();

    const ensureBucket = (key: string) => {
      if (!map.has(key)) {
        map.set(key, { screened: 0, shortlisted: 0, rounds: 0, selectedJoined: 0, total: 0 });
      }
      return map.get(key)!;
    };

    for (const jd of jobsList) {
      const idSet = new Set(
        [jd.id, jd.jobId].filter(Boolean).map((v) => String(v).toLowerCase())
      );
      const titleKey = (jd.title || '').toLowerCase().trim();
      const bucket = ensureBucket(jd.id);

      for (const c of pipelineRows) {
        const cReq = String(c.requisitionId || '').toLowerCase();
        const cTitle = String(c.requisitionTitle || '').toLowerCase().trim();
        const matchesJob = (cReq && idSet.has(cReq)) || (titleKey && cTitle === titleKey);
        if (!matchesJob) continue;

        bucket.total += 1;
        const st = String(c.stage || 'Screened').toLowerCase();
        if (st.includes('screen')) bucket.screened += 1;
        else if (st.includes('shortlist')) bucket.shortlisted += 1;
        else if (st.includes('round')) bucket.rounds += 1;
        else if (st.includes('select') || st.includes('join') || st.includes('offer')) bucket.selectedJoined += 1;
      }
    }

    return map;
  }, [jobsList, pipelineRows]);

  const filteredJobs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return jobsList;
    return jobsList.filter((jd) => {
      const hay = [jd.title, jd.location, jd.workMode, jd.mode, jd.salary].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }, [jobsList, searchQuery]);

  return (
    <div className="min-h-screen bg-[#F5F7FA] flex flex-col font-sans">
      <Header />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 pt-24 pb-12">
        {/* Breadcrumb & Actions */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/clients"
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 shadow-2xs"
            >
              ← Back to Clients
            </Link>
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-500">
              <Link href="/clients" className="hover:text-[#3563E9] transition-colors">
                Clients
              </Link>
              <span>/</span>
              <span className="text-slate-900 font-bold">{client?.clientName || 'Client Jobs'}</span>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {canUploadJd && client && (
              <Link
                href={`/jobs/create?client=${encodeURIComponent(client.clientName)}`}
                className="px-3.5 py-2 rounded-xl bg-[#101828] hover:bg-slate-800 text-white text-xs font-bold shadow-2xs transition-colors"
              >
                + Upload JD
              </Link>
            )}
            <button
              type="button"
              onClick={loadClientJobs}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 shadow-2xs cursor-pointer"
            >
              ↻ Refresh
            </button>
          </div>
        </div>

        {/* Client Header Banner */}
        {client && (
          <div className="bg-white border border-[#EAECF0] rounded-3xl p-6 shadow-2xs mb-6 flex flex-col md:flex-row md:items-center justify-between gap-5">
            <div className="flex items-center gap-4 min-w-0">
              <div
                className={`w-14 h-14 rounded-2xl flex items-center justify-center font-black text-white text-xl shrink-0 ${getClientAvatarGradient(
                  client.clientName
                )}`}
              >
                {(client.clientName || 'C').charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0">
                <span className="inline-flex items-center rounded-full bg-[#EFF4FF] px-2.5 py-0.5 text-[11px] font-bold text-[#3563E9]">
                  Client Job Openings
                </span>
                <h1 className="text-2xl font-black text-[#101828] tracking-tight mt-1 truncate">
                  {client.clientName}
                </h1>
                <p className="text-xs text-slate-500 mt-0.5">
                  {client.targetRole ? `Role Focus: ${client.targetRole}` : 'Select a job card below to open its full recruitment pipeline'}
                  {client.contactName ? ` • Contact: ${client.contactName}` : ''}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              <div className="bg-slate-50 border border-slate-200/80 rounded-2xl px-4 py-2.5 text-center min-w-[92px]">
                <div className="text-lg font-black text-slate-900">{jobsList.length}</div>
                <div className="text-[11px] font-bold text-slate-500">Total Jobs</div>
              </div>
              <div className="bg-indigo-50/70 border border-indigo-100 rounded-2xl px-4 py-2.5 text-center min-w-[92px]">
                <div className="text-lg font-black text-indigo-700">
                  {client.summaryStats?.total ?? pipelineRows.filter((p) => (p.clientName || '').toLowerCase() === client.clientName.toLowerCase()).length}
                </div>
                <div className="text-[11px] font-bold text-indigo-700">Applicants</div>
              </div>
            </div>
          </div>
        )}

        {/* Filter Bar */}
        <div className="mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h2 className="text-sm font-extrabold uppercase tracking-wider text-slate-600">
            Jobs Associated With {client?.clientName || 'Client'} ({filteredJobs.length})
          </h2>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter jobs by title, location, salary..."
            className="w-full sm:w-80 px-4 py-2 text-sm rounded-xl border border-slate-200 bg-white focus:border-[#3563E9] focus:ring-2 focus:ring-[#3563E9]/15 outline-none"
          />
        </div>

        {error && (
          <div className="mb-6 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-semibold text-rose-700">
            {error}
          </div>
        )}

        {isLoading ? (
          <div className="bg-white rounded-3xl border border-[#EAECF0] p-12 text-center text-sm text-slate-500">
            Loading job openings for {client?.clientName || 'client'}...
          </div>
        ) : filteredJobs.length === 0 ? (
          <div className="bg-white rounded-3xl border border-[#EAECF0] p-12 text-center">
            <h3 className="text-base font-bold text-slate-900">No job openings found for this client</h3>
            <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
              Upload a JD for {client?.clientName || 'this client'} from the Clients page or Jobs &amp; Requisitions to view it here.
            </p>
            <div className="mt-4 flex items-center justify-center gap-2.5">
              {canUploadJd && client && (
                <Link
                  href={`/jobs/create?client=${encodeURIComponent(client.clientName)}`}
                  className="inline-flex items-center px-4 py-2 rounded-xl bg-[#3563E9] text-white text-xs font-bold hover:bg-[#2851D6]"
                >
                  + Upload JD
                </Link>
              )}
              <Link
                href="/clients"
                className="inline-flex items-center px-4 py-2 rounded-xl bg-[#101828] text-white text-xs font-bold hover:bg-slate-800"
              >
                Go to Clients
              </Link>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {filteredJobs.map((jd) => {
              const targetJdId = jd.jobId || jd.id;
              const counts = stageCountsByJob.get(jd.id) || {
                screened: 0,
                shortlisted: 0,
                rounds: 0,
                selectedJoined: 0,
                total: 0,
              };
              const applicantsTotal = Math.max(counts.total, Number(jd.submissionStats?.total || 0));

              return (
                <div
                  key={jd.id}
                  onClick={() =>
                    router.push(
                      `/clients/${encodeURIComponent(clientId)}/jobs/${encodeURIComponent(targetJdId)}`
                    )
                  }
                  className="group rounded-2xl bg-white border border-[#EAECF0] hover:border-[#3563E9] hover:shadow-md p-5 transition-all cursor-pointer flex flex-col justify-between"
                >
                  <div>
                    <div className="flex items-start justify-between gap-3 mb-3.5">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-11 h-11 rounded-2xl bg-[#EFF4FF] border border-[#D1E0FF] text-[#3563E9] flex items-center justify-center font-black text-base shrink-0">
                          {(jd.title || 'J').charAt(0).toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <h3 className="text-base font-extrabold text-[#101828] group-hover:text-[#3563E9] transition-colors truncate">
                            {jd.title}
                          </h3>
                          <p className="text-xs text-slate-500 truncate mt-0.5">
                            {[jd.location || 'Remote / Hybrid', jd.workMode || jd.mode]
                              .filter(Boolean)
                              .join(' • ')}
                          </p>
                        </div>
                      </div>
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0">
                        {jd.status || 'Active'}
                      </span>
                    </div>

                    {jd.salary && (
                      <div className="mb-3 inline-flex items-center rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-1 text-[11px] font-semibold text-slate-600">
                        {jd.salary}
                      </div>
                    )}

                    {/* Stage Counters Mini Grid */}
                    <div className="grid grid-cols-4 gap-1.5 mb-4 text-center">
                      <div className="bg-rose-50/80 rounded-xl p-2 border border-rose-100">
                        <div className="text-sm font-black text-rose-700">{counts.screened}</div>
                        <div className="text-[10px] font-bold text-rose-700">Screened</div>
                      </div>
                      <div className="bg-sky-50/80 rounded-xl p-2 border border-sky-100">
                        <div className="text-sm font-black text-sky-700">{counts.shortlisted}</div>
                        <div className="text-[10px] font-bold text-sky-700">Shortlisted</div>
                      </div>
                      <div className="bg-purple-50/80 rounded-xl p-2 border border-purple-100">
                        <div className="text-sm font-black text-purple-700">{counts.rounds}</div>
                        <div className="text-[10px] font-bold text-purple-700">Rounds</div>
                      </div>
                      <div className="bg-emerald-50/80 rounded-xl p-2 border border-emerald-100">
                        <div className="text-sm font-black text-emerald-700">{counts.selectedJoined}</div>
                        <div className="text-[10px] font-bold text-emerald-700">Selected+</div>
                      </div>
                    </div>
                  </div>

                  <div
                    className="pt-3 border-t border-slate-100 flex items-center justify-between gap-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        router.push(
                          `/clients/${encodeURIComponent(clientId)}/jobs/${encodeURIComponent(targetJdId)}`
                        )
                      }
                      className="text-xs font-bold text-[#3563E9] hover:underline cursor-pointer"
                    >
                      Open Pipeline ({applicantsTotal}) →
                    </button>

                    <Link
                      href={`/jobs/${encodeURIComponent(targetJdId)}/candidates`}
                      className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold"
                    >
                      Evaluated CVs
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      <Footer />
    </div>
  );
}
