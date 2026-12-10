'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';

interface StageEventItem {
  id: string;
  eventType: string;
  fromStage?: string | null;
  fromLabel?: string | null;
  toStage?: string | null;
  toLabel?: string | null;
  title: string;
  description?: string | null;
  actorName: string;
  actorRole?: string | null;
  metadata?: any;
  createdAt: string;
}

interface PipelineApplicationItem {
  id: string;
  applicationCode: string;
  candidateId: string;
  candidateCode?: string | null;
  candidateName: string;
  candidateEmail?: string;
  candidatePhone?: string;
  candidateLocation?: string;
  candidateTitle?: string;
  candidateExperience?: string;
  jobId: string;
  jobCode?: string | null;
  jobTitle: string;
  clientId?: string | null;
  clientName: string;
  currentStage: string;
  stageLabel: string;
  columnId: string;
  outcome: string;
  status: string;
  decision: string;
  rejectionReason?: string | null;
  source?: string;
  matchScore: number | null;
  assignedRecruiter?: { id: string; name?: string | null; email: string; role?: string } | null;
  assignedRecruiterId?: string | null;
  stageEnteredAt: string;
  daysPending: number;
  slaDays: number | null;
  isOverdue: boolean;
  overdueDays: number;
  latestEvaluation?: {
    id: string;
    score: number;
    matchLevel?: string | null;
    decision: string;
    mandatoryFailed: boolean;
    currentVersion: number;
  } | null;
  events: StageEventItem[];
  createdAt: string;
  updatedAt: string;
}

interface ColumnConfig {
  id: string;
  label: string;
  defaultDbStage: string;
  slaDays: number | null;
  requiresConfirmation: boolean;
  requiresAdminApproval: boolean;
  headerBg: string;
  accentText: string;
  badgeBg: string;
}

const KANBAN_COLUMNS: ColumnConfig[] = [
  { id: 'NEW_CV', label: 'New CV', defaultDbStage: 'NEW_CV', slaDays: 2, requiresConfirmation: false, requiresAdminApproval: false, headerBg: 'bg-slate-100 border-slate-200', accentText: 'text-slate-800', badgeBg: 'bg-slate-200 text-slate-800' },
  { id: 'AI_SCREENING', label: 'AI Screening', defaultDbStage: 'AI_SCREENING', slaDays: 2, requiresConfirmation: false, requiresAdminApproval: false, headerBg: 'bg-sky-50 border-sky-200', accentText: 'text-sky-900', badgeBg: 'bg-sky-100 text-sky-800' },
  { id: 'RECRUITER_REVIEW', label: 'Recruiter Review', defaultDbStage: 'RECRUITER_REVIEW', slaDays: 3, requiresConfirmation: false, requiresAdminApproval: false, headerBg: 'bg-indigo-50 border-indigo-200', accentText: 'text-indigo-900', badgeBg: 'bg-indigo-100 text-indigo-800' },
  { id: 'SHORTLISTED', label: 'Shortlisted', defaultDbStage: 'SHORTLISTED', slaDays: 3, requiresConfirmation: true, requiresAdminApproval: true, headerBg: 'bg-blue-50 border-blue-200', accentText: 'text-blue-900', badgeBg: 'bg-blue-100 text-blue-800' },
  { id: 'SUBMITTED_TO_CLIENT', label: 'Submitted to Client', defaultDbStage: 'SUBMITTED_TO_CLIENT', slaDays: 4, requiresConfirmation: true, requiresAdminApproval: false, headerBg: 'bg-cyan-50 border-cyan-200', accentText: 'text-cyan-900', badgeBg: 'bg-cyan-100 text-cyan-800' },
  { id: 'CLIENT_REVIEW', label: 'Client Review', defaultDbStage: 'CLIENT_REVIEW', slaDays: 5, requiresConfirmation: false, requiresAdminApproval: false, headerBg: 'bg-violet-50 border-violet-200', accentText: 'text-violet-900', badgeBg: 'bg-violet-100 text-violet-800' },
  { id: 'INTERVIEW_IN_PROGRESS', label: 'Interview in Progress', defaultDbStage: 'INTERVIEW_IN_PROGRESS', slaDays: 7, requiresConfirmation: true, requiresAdminApproval: false, headerBg: 'bg-purple-50 border-purple-200', accentText: 'text-purple-900', badgeBg: 'bg-purple-100 text-purple-800' },
  { id: 'SELECTED_REJECTED', label: 'Selected / Rejected', defaultDbStage: 'SELECTED', slaDays: 3, requiresConfirmation: true, requiresAdminApproval: true, headerBg: 'bg-amber-50 border-amber-200', accentText: 'text-amber-900', badgeBg: 'bg-amber-100 text-amber-800' },
  { id: 'OFFERED', label: 'Offer', defaultDbStage: 'OFFERED', slaDays: 5, requiresConfirmation: true, requiresAdminApproval: true, headerBg: 'bg-teal-50 border-teal-200', accentText: 'text-teal-900', badgeBg: 'bg-teal-100 text-teal-800' },
  { id: 'JOINED', label: 'Joined', defaultDbStage: 'JOINED', slaDays: null, requiresConfirmation: true, requiresAdminApproval: true, headerBg: 'bg-emerald-50 border-emerald-200', accentText: 'text-emerald-900', badgeBg: 'bg-emerald-100 text-emerald-800' },
  { id: 'DROPPED_WITHDRAWN_HOLD', label: 'Dropped / Withdrawn / On Hold', defaultDbStage: 'ON_HOLD', slaDays: 14, requiresConfirmation: true, requiresAdminApproval: false, headerBg: 'bg-rose-50 border-rose-200', accentText: 'text-rose-900', badgeBg: 'bg-rose-100 text-rose-800' },
];

