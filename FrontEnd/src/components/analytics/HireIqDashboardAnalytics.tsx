'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';
import { getResolvedBackendUrl } from '@/lib/backendUrl';

interface HireIqAnalyticsPayload {
  generatedAt: string;
  dateRange: { preset: string; label: string; from: string | null; to: string | null };
  isManagerOrAdmin: boolean;
  formulas: Record<string, string>;
  todaysWork: {
    cvsAwaitingReview: number;
    pendingTasks: number;
    clientResponsesDue: number;
    clientResponsesOverdue: number;
    overdueActions: number;
    overdueBreakdown: {
      overdueTasks: number;
      overdueClientFeedback: number;
      overduePipelineStages: number;
      overdueJoiningConfirmations: number;
    };
  };
  recruitmentFunnel: {
    totalApplications: number;
    rejectedCount: number;
    droppedCount: number;
    stages: Array<{
      stageKey: string;
      stage: string;
      count: number;
      cumulativeReached: number;
      stepConversionPct: number;
      overallConversionPct: number;
      avgPendingDays: number;
      maxPendingDays: number;
      slaDays: number;
    }>;
  };
  recruiterPerformance: Array<{
    recruiterId: string;
    name: string;
    email: string;
    team: string;
    role: string;
    evaluated: number;
    shortlisted: number;
    submitted: number;
    selected: number;
    joined: number;
    submitToSelectPct: number;
    selectToJoinPct: number;
  }>;
  jobPerformance: Array<{
    jobId: string;
    jobCode: string | null;
    title: string;
    client: string;
    status: string;
    vacancies: number;
    activePipeline: number;
    submissions: number;
    selections: number;
    joined: number;
    remainingVacancies: number;
    closurePct: number;
    jobClosureStatus: string;
  }>;
  clientPerformance: Array<{
    clientId: string | null;
    name: string;
    activeJobs: number;
    totalJobs: number;
    submissions: number;
    selections: number;
    joined: number;
    pendingResponses: number;
    delayedResponses: number;
    avgResponseDelayHours: number | null;
    submissionToSelectionPct: number;
    selectionToJoinPct: number;
    overallConversionPct: number;
  }>;
  placementOutcomes: {
    offers: number;
    extendedOffers: number;
    acceptedOffers: number;
    acceptedAwaitingJoin: number;
    declinedOffers: number;
    offerAcceptanceRatePct: number;
    joinedCandidates: number;
    dropouts: number;
    noShows: number;
    postOfferDropouts: number;
    replacementCases: number;
    activeReplacements: number;
    replacementRequested: number;
    replacedCount: number;
    invoicesRaised: number;
    invoicesPaid: number;
  };
  filterOptions: {
    recruiters: Array<{ id: string; name: string; email: string; team: string; role: string }>;
    teams: string[];
    clients: Array<{ id: string; name: string; clientCode?: string | null }>;
    jobs: Array<{ id: string; jobCode?: string | null; title: string; client: string; clientId?: string | null; status: string }>;
  };
}