const REASON_REQUIRED_STAGES = new Set(['REJECTED', 'DROPPED', 'WITHDRAWN']);
const IMPORTANT_CONFIRM_STAGES = new Set([
  'SHORTLISTED',
  'SUBMITTED_TO_CLIENT',
  'INTERVIEW_IN_PROGRESS',
  'SELECTED',
  'REJECTED',
  'OFFERED',
  'JOINED',
  'DROPPED',
  'WITHDRAWN',
  'ON_HOLD',
]);

const ALL_DB_STAGES = [
  { value: 'NEW_CV', label: 'New CV' },
  { value: 'AI_SCREENING', label: 'AI Screening' },
  { value: 'RECRUITER_REVIEW', label: 'Recruiter Review' },
  { value: 'SHORTLISTED', label: 'Shortlisted' },
  { value: 'SUBMITTED_TO_CLIENT', label: 'Submitted to Client' },
  { value: 'CLIENT_REVIEW', label: 'Client Review' },
  { value: 'INTERVIEW_IN_PROGRESS', label: 'Interview in Progress' },
  { value: 'SELECTED', label: 'Selected' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'OFFERED', label: 'Offer' },
  { value: 'JOINED', label: 'Joined' },
  { value: 'DROPPED', label: 'Dropped' },
  { value: 'WITHDRAWN', label: 'Withdrawn' },
  { value: 'ON_HOLD', label: 'On Hold' },
];

export default function HireIQPipelinePage() {
  const { user, token, isAuthenticated, isLoading: authLoading } = useAuth();
  const [viewMode, setViewMode] = useState<'kanban' | 'table'>('kanban');
  const [applications, setApplications] = useState<PipelineApplicationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; tone: 'success' | 'error' } | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const [recruiterFilter, setRecruiterFilter] = useState('ALL');
  const [jobFilter, setJobFilter] = useState('ALL');
  const [clientFilter, setClientFilter] = useState('ALL');
  const [stageFilter, setStageFilter] = useState('ALL');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const [filterOptions, setFilterOptions] = useState<{
    recruiters: Array<{ id: string; name?: string | null; email: string }>;
    jobs: Array<{ id: string; jobCode?: string | null; position: string; client: string }>;
    clients: string[];
  }>({ recruiters: [], jobs: [], clients: [] });
  const [summary, setSummary] = useState<{ total: number; overdueCount: number; columnCounts: Record<string, number> }>({
    total: 0,
    overdueCount: 0,
    columnCounts: {},
  });

  // Drag-and-drop & Bulk selection
  const [draggedAppId, setDraggedAppId] = useState<string | null>(null);
  const [dragOverColId, setDragOverColId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkStageChoice, setBulkStageChoice] = useState('RECRUITER_REVIEW');

  // Confirmation / Reason Modal
  const [pendingTransition, setPendingTransition] = useState<{
    isBulk: boolean;
    application?: PipelineApplicationItem;
    applicationIds?: string[];
    targetColumnId: string;
    targetDbStage: string;
  } | null>(null);
  const [transitionReason, setTransitionReason] = useState('');
  const [transitionNote, setTransitionNote] = useState('');
  const [isSubmittingTransition, setIsSubmittingTransition] = useState(false);

  // Independent Timeline Drawer Modal
  const [timelineApp, setTimelineApp] = useState<PipelineApplicationItem | null>(null);
  const [timelineEvents, setTimelineEvents] = useState<StageEventItem[]>([]);
  const [loadingTimeline, setLoadingTimeline] = useState(false);

  const canApproveProtectedStages = useMemo(() => {
    const r = String(user?.role || '').toUpperCase().trim();
    return ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN', 'TEAM_LEADER'].includes(r);
  }, [user?.role]);

  const showToast = (text: string, tone: 'success' | 'error' = 'success') => {
    setToast({ text, tone });
    setTimeout(() => setToast(null), 4000);
  };

  const loadPipeline = useCallback(async () => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (search.trim()) qs.set('search', search.trim());
      if (recruiterFilter !== 'ALL') qs.set('assignedRecruiterId', recruiterFilter);
      if (jobFilter !== 'ALL') qs.set('jobId', jobFilter);
      if (clientFilter !== 'ALL') qs.set('client', clientFilter);
      if (stageFilter !== 'ALL') qs.set('stage', stageFilter);
      if (overdueOnly) qs.set('overdueOnly', 'true');
      if (dateFrom) qs.set('dateFrom', dateFrom);
      if (dateTo) qs.set('dateTo', dateTo);

      const res = await fetchApi<any>(
        `/api/pipeline/applications${qs.toString() ? `?${qs.toString()}` : ''}`,
        { cache: 'no-store' },
        authToken
      );

      setApplications(Array.isArray(res?.applications) ? res.applications : []);
      if (res?.filterOptions) setFilterOptions(res.filterOptions);
      if (res?.summary) setSummary(res.summary);
    } catch (err: any) {
      setError(err?.message || 'Failed to load application pipeline.');
    } finally {
      setLoading(false);
    }
  }, [token, search, recruiterFilter, jobFilter, clientFilter, stageFilter, overdueOnly, dateFrom, dateTo]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      loadPipeline();
    } else if (!authLoading && !isAuthenticated) {
      setLoading(false);
    }
  }, [authLoading, isAuthenticated, loadPipeline]);

  const appsByColumn = useMemo(() => {
    const map: Record<string, PipelineApplicationItem[]> = {};
    for (const col of KANBAN_COLUMNS) map[col.id] = [];
    for (const app of applications) {
      const colId = map[app.columnId] ? app.columnId : 'NEW_CV';
      map[colId].push(app);
    }
    return map;
  }, [applications]);

  const executeStageTransition = async (opts: {
    isBulk: boolean;
    applicationId?: string;
    applicationIds?: string[];
    targetStage: string;
    reason?: string;
    note?: string;
  }) => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken) return;
    setIsSubmittingTransition(true);
    try {
      if (opts.isBulk && opts.applicationIds && opts.applicationIds.length > 0) {
        const res = await fetchApi<any>(
          '/api/pipeline/bulk-stage',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              applicationIds: opts.applicationIds,
              targetStage: opts.targetStage,
              reason: opts.reason?.trim() || undefined,
              note: opts.note?.trim() || undefined,
            }),
          },
          authToken
        );
        setSelectedIds(new Set());
        showToast(`Bulk moved ${res?.updatedCount || opts.applicationIds.length} application(s) cleanly.`, 'success');
      } else if (opts.applicationId) {
        const res = await fetchApi<any>(
          `/api/pipeline/applications/${encodeURIComponent(opts.applicationId)}/stage`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              targetStage: opts.targetStage,
              reason: opts.reason?.trim() || undefined,
              note: opts.note?.trim() || undefined,
            }),
          },
          authToken
        );
        showToast(
          `Moved ${res?.previousStageLabel || ''} → ${res?.newStageLabel || opts.targetStage}`,
          'success'
        );
      }
      setPendingTransition(null);
      setTransitionReason('');
      setTransitionNote('');
      await loadPipeline();
    } catch (err: any) {
      showToast(err?.message || 'Stage transition failed.', 'error');
    } finally {
      setIsSubmittingTransition(false);
    }
  };

  const requestStageChange = (
    app: PipelineApplicationItem,
    targetColumnId: string,
    explicitDbStage?: string
  ) => {
    const col = KANBAN_COLUMNS.find((c) => c.id === targetColumnId);
    const resolvedDbStage = explicitDbStage || col?.defaultDbStage || targetColumnId;
    if (app.currentStage === resolvedDbStage) return;

    const needsOutcomeChoice = targetColumnId === 'SELECTED_REJECTED' || targetColumnId === 'DROPPED_WITHDRAWN_HOLD';
    const needsConfirm =
      IMPORTANT_CONFIRM_STAGES.has(resolvedDbStage) ||
      REASON_REQUIRED_STAGES.has(resolvedDbStage) ||
      needsOutcomeChoice ||
      Boolean(col?.requiresConfirmation);

    if (needsConfirm) {
      setTransitionReason('');
      setTransitionNote('');
      setPendingTransition({
        isBulk: false,
        application: app,
        targetColumnId,
        targetDbStage: resolvedDbStage,
      });
    } else {
      executeStageTransition({
        isBulk: false,
        applicationId: app.id,
        targetStage: resolvedDbStage,
      });
    }
  };

  const requestBulkStageChange = () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setTransitionReason('');
    setTransitionNote('');
    setPendingTransition({
      isBulk: true,
      applicationIds: ids,
      targetColumnId: bulkStageChoice,
      targetDbStage: bulkStageChoice,
    });
  };

  const openTimelineDrawer = async (app: PipelineApplicationItem) => {
    setTimelineApp(app);
    setTimelineEvents(app.events || []);
    setLoadingTimeline(true);
    try {
      const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
      if (!authToken) return;
      const res = await fetchApi<any>(
        `/api/pipeline/applications/${encodeURIComponent(app.id)}/timeline`,
        { cache: 'no-store' },
        authToken
      );
      if (Array.isArray(res?.events)) {
        setTimelineEvents(res.events);
      }
    } catch {
      // Keep cached app.events fallback
    } finally {
      setLoadingTimeline(false);
    }
  };

  const toggleSelectApp = (appId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(appId)) next.delete(appId);
      else next.add(appId);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    if (selectedIds.size === applications.length && applications.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(applications.map((a) => a.id)));
    }
  };

  const clearFilters = () => {
    setSearch('');
    setRecruiterFilter('ALL');
    setJobFilter('ALL');
    setClientFilter('ALL');
    setStageFilter('ALL');
    setOverdueOnly(false);
    setDateFrom('');
    setDateTo('');
  };

  return (
    <div className="min-h-screen bg-[#EEF2F6] text-[#1E293B] flex flex-col">
      <Header />

      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-[400] px-4 py-3 rounded-xl shadow-lg text-xs font-bold border ${
            toast.tone === 'error'
              ? 'bg-rose-50 text-rose-800 border-rose-300'
              : 'bg-emerald-50 text-emerald-800 border-emerald-300'
          }`}
        >
          {toast.text}
        </div>
      )}

      <main className="max-w-[1600px] w-full mx-auto px-4 sm:px-6 pt-24 pb-16 flex-1">
        {/* Header Bar */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 mb-6">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white border border-slate-200 text-[11px] font-bold text-[#3563E9] mb-2">
              <span className="w-2 h-2 rounded-full bg-[#3563E9]" />
              Application-Centric 11-Stage Pipeline
            </div>
            <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
              HireIQ Recruitment Pipeline
            </h1>
            <p className="text-xs text-slate-500 mt-1">
              Track every application independently across 11 stages with SLA overdue indicators, audit history, and bulk workflow actions.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center p-1 bg-white border border-slate-200 rounded-xl shadow-2xs">
              <button
                type="button"
                onClick={() => setViewMode('kanban')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  viewMode === 'kanban' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Kanban Board
              </button>
              <button
                type="button"
                onClick={() => setViewMode('table')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  viewMode === 'table' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Table View
              </button>
            </div>

            <button
              type="button"
              onClick={loadPipeline}
              className="px-3.5 py-2 rounded-xl bg-white border border-slate-200 hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
            >
              ↻ Refresh
            </button>
          </div>
        </div>

        {/* Summary Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
          <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-2xs">
            <div className="text-[11px] font-bold uppercase text-slate-400">Active Applications</div>
            <div className="text-2xl font-black text-slate-900 mt-1">{summary.total}</div>
          </div>
          <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-2xs">
            <div className="text-[11px] font-bold uppercase text-rose-500">Overdue SLA</div>
            <div className="text-2xl font-black text-rose-600 mt-1">{summary.overdueCount}</div>
          </div>
          <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-2xs">
            <div className="text-[11px] font-bold uppercase text-cyan-600">Submitted & Client Review</div>
            <div className="text-2xl font-black text-cyan-700 mt-1">
              {(summary.columnCounts['SUBMITTED_TO_CLIENT'] || 0) + (summary.columnCounts['CLIENT_REVIEW'] || 0)}
            </div>
          </div>
          <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-2xs">
            <div className="text-[11px] font-bold uppercase text-emerald-600">Offer & Joined</div>
            <div className="text-2xl font-black text-emerald-700 mt-1">
              {(summary.columnCounts['OFFERED'] || 0) + (summary.columnCounts['JOINED'] || 0)}
            </div>
          </div>
        </div>

        {/* Filters Panel */}
        <div className="bg-white border border-slate-200 rounded-2xl p-4 mb-5 shadow-2xs space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search APP-ID, candidate, job, client..."
              className="lg:col-span-2 px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs outline-none focus:border-[#3563E9]"
            />

            <select
              value={clientFilter}
              onChange={(e) => setClientFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold outline-none"
            >
              <option value="ALL">All Clients</option>
              {filterOptions.clients.map((cl) => (
                <option key={cl} value={cl}>{cl}</option>
              ))}
            </select>

            <select
              value={jobFilter}
              onChange={(e) => setJobFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold outline-none"
            >
              <option value="ALL">All Jobs</option>
              {filterOptions.jobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.jobCode ? `${j.jobCode} - ` : ''}{j.position}
                </option>
              ))}
            </select>

            <select
              value={recruiterFilter}
              onChange={(e) => setRecruiterFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold outline-none"
            >
              <option value="ALL">All Recruiters</option>
              <option value="UNASSIGNED">Unassigned</option>
              {filterOptions.recruiters.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name || r.email}
                </option>
              ))}
            </select>

            <select
              value={stageFilter}
              onChange={(e) => setStageFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold outline-none"
            >
              <option value="ALL">All 11 Stages</option>
              {KANBAN_COLUMNS.map((c) => (
                <option key={c.id} value={c.id}>{c.label}</option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex flex-wrap items-center gap-2.5 text-xs">
              <label className="flex items-center gap-1.5 text-slate-600 font-semibold">
                <span>From:</span>
                <input
                  type="date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 text-xs"
                />
              </label>
              <label className="flex items-center gap-1.5 text-slate-600 font-semibold">
                <span>To:</span>
                <input
                  type="date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 text-xs"
                />
              </label>
              <label className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={overdueOnly}
                  onChange={(e) => setOverdueOnly(e.target.checked)}
                />
                <span>Overdue Only</span>
              </label>
            </div>

            <button
              type="button"
              onClick={clearFilters}
              className="text-xs font-bold text-slate-500 hover:text-slate-900 cursor-pointer"
            >
              Reset Filters
            </button>
          </div>
        </div>

        {/* Bulk Action Toolbar */}
        {selectedIds.size > 0 && (
          <div className="bg-slate-900 text-white rounded-2xl p-3.5 mb-5 flex flex-wrap items-center justify-between gap-3 shadow-md">
            <div className="flex items-center gap-3 text-xs font-bold">
              <span className="px-2.5 py-1 rounded-lg bg-white/15">{selectedIds.size} Selected</span>
              <span className="text-slate-300">Bulk Transition with Permission Validation</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={bulkStageChoice}
                onChange={(e) => setBulkStageChoice(e.target.value)}
                className="px-3 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-xs font-bold text-white"
              >
                {ALL_DB_STAGES.map((st) => (
                  <option key={st.value} value={st.value}>
                    Move to: {st.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={requestBulkStageChange}
                className="px-4 py-1.5 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-xs font-bold cursor-pointer"
              >
                Apply Bulk Stage
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold cursor-pointer"
              >
                Clear
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="bg-rose-50 border border-rose-200 rounded-2xl p-4 mb-5 text-xs font-bold text-rose-700">
            {error}
          </div>
        )}

        {loading ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-14 text-center text-xs text-slate-500">
            Loading 11-stage application pipeline...
          </div>
        ) : viewMode === 'kanban' ? (
          /* ── KANBAN BOARD (11 APPLICATION STAGES) ── */
          <div className="overflow-x-auto pb-4">
            <div className="flex gap-4 min-w-max items-start">
              {KANBAN_COLUMNS.map((col) => {
                const colApps = appsByColumn[col.id] || [];
                const isDropTarget = dragOverColId === col.id;
                return (
                  <div
                    key={col.id}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOverColId(col.id);
                    }}
                    onDragLeave={() => {
                      if (dragOverColId === col.id) setDragOverColId(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOverColId(null);
                      const droppedId = draggedAppId || e.dataTransfer.getData('text/plain');
                      setDraggedAppId(null);
                      const app = applications.find((a) => a.id === droppedId);
                      if (app && app.columnId !== col.id) {
                        requestStageChange(app, col.id);
                      }
                    }}
                    className={`w-[300px] shrink-0 rounded-2xl border bg-slate-50/90 flex flex-col max-h-[75vh] transition-all ${
                      isDropTarget ? 'border-[#3563E9] ring-2 ring-[#3563E9]/25 bg-blue-50/30' : 'border-slate-200'
                    }`}
                  >
                    {/* Column Header */}
                    <div className={`p-3.5 rounded-t-2xl border-b flex items-center justify-between gap-2 ${col.headerBg}`}>
                      <div className="min-w-0">
                        <h2 className={`text-xs font-extrabold truncate ${col.accentText}`}>{col.label}</h2>
                        <span className="text-[10px] font-semibold text-slate-500">
                          {col.slaDays !== null ? `SLA: ${col.slaDays}d` : 'Terminal Stage'}
                        </span>
                      </div>
                      <span className={`px-2 py-0.5 rounded-full text-[11px] font-black shrink-0 ${col.badgeBg}`}>
                        {colApps.length}
                      </span>
                    </div>

                    {/* Cards List */}
                    <div className="p-2.5 space-y-2.5 overflow-y-auto flex-1">
                      {colApps.length === 0 ? (
                        <div className="text-center py-8 px-3 text-[11px] text-slate-400 border border-dashed border-slate-200 rounded-xl">
                          Drop application here
                        </div>
                      ) : (
                        colApps.map((app) => (
                          <div
                            key={app.id}
                            draggable
                            onDragStart={(e) => {
                              setDraggedAppId(app.id);
                              e.dataTransfer.setData('text/plain', app.id);
                            }}
                            onDragEnd={() => {
                              setDraggedAppId(null);
                              setDragOverColId(null);
                            }}
                            className={`rounded-xl bg-white border p-3 shadow-2xs hover:shadow-sm cursor-grab active:cursor-grabbing space-y-2 ${
                              app.isOverdue ? 'border-rose-300' : 'border-slate-200'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <label className="flex items-start gap-2 min-w-0 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={selectedIds.has(app.id)}
                                  onChange={() => toggleSelectApp(app.id)}
                                  className="mt-0.5 rounded border-slate-300"
                                />
                                <div className="min-w-0">
                                  <Link
                                    href={`/applications/${app.id}`}
                                    className="text-xs font-extrabold text-slate-900 hover:text-[#3563E9] block truncate"
                                  >
                                    {app.candidateName}
                                  </Link>
                                  <span className="text-[10px] font-mono font-bold text-slate-500">
                                    {app.applicationCode}
                                  </span>
                                </div>
                              </label>
                              {app.matchScore !== null && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 font-mono text-[10px] font-black shrink-0">
                                  {app.matchScore}%
                                </span>
                              )}
                            </div>

                            <div className="text-[11px] text-slate-600 space-y-0.5">
                              <div className="font-bold text-slate-800 truncate">
                                {app.jobCode ? `${app.jobCode} • ` : ''}{app.jobTitle}
                              </div>
                              <div className="text-slate-500 truncate">Client: {app.clientName}</div>
                              <div className="text-slate-500 truncate">
                                Recruiter: {app.assignedRecruiter?.name || app.assignedRecruiter?.email || 'Unassigned'}
                              </div>
                            </div>

                            {/* Stage Label & Days Pending / Overdue SLA Badge */}
                            <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1">
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                  app.currentStage === 'REJECTED' || app.currentStage === 'DROPPED'
                                    ? 'bg-rose-100 text-rose-800'
                                    : app.currentStage === 'SELECTED' || app.currentStage === 'JOINED'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : 'bg-slate-100 text-slate-700'
                                }`}
                              >
                                {app.stageLabel}
                              </span>

                              <span
                                className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold ${
                                  app.isOverdue
                                    ? 'bg-rose-100 text-rose-800 border border-rose-300'
                                    : 'bg-slate-100 text-slate-600'
                                }`}
                              >
                                {app.daysPending}d pending
                                {app.isOverdue ? ` • OVERDUE (+${app.overdueDays}d)` : ''}
                              </span>
                            </div>

                            {app.rejectionReason && (
                              <div className="text-[10px] text-rose-700 bg-rose-50 border border-rose-100 rounded px-2 py-1 truncate" title={app.rejectionReason}>
                                Reason: {app.rejectionReason}
                              </div>
                            )}

                            <div className="pt-1.5 border-t border-slate-100 flex items-center justify-between gap-1 text-[10px]">
                              <button
                                type="button"
                                onClick={() => openTimelineDrawer(app)}
                                className="font-bold text-[#3563E9] hover:underline cursor-pointer"
                              >
                                Stage History ({app.events?.length || 0})
                              </button>
                              <select
                                value={app.currentStage}
                                onChange={(e) => {
                                  const nextSt = e.target.value;
                                  const nextCol = KANBAN_COLUMNS.find((c) => c.defaultDbStage === nextSt) || col;
                                  requestStageChange(app, nextCol.id, nextSt);
                                }}
                                className="max-w-[125px] rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700"
                              >
                                {ALL_DB_STAGES.map((st) => (
                                  <option key={st.value} value={st.value}>
                                    {st.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          /* ── TABLE VIEW ── */
          <div className="bg-white border border-slate-200 rounded-2xl shadow-2xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-500">
                    <th className="px-4 py-3.5">
                      <input
                        type="checkbox"
                        checked={applications.length > 0 && selectedIds.size === applications.length}
                        onChange={toggleSelectAllVisible}
                      />
                    </th>
                    <th className="px-4 py-3.5">Application & Candidate</th>
                    <th className="px-4 py-3.5">Job & Client</th>
                    <th className="px-4 py-3.5">Recruiter</th>
                    <th className="px-4 py-3.5 text-center">Score</th>
                    <th className="px-4 py-3.5">Current Stage</th>
                    <th className="px-4 py-3.5">Pending / SLA</th>
                    <th className="px-4 py-3.5">Last Changed</th>
                    <th className="px-4 py-3.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {applications.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-6 py-12 text-center text-slate-400">
                        No applications match the active filters.
                      </td>
                    </tr>
                  ) : (
                    applications.map((app) => {
                      const lastEv = app.events?.[0];
                      return (
                        <tr key={app.id} className="hover:bg-slate-50/70">
                          <td className="px-4 py-3">
                            <input
                              type="checkbox"
                              checked={selectedIds.has(app.id)}
                              onChange={() => toggleSelectApp(app.id)}
                            />
                          </td>
                          <td className="px-4 py-3">
                            <Link href={`/applications/${app.id}`} className="font-extrabold text-slate-900 hover:text-[#3563E9] block">
                              {app.candidateName}
                            </Link>
                            <span className="font-mono text-[10px] text-slate-500">{app.applicationCode}</span>
                          </td>
                          <td className="px-4 py-3">
                            <div className="font-bold text-slate-800">{app.jobTitle}</div>
                            <div className="text-[11px] text-slate-500">{app.clientName}</div>
                          </td>
                          <td className="px-4 py-3 text-slate-600">
                            {app.assignedRecruiter?.name || app.assignedRecruiter?.email || 'Unassigned'}
                          </td>
                          <td className="px-4 py-3 text-center font-mono font-black text-slate-800">
                            {app.matchScore !== null ? `${app.matchScore}%` : '—'}
                          </td>
                          <td className="px-4 py-3">
                            <select
                              value={app.currentStage}
                              onChange={(e) => requestStageChange(app, app.columnId, e.target.value)}
                              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-bold text-slate-800"
                            >
                              {ALL_DB_STAGES.map((st) => (
                                <option key={st.value} value={st.value}>
                                  {st.label}
                                </option>
                              ))}
                            </select>
                            {app.rejectionReason && (
                              <div className="text-[10px] text-rose-600 mt-0.5 max-w-[180px] truncate" title={app.rejectionReason}>
                                {app.rejectionReason}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            <span
                              className={`inline-flex px-2 py-0.5 rounded font-mono text-[11px] font-bold ${
                                app.isOverdue
                                  ? 'bg-rose-100 text-rose-800 border border-rose-200'
                                  : 'bg-slate-100 text-slate-700'
                              }`}
                            >
                              {app.daysPending}d {app.isOverdue ? `(OVERDUE +${app.overdueDays}d)` : ''}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-[11px] text-slate-500">
                            {lastEv ? (
                              <div>
                                <div className="font-semibold text-slate-700">{lastEv.actorName}</div>
                                <div>{new Date(lastEv.createdAt).toLocaleDateString('en-GB')}</div>
                              </div>
                            ) : (
                              new Date(app.updatedAt).toLocaleDateString('en-GB')
                            )}
                          </td>
                          <td className="px-4 py-3 text-right whitespace-nowrap space-x-2">
                            <button
                              type="button"
                              onClick={() => openTimelineDrawer(app)}
                              className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-[11px] cursor-pointer"
                            >
                              Timeline ({app.events?.length || 0})
                            </button>
                            <Link
                              href={`/applications/${app.id}`}
                              className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold text-[11px]"
                            >
                              Open →
                            </Link>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </main>

      {/* ── STAGE TRANSITION CONFIRMATION & MANDATORY REASON MODAL ── */}
      {pendingTransition && (
        <div className="fixed inset-0 z-[350] flex items-center justify-center bg-slate-950/60 p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              executeStageTransition({
                isBulk: pendingTransition.isBulk,
                applicationId: pendingTransition.application?.id,
                applicationIds: pendingTransition.applicationIds,
                targetStage: pendingTransition.targetDbStage,
                reason: transitionReason,
                note: transitionNote,
              });
            }}
            className="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl border border-slate-200 space-y-4"
          >
            <div className="border-b border-slate-100 pb-3">
              <h3 className="text-base font-extrabold text-slate-900">
                {pendingTransition.isBulk
                  ? `Confirm Bulk Transition (${pendingTransition.applicationIds?.length || 0} Applications)`
                  : `Confirm Stage Change`}
              </h3>
              {pendingTransition.application && (
                <p className="text-xs text-slate-500 mt-0.5">
                  {pendingTransition.application.candidateName} ({pendingTransition.application.applicationCode}) •{' '}
                  <strong>{pendingTransition.application.stageLabel}</strong> →{' '}
                  <strong>
                    {ALL_DB_STAGES.find((s) => s.value === pendingTransition.targetDbStage)?.label ||
                      pendingTransition.targetDbStage}
                  </strong>
                </p>
              )}
            </div>

            {/* Sub-stage choice for Selected/Rejected or Dropped/Withdrawn/On Hold */}
            {!pendingTransition.isBulk && pendingTransition.targetColumnId === 'SELECTED_REJECTED' && (
              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1">Outcome Selection</label>
                <div className="grid grid-cols-2 gap-2">
                  {(['SELECTED', 'REJECTED'] as const).map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => setPendingTransition({ ...pendingTransition, targetDbStage: opt })}
                      className={`py-2 rounded-xl border text-xs font-bold cursor-pointer ${
                        pendingTransition.targetDbStage === opt
                          ? opt === 'SELECTED'
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-rose-600 text-white border-rose-600'
                          : 'bg-slate-50 text-slate-700 border-slate-200'
                      }`}
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {!pendingTransition.isBulk && pendingTransition.targetColumnId === 'DROPPED_WITHDRAWN_HOLD' && (
              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1">Exit / Hold Status</label>
                <div className="grid grid-cols-3 gap-2">
                  {(['DROPPED', 'WITHDRAWN', 'ON_HOLD'] as const).map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => setPendingTransition({ ...pendingTransition, targetDbStage: opt })}
                      className={`py-2 rounded-xl border text-xs font-bold cursor-pointer ${
                        pendingTransition.targetDbStage === opt
                          ? 'bg-rose-600 text-white border-rose-600'
                          : 'bg-slate-50 text-slate-700 border-slate-200'
                      }`}
                    >
                      {opt.replace('_', ' ')}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {['SHORTLISTED', 'SELECTED', 'OFFERED', 'JOINED'].includes(pendingTransition.targetDbStage) &&
              !canApproveProtectedStages && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs font-semibold text-amber-800">
                  Admin / Team Leader approval is required for {pendingTransition.targetDbStage}. Submitting will validate permissions on the server.
                </div>
              )}

            <div>
              <label className="block text-xs font-bold text-slate-800 mb-1">
                {REASON_REQUIRED_STAGES.has(pendingTransition.targetDbStage)
                  ? 'Mandatory Rejection / Dropout Reason *'
                  : 'Reason / Comment (Optional)'}
              </label>
              <textarea
                rows={3}
                required={REASON_REQUIRED_STAGES.has(pendingTransition.targetDbStage)}
                value={transitionReason}
                onChange={(e) => setTransitionReason(e.target.value)}
                placeholder={
                  REASON_REQUIRED_STAGES.has(pendingTransition.targetDbStage)
                    ? 'Required: explain why this application was rejected, dropped, or withdrawn...'
                    : 'Optional stage transition note...'
                }
                className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs outline-none focus:border-[#3563E9]"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setPendingTransition(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  isSubmittingTransition ||
                  (REASON_REQUIRED_STAGES.has(pendingTransition.targetDbStage) && transitionReason.trim().length < 3)
                }
                className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
              >
                {isSubmittingTransition ? 'Saving...' : 'Confirm Stage Move'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── INDEPENDENT APPLICATION STAGE HISTORY MODAL ── */}
      {timelineApp && (
        <div className="fixed inset-0 z-[350] flex items-center justify-center bg-slate-950/60 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl border border-slate-200 max-h-[85vh] flex flex-col">
            <div className="flex items-start justify-between border-b border-slate-100 pb-3 mb-4">
              <div>
                <h3 className="text-base font-extrabold text-slate-900">
                  Stage History — {timelineApp.candidateName}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {timelineApp.applicationCode} • {timelineApp.jobTitle} ({timelineApp.clientName})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setTimelineApp(null)}
                className="text-slate-400 hover:text-slate-800 text-xl px-2 cursor-pointer"
              >
                ×
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-1">
              {loadingTimeline ? (
                <div className="py-8 text-center text-xs text-slate-500">Loading independent application timeline...</div>
              ) : timelineEvents.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">No stage transitions recorded yet.</div>
              ) : (
                timelineEvents.map((ev) => (
                  <div key={ev.id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-extrabold text-slate-900">{ev.title}</span>
                      <span className="text-[10px] font-mono text-slate-500">
                        {new Date(ev.createdAt).toLocaleString('en-GB')}
                      </span>
                    </div>
                    {(ev.fromLabel || ev.toLabel) && (
                      <div className="text-[11px] font-semibold text-slate-700">
                        {ev.fromLabel || 'Start'} → {ev.toLabel || 'Current'}
                      </div>
                    )}
                    {ev.description && <p className="text-[11px] text-slate-600">{ev.description}</p>}
                    <div className="text-[10px] text-slate-500">
                      Changed by: <strong>{ev.actorName}</strong>
                      {ev.actorRole ? ` (${ev.actorRole})` : ''}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="pt-4 mt-4 border-t border-slate-100 flex justify-between items-center">
              <Link
                href={`/applications/${timelineApp.id}`}
                className="text-xs font-bold text-[#3563E9] hover:underline"
              >
                Open Full Application Page →
              </Link>
              <button
                type="button"
                onClick={() => setTimelineApp(null)}
                className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      <Footer />
    </div>
  );
}