export default function HireIqDashboardAnalytics({
  heading = 'HireIQ Operational Dashboard & MIS',
  subtitle = 'Live database-backed KPIs across Today’s Work, Recruitment Funnel, Recruiter, Job, Client, and Placement Outcomes.',
  showReportsLink = true,
}: {
  heading?: string;
  subtitle?: string;
  showReportsLink?: boolean;
}) {
  const { token, isAuthenticated, isLoading: authLoading } = useAuth();

  const [data, setData] = useState<HireIqAnalyticsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState<'daily' | 'weekly' | 'monthly' | null>(null);
  const [showFormulas, setShowFormulas] = useState(false);

  // Filters: date, recruiter, team, client, job, status
  const [datePreset, setDatePreset] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [recruiterId, setRecruiterId] = useState('ALL');
  const [team, setTeam] = useState('ALL');
  const [clientId, setClientId] = useState('ALL');
  const [jobId, setJobId] = useState('ALL');
  const [status, setStatus] = useState('ALL');
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const getToken = useCallback(
    () => token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null),
    [token]
  );

  const buildFilterQuery = useCallback(() => {
    const qs = new URLSearchParams();
    if (datePreset && datePreset !== 'custom') qs.set('datePreset', datePreset);
    if (dateFrom) qs.set('dateFrom', dateFrom);
    if (dateTo) qs.set('dateTo', dateTo);
    if (recruiterId !== 'ALL') qs.set('recruiterId', recruiterId);
    if (team !== 'ALL') qs.set('team', team);
    if (clientId !== 'ALL') qs.set('clientId', clientId);
    if (jobId !== 'ALL') qs.set('jobId', jobId);
    if (status !== 'ALL') qs.set('status', status);
    return qs;
  }, [datePreset, dateFrom, dateTo, recruiterId, team, clientId, jobId, status]);

  const loadAnalytics = useCallback(async () => {
    const tk = getToken();
    if (!tk) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const qs = buildFilterQuery();
      const res = await fetchApi<any>(`/api/dashboard/analytics?${qs.toString()}`, { cache: 'no-store' }, tk);
      if (res?.todaysWork) {
        setData(res);
      }
    } catch (err: any) {
      showToast(err?.message || 'Could not load database analytics');
    } finally {
      setLoading(false);
    }
  }, [getToken, buildFilterQuery]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      loadAnalytics();
    } else if (!authLoading && !isAuthenticated) {
      setLoading(false);
    }
  }, [authLoading, isAuthenticated, loadAnalytics]);

  const handleExportMis = async (period: 'daily' | 'weekly' | 'monthly') => {
    const tk = getToken();
    if (!tk) return;
    setExporting(period);
    try {
      const qs = buildFilterQuery();
      qs.set('period', period);
      const primaryBase = getResolvedBackendUrl();
      let res = await fetch(`${primaryBase}/reports/mis/export?${qs.toString()}`, {
        headers: { Authorization: `Bearer ${tk}` },
        cache: 'no-store',
      }).catch(() => null);

      if (!res || (primaryBase !== '/api' && !res.ok)) {
        res = await fetch(`/api/reports/mis/export?${qs.toString()}`, {
          headers: { Authorization: `Bearer ${tk}` },
          cache: 'no-store',
        }).catch(() => null);
      }
      if (!res || !res.ok) {
        throw new Error('Failed to export MIS CSV report');
      }

      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') || '';
      const m = disp.match(/filename="([^"]+)"/i);
      const fileName = m?.[1] || res.headers.get('x-mis-file-name') || `HireIQ_MIS_${period.toUpperCase()}.csv`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      showToast(`Exported ${period.toUpperCase()} MIS: ${fileName}`);
    } catch (err: any) {
      showToast(err?.message || 'MIS export failed');
    } finally {
      setExporting(null);
    }
  };

  const resetFilters = () => {
    setDatePreset('all');
    setDateFrom('');
    setDateTo('');
    setRecruiterId('ALL');
    setTeam('ALL');
    setClientId('ALL');
    setJobId('ALL');
    setStatus('ALL');
  };

  const tw = data?.todaysWork;
  const funnelStages = data?.recruitmentFunnel?.stages || [];
  const maxReached = Math.max(1, ...funnelStages.map((s) => s.cumulativeReached));
  const po = data?.placementOutcomes;

  return (
    <div className="space-y-6">
      {toast && (
        <div className="fixed bottom-6 right-6 z-[400] px-4 py-3 rounded-2xl bg-slate-900 text-white text-xs font-bold shadow-xl border border-slate-700">
          {toast}
        </div>
      )}

      {/* Header + MIS Export Bar */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-[#101828] tracking-tight">{heading}</h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-1">{subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(['daily', 'weekly', 'monthly'] as const).map((period) => (
            <button
              key={period}
              type="button"
              disabled={Boolean(exporting)}
              onClick={() => handleExportMis(period)}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-800 shadow-2xs cursor-pointer disabled:opacity-50 capitalize"
            >
              {exporting === period ? `Exporting ${period}...` : `↓ ${period} MIS CSV`}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setShowFormulas((v) => !v)}
            className="px-3.5 py-2 rounded-xl border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 text-xs font-bold cursor-pointer"
          >
            {showFormulas ? 'Hide Formulas' : 'Metric Formulas'}
          </button>
          {showReportsLink && (
            <Link
              href="/reports"
              className="px-3.5 py-2 rounded-xl bg-[#101828] hover:bg-slate-800 text-white text-xs font-bold"
            >
              MIS Reports View →
            </Link>
          )}
        </div>
      </div>

      {/* Formula Definitions Panel */}
      {showFormulas && data?.formulas && (
        <div className="rounded-2xl border border-indigo-200 bg-indigo-50/60 p-4 text-xs space-y-2">
          <div className="font-extrabold text-indigo-950">Consistent Database Calculation Formulas</div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {Object.entries(data.formulas).map(([k, desc]) => (
              <div key={k} className="rounded-xl bg-white/90 border border-indigo-100 p-2.5">
                <div className="font-mono text-[11px] font-bold text-indigo-700">{k}</div>
                <div className="text-slate-700 mt-0.5 leading-relaxed">{desc}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 6-Dimensional Filter Bar: Date, Recruiter, Team, Client, Job, Status */}
      <div className="bg-white border border-slate-200/90 rounded-2xl p-4 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
            Live Analytics Filters ({data?.dateRange?.label || 'All Time'})
          </span>
          <button
            type="button"
            onClick={resetFilters}
            className="text-xs font-bold text-[#3563E9] hover:underline cursor-pointer"
          >
            Reset Filters
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 text-xs">
          <select
            value={datePreset}
            onChange={(e) => {
              setDatePreset(e.target.value);
              if (e.target.value !== 'custom') {
                setDateFrom('');
                setDateTo('');
              }
            }}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-semibold text-slate-800"
          >
            <option value="all">Date: All Time</option>
            <option value="today">Date: Today (Daily)</option>
            <option value="7d">Date: Last 7 Days (Weekly)</option>
            <option value="30d">Date: Last 30 Days (Monthly)</option>
            <option value="90d">Date: Last 90 Days</option>
            <option value="custom">Date: Custom Range</option>
          </select>

          <select
            value={recruiterId}
            disabled={!data?.isManagerOrAdmin}
            onChange={(e) => setRecruiterId(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-semibold text-slate-800 disabled:opacity-70"
          >
            <option value="ALL">All Recruiters</option>
            {(data?.filterOptions?.recruiters || []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>

          <select
            value={team}
            disabled={!data?.isManagerOrAdmin}
            onChange={(e) => setTeam(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-semibold text-slate-800 disabled:opacity-70"
          >
            <option value="ALL">All Teams</option>
            {(data?.filterOptions?.teams || []).map((tm) => (
              <option key={tm} value={tm}>
                Team: {tm}
              </option>
            ))}
          </select>

          <select
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-semibold text-slate-800"
          >
            <option value="ALL">All Clients</option>
            {(data?.filterOptions?.clients || []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <select
            value={jobId}
            onChange={(e) => setJobId(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-semibold text-slate-800"
          >
            <option value="ALL">All Jobs</option>
            {(data?.filterOptions?.jobs || []).map((j) => (
              <option key={j.id} value={j.id}>
                {j.title} ({j.client})
              </option>
            ))}
          </select>

          <select
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-semibold text-slate-800"
          >
            <option value="ALL">Status: All Jobs</option>
            <option value="ACTIVE">Status: Active Jobs</option>
            <option value="PAUSED">Status: Paused Jobs</option>
            <option value="CLOSED">Status: Closed Jobs</option>
            <option value="DRAFT">Status: Draft Jobs</option>
          </select>
        </div>

        {(datePreset === 'custom' || dateFrom || dateTo) && (
          <div className="flex flex-wrap items-center gap-3 pt-1 text-xs">
            <label className="flex items-center gap-1.5 font-semibold text-slate-700">
              From:
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => {
                  setDatePreset('custom');
                  setDateFrom(e.target.value);
                }}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50"
              />
            </label>
            <label className="flex items-center gap-1.5 font-semibold text-slate-700">
              To:
              <input
                type="date"
                value={dateTo}
                onChange={(e) => {
                  setDatePreset('custom');
                  setDateTo(e.target.value);
                }}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50"
              />
            </label>
          </div>
        )}
      </div>

      {loading && !data ? (
        <div className="bg-white border border-slate-200 rounded-3xl p-12 text-center text-xs text-slate-500">
          Computing live database metrics across applications, tasks, submissions, and placements...
        </div>
      ) : (
        <>
          {/* SECTION 1: TODAY'S WORK */}
          <section className="space-y-3">
            <h2 className="text-sm font-extrabold uppercase tracking-wider text-slate-600">
              1. Today&apos;s Work (Live Action Queue)
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <Link
                href="/pipeline"
                className="rounded-2xl bg-white border border-slate-200/90 hover:border-[#3563E9] p-5 shadow-xs transition-all"
              >
                <div className="text-3xl font-black text-[#3563E9]">{tw?.cvsAwaitingReview ?? 0}</div>
                <div className="text-xs font-extrabold text-slate-900 mt-1">CVs Awaiting Review</div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Applications in New CV, AI Screening, or Recruiter Review
                </p>
              </Link>

              <Link
                href="/tasks"
                className="rounded-2xl bg-white border border-slate-200/90 hover:border-[#3563E9] p-5 shadow-xs transition-all"
              >
                <div className="text-3xl font-black text-indigo-700">{tw?.pendingTasks ?? 0}</div>
                <div className="text-xs font-extrabold text-slate-900 mt-1">Pending Tasks</div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Open, In Progress, and Blocked follow-up tasks
                </p>
              </Link>

              <Link
                href="/clients"
                className="rounded-2xl bg-white border border-slate-200/90 hover:border-[#3563E9] p-5 shadow-xs transition-all"
              >
                <div className="text-3xl font-black text-amber-600">{tw?.clientResponsesDue ?? 0}</div>
                <div className="text-xs font-extrabold text-slate-900 mt-1">Client Responses Due</div>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  {tw?.clientResponsesOverdue ?? 0} overdue (&gt;48h since submission)
                </p>
              </Link>

              <Link
                href="/tasks?dueFilter=overdue"
                className={`rounded-2xl border p-5 shadow-xs transition-all ${
                  (tw?.overdueActions ?? 0) > 0
                    ? 'bg-rose-50/70 border-rose-200 hover:border-rose-400'
                    : 'bg-white border-slate-200/90 hover:border-[#3563E9]'
                }`}
              >
                <div className="text-3xl font-black text-rose-600">{tw?.overdueActions ?? 0}</div>
                <div className="text-xs font-extrabold text-slate-900 mt-1">Overdue Actions</div>
                <p className="text-[11px] text-slate-600 mt-0.5">
                  Tasks: {tw?.overdueBreakdown?.overdueTasks ?? 0} • Stages: {tw?.overdueBreakdown?.overduePipelineStages ?? 0} • Client FB: {tw?.overdueBreakdown?.overdueClientFeedback ?? 0} • Join: {tw?.overdueBreakdown?.overdueJoiningConfirmations ?? 0}
                </p>
              </Link>
            </div>
          </section>

          {/* SECTION 2: RECRUITMENT FUNNEL */}
          <section className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-base font-extrabold text-slate-900">2. Recruitment Funnel</h2>
                <p className="text-xs text-slate-500">
                  Applications by stage, cumulative step conversion rates, and average pending days in stage (Total: {data?.recruitmentFunnel?.totalApplications ?? 0})
                </p>
              </div>
              <div className="flex items-center gap-3 text-xs font-bold">
                <span className="px-2.5 py-1 rounded-full bg-rose-50 text-rose-700 border border-rose-200">
                  Rejected: {data?.recruitmentFunnel?.rejectedCount ?? 0}
                </span>
                <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                  Dropped / Hold: {data?.recruitmentFunnel?.droppedCount ?? 0}
                </span>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-500">
                    <th className="py-2.5 pr-3">Stage</th>
                    <th className="py-2.5 px-3 text-right">Current Apps</th>
                    <th className="py-2.5 px-3 text-right">Reached Stage+</th>
                    <th className="py-2.5 px-3 w-48">Conversion Bar</th>
                    <th className="py-2.5 px-3 text-right">Step Conv %</th>
                    <th className="py-2.5 px-3 text-right">Overall %</th>
                    <th className="py-2.5 px-3 text-right">Avg Pending</th>
                    <th className="py-2.5 pl-3 text-right">Max / SLA</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {funnelStages.map((s) => (
                    <tr key={s.stageKey} className="hover:bg-slate-50/70">
                      <td className="py-2.5 pr-3 font-bold text-slate-900">{s.stage}</td>
                      <td className="py-2.5 px-3 text-right font-extrabold text-slate-900">{s.count}</td>
                      <td className="py-2.5 px-3 text-right font-semibold text-slate-600">{s.cumulativeReached}</td>
                      <td className="py-2.5 px-3">
                        <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-[#3563E9]"
                            style={{ width: `${Math.max(s.cumulativeReached > 0 ? 4 : 0, Math.round((s.cumulativeReached / maxReached) * 100))}%` }}
                          />
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-bold text-indigo-700">{s.stepConversionPct}%</td>
                      <td className="py-2.5 px-3 text-right font-semibold text-slate-600">{s.overallConversionPct}%</td>
                      <td className={`py-2.5 px-3 text-right font-bold ${s.avgPendingDays > s.slaDays ? 'text-rose-600' : 'text-slate-700'}`}>
                        {s.avgPendingDays}d
                      </td>
                      <td className="py-2.5 pl-3 text-right text-slate-500">
                        {s.maxPendingDays}d / {s.slaDays}d SLA
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* SECTION 3: RECRUITER PERFORMANCE */}
          <section className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-xs space-y-4">
            <div className="border-b border-slate-100 pb-3">
              <h2 className="text-base font-extrabold text-slate-900">3. Recruiter Performance</h2>
              <p className="text-xs text-slate-500">
                Evaluated, Shortlisted, Submitted, Selected, and Joined candidate counts derived from database applications &amp; evaluations.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-500">
                    <th className="py-2.5 pr-3">Recruiter</th>
                    <th className="py-2.5 px-3">Team</th>
                    <th className="py-2.5 px-3 text-right">Evaluated</th>
                    <th className="py-2.5 px-3 text-right">Shortlisted</th>
                    <th className="py-2.5 px-3 text-right">Submitted</th>
                    <th className="py-2.5 px-3 text-right">Selected</th>
                    <th className="py-2.5 px-3 text-right">Joined</th>
                    <th className="py-2.5 px-3 text-right">Sub → Sel %</th>
                    <th className="py-2.5 pl-3 text-right">Sel → Join %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(data?.recruiterPerformance || []).length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-8 text-center text-slate-400">
                        No recruiter activity recorded for the selected filters.
                      </td>
                    </tr>
                  ) : (
                    (data?.recruiterPerformance || []).map((r) => (
                      <tr key={r.recruiterId} className="hover:bg-slate-50/70">
                        <td className="py-2.5 pr-3">
                          <div className="font-bold text-slate-900">{r.name}</div>
                          <div className="text-[10px] text-slate-400">{r.email}</div>
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 font-semibold">{r.team}</td>
                        <td className="py-2.5 px-3 text-right font-bold text-slate-800">{r.evaluated}</td>
                        <td className="py-2.5 px-3 text-right font-bold text-blue-700">{r.shortlisted}</td>
                        <td className="py-2.5 px-3 text-right font-bold text-indigo-700">{r.submitted}</td>
                        <td className="py-2.5 px-3 text-right font-bold text-purple-700">{r.selected}</td>
                        <td className="py-2.5 px-3 text-right font-black text-emerald-700">{r.joined}</td>
                        <td className="py-2.5 px-3 text-right font-semibold text-slate-700">{r.submitToSelectPct}%</td>
                        <td className="py-2.5 pl-3 text-right font-semibold text-emerald-700">{r.selectToJoinPct}%</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* SECTION 4 & SECTION 5: JOB & CLIENT PERFORMANCE */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            {/* 4. JOB PERFORMANCE */}
            <section className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-xs space-y-4">
              <div className="border-b border-slate-100 pb-3">
                <h2 className="text-base font-extrabold text-slate-900">4. Job Performance</h2>
                <p className="text-xs text-slate-500">
                  Vacancies, active pipeline, submissions, selections, and job closure status.
                </p>
              </div>
              <div className="overflow-x-auto max-h-96 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-500">
                      <th className="py-2 pr-2">Job</th>
                      <th className="py-2 px-2 text-right">Vac</th>
                      <th className="py-2 px-2 text-right">Active</th>
                      <th className="py-2 px-2 text-right">Sub</th>
                      <th className="py-2 px-2 text-right">Sel</th>
                      <th className="py-2 px-2 text-right">Joined</th>
                      <th className="py-2 pl-2 text-right">Closure</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(data?.jobPerformance || []).slice(0, 25).map((j) => (
                      <tr key={j.jobId} className="hover:bg-slate-50/70">
                        <td className="py-2 pr-2">
                          <Link href={`/jobs/${j.jobId}`} className="font-bold text-slate-900 hover:text-[#3563E9]">
                            {j.title}
                          </Link>
                          <div className="text-[10px] text-slate-500">
                            {j.jobCode ? `${j.jobCode} • ` : ''}
                            {j.client}
                          </div>
                        </td>
                        <td className="py-2 px-2 text-right font-bold">{j.vacancies}</td>
                        <td className="py-2 px-2 text-right font-semibold text-blue-700">{j.activePipeline}</td>
                        <td className="py-2 px-2 text-right font-semibold text-indigo-700">{j.submissions}</td>
                        <td className="py-2 px-2 text-right font-semibold text-purple-700">{j.selections}</td>
                        <td className="py-2 px-2 text-right font-black text-emerald-700">{j.joined}</td>
                        <td className="py-2 pl-2 text-right">
                          <span className="inline-block px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 text-[10px] font-bold">
                            {j.closurePct}% • {j.jobClosureStatus}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {/* 5. CLIENT PERFORMANCE */}
            <section className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-xs space-y-4">
              <div className="border-b border-slate-100 pb-3">
                <h2 className="text-base font-extrabold text-slate-900">5. Client Performance</h2>
                <p className="text-xs text-slate-500">
                  Active jobs, response delays, client submissions, and conversion rates.
                </p>
              </div>
              <div className="overflow-x-auto max-h-96 overflow-y-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-500">
                      <th className="py-2 pr-2">Client</th>
                      <th className="py-2 px-2 text-right">Active Jobs</th>
                      <th className="py-2 px-2 text-right">Submissions</th>
                      <th className="py-2 px-2 text-right">Delay / Pending</th>
                      <th className="py-2 px-2 text-right">Sub→Sel %</th>
                      <th className="py-2 pl-2 text-right">Overall Join %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(data?.clientPerformance || []).slice(0, 25).map((c) => (
                      <tr key={c.clientId || c.name} className="hover:bg-slate-50/70">
                        <td className="py-2 pr-2 font-bold text-slate-900">
                          {c.clientId ? (
                            <Link href={`/clients/${c.clientId}`} className="hover:text-[#3563E9]">
                              {c.name}
                            </Link>
                          ) : (
                            c.name
                          )}
                        </td>
                        <td className="py-2 px-2 text-right font-bold text-slate-800">
                          {c.activeJobs} <span className="text-slate-400 font-normal">/ {c.totalJobs}</span>
                        </td>
                        <td className="py-2 px-2 text-right font-bold text-[#3563E9]">{c.submissions}</td>
                        <td className="py-2 px-2 text-right">
                          <span className={c.delayedResponses > 0 ? 'text-rose-600 font-bold' : 'text-slate-700 font-semibold'}>
                            {c.avgResponseDelayHours !== null ? `${c.avgResponseDelayHours}h avg` : '—'}
                          </span>
                          {c.pendingResponses > 0 && (
                            <span className="block text-[10px] text-amber-700">
                              {c.pendingResponses} pending ({c.delayedResponses} delayed)
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-2 text-right font-bold text-purple-700">{c.submissionToSelectionPct}%</td>
                        <td className="py-2 pl-2 text-right font-black text-emerald-700">{c.overallConversionPct}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          {/* SECTION 6: PLACEMENT OUTCOMES */}
          <section className="bg-white border border-slate-200/90 rounded-3xl p-6 shadow-xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-base font-extrabold text-slate-900">6. Placement Outcomes</h2>
                <p className="text-xs text-slate-500">
                  End-to-end offer acceptance, candidate joinings, dropouts/no-shows, replacement guarantee cases, and invoicing.
                </p>
              </div>
              <Link href="/offers" className="text-xs font-bold text-[#3563E9] hover:underline">
                Manage Offers &amp; Placements →
              </Link>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
              <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-4">
                <div className="text-2xl font-black text-slate-900">{po?.offers ?? 0}</div>
                <div className="text-xs font-bold text-slate-700 mt-0.5">Total Offers</div>
                <div className="text-[11px] text-slate-500">{po?.extendedOffers ?? 0} extended</div>
              </div>

              <div className="rounded-2xl bg-indigo-50/70 border border-indigo-200 p-4">
                <div className="text-2xl font-black text-indigo-700">{po?.acceptedOffers ?? 0}</div>
                <div className="text-xs font-bold text-indigo-950 mt-0.5">Accepted Offers</div>
                <div className="text-[11px] text-indigo-700">Acceptance rate: {po?.offerAcceptanceRatePct ?? 0}%</div>
              </div>

              <div className="rounded-2xl bg-emerald-50/70 border border-emerald-200 p-4">
                <div className="text-2xl font-black text-emerald-700">{po?.joinedCandidates ?? 0}</div>
                <div className="text-xs font-bold text-emerald-950 mt-0.5">Joined Candidates</div>
                <div className="text-[11px] text-emerald-700">Confirmed placements</div>
              </div>

              <div className="rounded-2xl bg-rose-50/70 border border-rose-200 p-4">
                <div className="text-2xl font-black text-rose-600">{po?.dropouts ?? 0}</div>
                <div className="text-xs font-bold text-rose-950 mt-0.5">Dropouts</div>
                <div className="text-[11px] text-rose-700">
                  No-Shows: {po?.noShows ?? 0} • Dropped: {po?.postOfferDropouts ?? 0}
                </div>
              </div>

              <div className="rounded-2xl bg-purple-50/70 border border-purple-200 p-4">
                <div className="text-2xl font-black text-purple-700">{po?.replacementCases ?? 0}</div>
                <div className="text-xs font-bold text-purple-950 mt-0.5">Replacement Cases</div>
                <div className="text-[11px] text-purple-700">
                  Active: {po?.activeReplacements ?? 0} • Req: {po?.replacementRequested ?? 0}
                </div>
              </div>

              <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-4">
                <div className="text-2xl font-black text-slate-900">
                  {po?.invoicesRaised ?? 0} / {po?.invoicesPaid ?? 0}
                </div>
                <div className="text-xs font-bold text-slate-700 mt-0.5">Invoices Raised / Paid</div>
                <div className="text-[11px] text-slate-500">Declined offers: {po?.declinedOffers ?? 0}</div>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
