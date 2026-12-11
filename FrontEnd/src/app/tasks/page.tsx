'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';

type TaskStatus = 'OPEN' | 'IN_PROGRESS' | 'BLOCKED' | 'COMPLETED' | 'CANCELLED';
type TaskPriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

interface TaskRecord {
  id: string;
  taskCode?: string | null;
  title: string;
  description?: string | null;
  taskType: string;
  priority: TaskPriority;
  status: TaskStatus;
  dueAt?: string | null;
  completedAt?: string | null;
  completionNotes?: string | null;
  triggerType?: string | null;
  triggerKey?: string | null;
  isAutoTriggered?: boolean;
  reminderEnabled: boolean;
  reminderAt?: string | null;
  reminderOffsetHours?: number | null;
  reminderChannel?: string | null;
  isOverdue?: boolean;
  overdueHours?: number;
  daysOverdue?: number;
  isDueToday?: boolean;
  isReminderDue?: boolean;
  jobId?: string | null;
  candidateId?: string | null;
  applicationId?: string | null;
  clientId?: string | null;
  assignedToId?: string | null;
  candidate?: {
    id: string;
    candidateCode?: string | null;
    name: string;
    email?: string | null;
    user?: { id: string; name?: string | null; email: string; role?: string } | null;
  } | null;
  job?: { id: string; jobCode?: string | null; position: string; client?: string | null } | null;
  application?: {
    id: string;
    applicationCode?: string | null;
    currentStage?: string | null;
    assignedRecruiterId?: string | null;
    assignedRecruiter?: { id: string; name?: string | null; email: string; role?: string } | null;
  } | null;
  client?: { id: string; clientCode?: string | null; name: string } | null;
  assignedTo?: { id: string; name?: string | null; email: string; role?: string } | null;
  createdBy?: { id: string; name?: string | null; email: string; role?: string } | null;
  createdAt: string;
  updatedAt: string;
}

interface TaskSummary {
  total: number;
  open: number;
  inProgress: number;
  blocked: number;
  completed: number;
  cancelled: number;
  overdue: number;
  dueToday: number;
  dueReminders: number;
  autoTriggered: number;
}

interface TeamWorkloadItem {
  userId: string;
  name: string;
  email: string;
  role: string;
  total: number;
  open: number;
  inProgress: number;
  overdue: number;
  completed: number;
}

interface TaskReminderSettings {
  enableAutoTriggers: boolean;
  defaultReminderOffsetHours: number;
  defaultReminderChannel: 'IN_APP' | 'EMAIL' | 'BOTH';
  shortlistedDueHours: number;
  submittedDueHours: number;
  clientFeedbackPendingHours: number;
  selectedDueHours: number;
  offerAcceptedDueHours: number;
  joiningApproachingDays: number;
  autoShortlisted: boolean;
  autoSubmitted: boolean;
  autoFeedbackPending: boolean;
  autoSelected: boolean;
  autoOfferAccepted: boolean;
  autoJoiningApproaching: boolean;
}

const DEFAULT_SETTINGS: TaskReminderSettings = {
  enableAutoTriggers: true,
  defaultReminderOffsetHours: 24,
  defaultReminderChannel: 'IN_APP',
  shortlistedDueHours: 24,
  submittedDueHours: 48,
  clientFeedbackPendingHours: 48,
  selectedDueHours: 24,
  offerAcceptedDueHours: 24,
  joiningApproachingDays: 3,
  autoShortlisted: true,
  autoSubmitted: true,
  autoFeedbackPending: true,
  autoSelected: true,
  autoOfferAccepted: true,
  autoJoiningApproaching: true,
};

const TASK_TYPE_LABELS: Record<string, string> = {
  FOLLOW_UP: 'General Follow-up',
  CLIENT_FOLLOW_UP: 'Client Follow-up',
  FEEDBACK_CHECK: 'Client Feedback Check',
  INTERVIEW_PREP: 'Interview Prep',
  OFFER_FOLLOW_UP: 'Offer Follow-up',
  JOINING_CHECK_IN: 'Joining Check-in',
  CANDIDATE_CALL: 'Candidate Call',
  SCREENING_REVIEW: 'Screening Review',
  ONBOARDING: 'Onboarding & BGV',
  CUSTOM: 'Custom',
};

const TRIGGER_LABELS: Record<string, string> = {
  MANUAL: 'Manual',
  CANDIDATE_SHORTLISTED: 'Auto: Shortlisted',
  CANDIDATE_SUBMITTED: 'Auto: Submitted to Client',
  CLIENT_FEEDBACK_PENDING: 'Auto: Feedback Pending',
  CANDIDATE_SELECTED: 'Auto: Candidate Selected',
  OFFER_ACCEPTED: 'Auto: Offer Accepted',
  JOINING_APPROACHING: 'Auto: Joining Approaching',
};

const PRIORITY_STYLES: Record<TaskPriority, string> = {
  URGENT: 'bg-rose-50 text-rose-700 border-rose-200',
  HIGH: 'bg-orange-50 text-orange-700 border-orange-200',
  MEDIUM: 'bg-blue-50 text-blue-700 border-blue-200',
  LOW: 'bg-slate-100 text-slate-600 border-slate-200',
};

const STATUS_STYLES: Record<TaskStatus, string> = {
  OPEN: 'bg-slate-100 text-slate-800 border-slate-200',
  IN_PROGRESS: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  BLOCKED: 'bg-amber-50 text-amber-800 border-amber-200',
  COMPLETED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  CANCELLED: 'bg-zinc-100 text-zinc-500 border-zinc-200',
};

function toLocalDateTimeInput(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function TasksPage() {
  const { user, token, isAuthenticated, isLoading: authLoading } = useAuth();

  const [viewMode, setViewMode] = useState<'my' | 'team'>('my');
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [summary, setSummary] = useState<TaskSummary>({
    total: 0,
    open: 0,
    inProgress: 0,
    blocked: 0,
    completed: 0,
    cancelled: 0,
    overdue: 0,
    dueToday: 0,
    dueReminders: 0,
    autoTriggered: 0,
  });
  const [isManager, setIsManager] = useState(false);
  const [teamBreakdown, setTeamBreakdown] = useState<TeamWorkloadItem[]>([]);
  const [taskTypes, setTaskTypes] = useState<string[]>(Object.keys(TASK_TYPE_LABELS));
  const [loading, setLoading] = useState(true);
  const [syncingTriggers, setSyncingTriggers] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ACTIVE');
  const [dueFilter, setDueFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('ALL');
  const [priorityFilter, setPriorityFilter] = useState('ALL');
  const [triggerFilter, setTriggerFilter] = useState('ALL');
  const [ownerFilter, setOwnerFilter] = useState('ALL');

  // Lookups
  const [lookups, setLookups] = useState<{
    users: Array<{ id: string; name?: string | null; email: string; role: string }>;
    jobs: Array<{ id: string; jobCode?: string | null; position: string; client?: string | null; clientId?: string | null }>;
    candidates: Array<{
      id: string;
      candidateCode?: string | null;
      name: string;
      email?: string | null;
      created_by?: string | null;
      user?: { id: string; name?: string | null; email: string; role?: string } | null;
    }>;
    applications: Array<{
      id: string;
      applicationCode?: string | null;
      currentStage?: string | null;
      candidate_id: string;
      job_id: string;
      assignedRecruiterId?: string | null;
      assignedRecruiter?: { id: string; name?: string | null; email: string; role?: string } | null;
      candidate?: {
        id: string;
        name: string;
        user?: { id: string; name?: string | null; email: string; role?: string } | null;
      } | null;
      job?: { id: string; position: string; client?: string | null } | null;
    }>;
    clients: Array<{ id: string; clientCode?: string | null; name: string }>;
  }>({ users: [], jobs: [], candidates: [], applications: [], clients: [] });

  // Create / Edit Task Modal
  const [taskModalOpen, setTaskModalOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<TaskRecord | null>(null);
  const [savingTask, setSavingTask] = useState(false);
  const [fTitle, setFTitle] = useState('');
  const [fDescription, setFDescription] = useState('');
  const [fTaskType, setFTaskType] = useState('FOLLOW_UP');
  const [fPriority, setFPriority] = useState<TaskPriority>('MEDIUM');
  const [fStatus, setFStatus] = useState<TaskStatus>('OPEN');
  const [fAssignedToId, setFAssignedToId] = useState('');
  const [fDueAt, setFDueAt] = useState('');
  const [fReminderEnabled, setFReminderEnabled] = useState(true);
  const [fReminderOffsetHours, setFReminderOffsetHours] = useState('24');
  const [fReminderChannel, setFReminderChannel] = useState<'IN_APP' | 'EMAIL' | 'BOTH'>('IN_APP');
  const [fApplicationId, setFApplicationId] = useState('');
  const [fCandidateId, setFCandidateId] = useState('');
  const [fJobId, setFJobId] = useState('');
  const [fClientId, setFClientId] = useState('');
  const [fCompletionNotes, setFCompletionNotes] = useState('');

  // Quick Complete Modal
  const [completeTarget, setCompleteTarget] = useState<TaskRecord | null>(null);
  const [completeNotesInput, setCompleteNotesInput] = useState('');
  const [completingTask, setCompletingTask] = useState(false);

  // Settings Modal
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<TaskReminderSettings>(DEFAULT_SETTINGS);
  const [savingSettings, setSavingSettings] = useState(false);

  const [toast, setToast] = useState<string | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  }, []);

  const authHeadersToken = useCallback(
    () => token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null),
    [token]
  );

  // Sync URL query params if opened from notification bell or entity link
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sp = new URLSearchParams(window.location.search);
    const df = sp.get('dueFilter');
    if (df && ['overdue', 'today', 'upcoming', 'completed', 'all'].includes(df)) {
      setDueFilter(df);
      if (df === 'overdue' || df === 'completed') {
        setStatusFilter(df === 'completed' ? 'COMPLETED' : 'ACTIVE');
      }
    }
    if (sp.get('view') === 'team') setViewMode('team');
    if (sp.get('create') === '1') {
      setEditingTask(null);
      setFTitle('');
      setFDescription('');
      setFTaskType('FOLLOW_UP');
      setFPriority('MEDIUM');
      setFStatus('OPEN');
      setFApplicationId(sp.get('applicationId') || '');
      setFCandidateId(sp.get('candidateId') || '');
      setFJobId(sp.get('jobId') || '');
      setFClientId(sp.get('clientId') || '');
      setFDueAt(toLocalDateTimeInput(new Date(Date.now() + 24 * 3_600_000).toISOString()));
      setFReminderEnabled(true);
      setFReminderOffsetHours('24');
      setFCompletionNotes('');
      setTaskModalOpen(true);
    }
  }, []);

  const loadTasks = useCallback(
    async (explicitView?: 'my' | 'team', forceSync = false) => {
      const tk = authHeadersToken();
      if (!tk) {
        setLoading(false);
        return;
      }
      setLoading(true);
      try {
        const qs = new URLSearchParams();
        qs.set('view', explicitView || viewMode);
        if (statusFilter !== 'ALL') qs.set('status', statusFilter);
        if (dueFilter !== 'all') qs.set('dueFilter', dueFilter);
        if (typeFilter !== 'ALL') qs.set('taskType', typeFilter);
        if (priorityFilter !== 'ALL') qs.set('priority', priorityFilter);
        if (triggerFilter !== 'ALL') qs.set('triggerType', triggerFilter);
        if ((explicitView || viewMode) === 'team' && ownerFilter !== 'ALL') qs.set('assignedToId', ownerFilter);
        if (search.trim()) qs.set('search', search.trim());
        if (forceSync) qs.set('sync', '1');

        const res = await fetchApi<any>(`/api/tasks?${qs.toString()}`, { cache: 'no-store' }, tk);
        setTasks(Array.isArray(res?.tasks) ? res.tasks : []);
        if (res?.summary) setSummary(res.summary);
        setIsManager(Boolean(res?.isManager));
        if (Array.isArray(res?.teamBreakdown)) setTeamBreakdown(res.teamBreakdown);
        if (Array.isArray(res?.taskTypes) && res.taskTypes.length > 0) setTaskTypes(res.taskTypes);
      } catch (err: any) {
        showToast(err?.message || 'Failed to load tasks');
      } finally {
        setLoading(false);
      }
    },
    [authHeadersToken, viewMode, statusFilter, dueFilter, typeFilter, priorityFilter, triggerFilter, ownerFilter, search, showToast]
  );

  const loadLookupsAndSettings = useCallback(async () => {
    const tk = authHeadersToken();
    if (!tk) return;
    try {
      const [lk, st] = await Promise.all([
        fetchApi<any>('/api/tasks/lookups', { cache: 'no-store' }, tk),
        fetchApi<any>('/api/tasks/settings', { cache: 'no-store' }, tk),
      ]);
      if (lk?.success) {
        setLookups({
          users: lk.users || [],
          jobs: lk.jobs || [],
          candidates: lk.candidates || [],
          applications: lk.applications || [],
          clients: lk.clients || [],
        });
        setIsManager(Boolean(lk.isManager));
      }
      if (st?.settings) {
        setSettings({ ...DEFAULT_SETTINGS, ...st.settings });
      }
    } catch {
      // Non-fatal
    }
  }, [authHeadersToken]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      loadTasks();
      loadLookupsAndSettings();
    } else if (!authLoading && !isAuthenticated) {
      setLoading(false);
    }
  }, [authLoading, isAuthenticated, loadTasks, loadLookupsAndSettings]);

  const openCreateModal = () => {
    setEditingTask(null);
    setFTitle('');
    setFDescription('');
    setFTaskType('FOLLOW_UP');
    setFPriority('MEDIUM');
    setFStatus('OPEN');
    setFAssignedToId(user?.id || '');
    setFDueAt(toLocalDateTimeInput(new Date(Date.now() + 24 * 3_600_000).toISOString()));
    setFReminderEnabled(true);
    setFReminderOffsetHours(String(settings.defaultReminderOffsetHours ?? 24));
    setFReminderChannel(settings.defaultReminderChannel || 'IN_APP');
    setFApplicationId('');
    setFCandidateId('');
    setFJobId('');
    setFClientId('');
    setFCompletionNotes('');
    setTaskModalOpen(true);
  };

  const openEditModal = (task: TaskRecord) => {
    setEditingTask(task);
    setFTitle(task.title);
    setFDescription(task.description || '');
    setFTaskType(task.taskType || 'FOLLOW_UP');
    setFPriority(task.priority);
    setFStatus(task.status);
    setFAssignedToId(task.assignedToId || '');
    setFDueAt(toLocalDateTimeInput(task.dueAt));
    setFReminderEnabled(Boolean(task.reminderEnabled));
    setFReminderOffsetHours(String(task.reminderOffsetHours ?? settings.defaultReminderOffsetHours ?? 24));
    setFReminderChannel((task.reminderChannel as any) || settings.defaultReminderChannel || 'IN_APP');
    setFApplicationId(task.applicationId || '');
    setFCandidateId(task.candidateId || '');
    setFJobId(task.jobId || '');
    setFClientId(task.clientId || '');
    setFCompletionNotes(task.completionNotes || '');
    setTaskModalOpen(true);
  };

  const handleApplicationSelect = (appIdVal: string) => {
    setFApplicationId(appIdVal);
    if (!appIdVal) return;
    const found = lookups.applications.find((a) => a.id === appIdVal);
    if (found) {
      if (found.candidate_id) setFCandidateId(found.candidate_id);
      if (found.job_id) {
        setFJobId(found.job_id);
        const jobMatch = lookups.jobs.find((j) => j.id === found.job_id);
        if (jobMatch?.clientId) setFClientId(jobMatch.clientId);
      }
      if (!editingTask && isManager) {
        const candRecruiterId =
          found.assignedRecruiter?.id ||
          found.assignedRecruiterId ||
          found.candidate?.user?.id;
        if (candRecruiterId) {
          setFAssignedToId(candRecruiterId);
        }
      }
    }
  };

  const handleCandidateSelect = (candIdVal: string) => {
    setFCandidateId(candIdVal);
    if (!candIdVal || editingTask || !isManager) return;
    const candMatch = lookups.candidates.find((c) => c.id === candIdVal);
    const appMatch = lookups.applications.find((a) => a.candidate_id === candIdVal);
    const preferredAssigneeId =
      appMatch?.assignedRecruiter?.id ||
      appMatch?.assignedRecruiterId ||
      candMatch?.user?.id;
    if (preferredAssigneeId) {
      setFAssignedToId(preferredAssigneeId);
    }
  };

  const selectedAssigneeUser = useMemo(
    () => lookups.users.find((u) => u.id === fAssignedToId) || null,
    [lookups.users, fAssignedToId]
  );

  const candidateFollowupAssignee = useMemo(() => {
    const appMatch = fApplicationId
      ? lookups.applications.find((a) => a.id === fApplicationId)
      : fCandidateId
        ? lookups.applications.find((a) => a.candidate_id === fCandidateId)
        : undefined;
    const candMatch = fCandidateId ? lookups.candidates.find((c) => c.id === fCandidateId) : undefined;
    const rec = appMatch?.assignedRecruiter || appMatch?.candidate?.user || candMatch?.user || null;
    if (!rec) return null;
    return {
      id: rec.id,
      name: rec.name || rec.email,
      email: rec.email,
      role: rec.role || 'RECRUITER',
    };
  }, [fApplicationId, fCandidateId, lookups.applications, lookups.candidates]);

  const handleSaveTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const tk = authHeadersToken();
    if (!tk) return;
    setSavingTask(true);
    try {
      const payload = {
        title: fTitle.trim(),
        description: fDescription.trim() || null,
        taskType: fTaskType,
        priority: fPriority,
        status: fStatus,
        assignedToId: fAssignedToId || null,
        dueAt: fDueAt ? new Date(fDueAt).toISOString() : null,
        reminderEnabled: fReminderEnabled,
        reminderOffsetHours: Number(fReminderOffsetHours || 24),
        reminderChannel: fReminderChannel,
        applicationId: fApplicationId || null,
        candidateId: fCandidateId || null,
        jobId: fJobId || null,
        clientId: fClientId || null,
        completionNotes: fCompletionNotes.trim() || null,
      };

      if (editingTask) {
        await fetchApi(
          `/api/tasks/${encodeURIComponent(editingTask.id)}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
          tk
        );
        showToast('Task updated');
      } else {
        await fetchApi(
          '/api/tasks',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
          tk
        );
        showToast('Task created');
      }
      setTaskModalOpen(false);
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('tasknera:tasks-updated'));
      await loadTasks();
    } catch (err: any) {
      showToast(err?.message || 'Could not save task');
    } finally {
      setSavingTask(false);
    }
  };

  const handleQuickStatusChange = async (task: TaskRecord, nextStatus: TaskStatus) => {
    if (nextStatus === 'COMPLETED') {
      setCompleteTarget(task);
      setCompleteNotesInput(task.completionNotes || '');
      return;
    }
    const tk = authHeadersToken();
    if (!tk) return;
    try {
      await fetchApi(
        `/api/tasks/${encodeURIComponent(task.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus }),
        },
        tk
      );
      showToast(`Status updated to ${nextStatus.replace(/_/g, ' ')}`);
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('tasknera:tasks-updated'));
      await loadTasks();
    } catch (err: any) {
      showToast(err?.message || 'Failed to update status');
    }
  };

  const handleConfirmComplete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!completeTarget) return;
    const tk = authHeadersToken();
    if (!tk) return;
    setCompletingTask(true);
    try {
      await fetchApi(
        `/api/tasks/${encodeURIComponent(completeTarget.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            status: 'COMPLETED',
            completionNotes: completeNotesInput.trim() || null,
          }),
        },
        tk
      );
      setCompleteTarget(null);
      setCompleteNotesInput('');
      showToast('Task marked as Completed');
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('tasknera:tasks-updated'));
      await loadTasks();
    } catch (err: any) {
      showToast(err?.message || 'Could not complete task');
    } finally {
      setCompletingTask(false);
    }
  };

  const handleDeleteTask = async (task: TaskRecord) => {
    if (!window.confirm(`Delete task "${task.title}"?`)) return;
    const tk = authHeadersToken();
    if (!tk) return;
    try {
      await fetchApi(`/api/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE' }, tk);
      showToast('Task deleted');
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('tasknera:tasks-updated'));
      await loadTasks();
    } catch (err: any) {
      showToast(err?.message || 'Could not delete task');
    }
  };

  const handleSyncTriggers = async () => {
    const tk = authHeadersToken();
    if (!tk) return;
    setSyncingTriggers(true);
    try {
      const res = await fetchApi<{ feedbackTasksCreated?: number; joiningTasksCreated?: number }>(
        '/api/tasks/sync-triggers',
        { method: 'POST' },
        tk
      );
      const totalCreated = (res?.feedbackTasksCreated || 0) + (res?.joiningTasksCreated || 0);
      showToast(
        totalCreated > 0
          ? `Triggered ${totalCreated} new follow-up task(s) (feedback: ${res?.feedbackTasksCreated || 0}, joining: ${res?.joiningTasksCreated || 0})`
          : 'All automatic triggers are up to date — no duplicates created.'
      );
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('tasknera:tasks-updated'));
      await loadTasks();
    } catch (err: any) {
      showToast(err?.message || 'Could not run trigger sync');
    } finally {
      setSyncingTriggers(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const tk = authHeadersToken();
    if (!tk) return;
    setSavingSettings(true);
    try {
      const res = await fetchApi<{ settings?: TaskReminderSettings }>(
        '/api/tasks/settings',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings),
        },
        tk
      );
      if (res?.settings) setSettings(res.settings);
      setSettingsOpen(false);
      showToast('Reminder & automatic trigger settings saved');
    } catch (err: any) {
      showToast(err?.message || 'Could not save settings');
    } finally {
      setSavingSettings(false);
    }
  };

  const overdueTasksList = useMemo(() => tasks.filter((t) => t.isOverdue), [tasks]);

  return (
    <div className="min-h-screen bg-[#F5F7FA] flex flex-col font-sans text-slate-900">
      <Header />

      {toast && (
        <div className="fixed bottom-6 right-6 z-[400] px-4 py-3 rounded-2xl bg-slate-900 text-white text-xs font-bold shadow-xl border border-slate-700">
          {toast}
        </div>
      )}

      <main className="flex-1 max-w-[1550px] w-full mx-auto px-4 sm:px-6 lg:px-8 pt-24 pb-16 space-y-6">
        {/* Header & Mode Switcher */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-2xl sm:text-3xl font-black text-[#101828] tracking-tight">
                {viewMode === 'team' && isManager ? 'Team Tasks & Follow-ups' : 'My Tasks & Follow-ups'}
              </h1>
              {summary.overdue > 0 && (
                <span className="px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-200 text-xs font-extrabold">
                  {summary.overdue} Overdue
                </span>
              )}
            </div>
            <p className="text-xs sm:text-sm text-slate-500 mt-1">
              {viewMode === 'team' && isManager
                ? 'Manager overview across all team recruiters, automatic stage follow-ups, and overdue alerts.'
                : 'Personal action queue combining manual tasks and automatic follow-ups from shortlisted, client-submitted, feedback, offer, and joining milestones.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isManager && (
              <div className="inline-flex rounded-xl bg-white border border-slate-200 p-1 shadow-2xs">
                <button
                  type="button"
                  onClick={() => {
                    setViewMode('my');
                    setOwnerFilter('ALL');
                  }}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-all ${
                    viewMode === 'my' ? 'bg-[#101828] text-white' : 'text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  My Tasks
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('team')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-all ${
                    viewMode === 'team' ? 'bg-[#3563E9] text-white' : 'text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  Team Tasks (Manager)
                </button>
              </div>
            )}

            <button
              type="button"
              disabled={syncingTriggers}
              onClick={handleSyncTriggers}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer disabled:opacity-50"
              title="Run feedback-pending & joining-approaching checks without creating duplicates"
            >
              {syncingTriggers ? 'Syncing Triggers...' : '↻ Check Auto-Triggers'}
            </button>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
            >
              ⚙ Reminders
            </button>

            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-extrabold shadow-xs cursor-pointer"
            >
              + Create Task
            </button>
          </div>
        </div>

        {/* Overdue Alert Banner */}
        {overdueTasksList.length > 0 && dueFilter !== 'overdue' && (
          <div className="rounded-2xl bg-rose-50 border border-rose-200 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-xs text-rose-900">
              <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-rose-600 text-white font-black text-[11px]">
                !
              </span>
              <span>
                <strong>{overdueTasksList.length} overdue follow-up task(s)</strong> require immediate attention.
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setStatusFilter('ACTIVE');
                setDueFilter('overdue');
              }}
              className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
            >
              Focus Overdue Tasks →
            </button>
          </div>
        )}

        {/* KPI Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {[
            { label: 'Total Shown Scope', value: summary.total, tone: 'text-slate-900', onClick: () => { setStatusFilter('ALL'); setDueFilter('all'); } },
            { label: 'Overdue Tasks', value: summary.overdue, tone: 'text-rose-600', highlight: summary.overdue > 0, onClick: () => { setStatusFilter('ACTIVE'); setDueFilter('overdue'); } },
            { label: 'Due Today', value: summary.dueToday, tone: 'text-amber-600', onClick: () => { setStatusFilter('ACTIVE'); setDueFilter('today'); } },
            { label: 'Open / In Progress', value: summary.open + summary.inProgress + summary.blocked, tone: 'text-[#3563E9]', onClick: () => { setStatusFilter('ACTIVE'); setDueFilter('all'); } },
            { label: 'Auto-Triggered', value: summary.autoTriggered, tone: 'text-indigo-700', onClick: () => { setStatusFilter('ALL'); setTriggerFilter('AUTO'); } },
            { label: 'Completed', value: summary.completed, tone: 'text-emerald-700', onClick: () => { setStatusFilter('COMPLETED'); setDueFilter('all'); } },
          ].map((k) => (
            <button
              key={k.label}
              type="button"
              onClick={k.onClick}
              className={`text-left rounded-2xl border p-4 shadow-2xs transition-all cursor-pointer ${
                k.highlight
                  ? 'bg-rose-50/60 border-rose-200 hover:border-rose-400'
                  : 'bg-white border-slate-200/90 hover:border-[#3563E9]'
              }`}
            >
              <div className={`text-2xl font-black ${k.tone}`}>{k.value}</div>
              <div className="text-[11px] font-bold text-slate-500 mt-0.5">{k.label}</div>
            </button>
          ))}
        </div>

        {/* Manager Team Workload Panel */}
        {viewMode === 'team' && isManager && teamBreakdown.length > 0 && (
          <div className="bg-white border border-slate-200/90 rounded-2xl p-4 shadow-2xs space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-extrabold uppercase tracking-wider text-slate-600">
                Team Member Workload &amp; Overdue Monitor
              </h2>
              {ownerFilter !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => setOwnerFilter('ALL')}
                  className="text-xs font-bold text-[#3563E9] hover:underline cursor-pointer"
                >
                  Show All Team Members
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {teamBreakdown.map((m) => (
                <button
                  key={m.userId}
                  type="button"
                  onClick={() => setOwnerFilter(ownerFilter === m.userId ? 'ALL' : m.userId)}
                  className={`text-left rounded-xl border p-3 transition-all cursor-pointer ${
                    ownerFilter === m.userId
                      ? 'bg-[#EFF4FF] border-[#3563E9] ring-1 ring-[#3563E9]'
                      : 'bg-slate-50/60 border-slate-200 hover:bg-slate-100/70'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-extrabold text-slate-900 truncate">{m.name}</span>
                    {m.overdue > 0 && (
                      <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 text-[10px] font-extrabold shrink-0">
                        {m.overdue} overdue
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] text-slate-500 truncate">{m.email || m.role}</div>
                  <div className="flex items-center gap-3 mt-2 text-[11px] font-semibold text-slate-600">
                    <span>Active: {m.open + m.inProgress}</span>
                    <span>Done: {m.completed}</span>
                    <span>Total: {m.total}</span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Filters Toolbar */}
        <div className="bg-white border border-slate-200/90 rounded-2xl p-4 shadow-2xs grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search task, candidate, job, client..."
            className="lg:col-span-2 px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs outline-none focus:border-[#3563E9]"
          />

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700"
          >
            <option value="ACTIVE">Active (Open / In Progress / Blocked)</option>
            <option value="ALL">All Statuses</option>
            <option value="OVERDUE">Overdue Only</option>
            <option value="OPEN">Open</option>
            <option value="IN_PROGRESS">In Progress</option>
            <option value="BLOCKED">Blocked</option>
            <option value="COMPLETED">Completed</option>
            <option value="CANCELLED">Cancelled</option>
          </select>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700"
          >
            <option value="ALL">All Task Types</option>
            {taskTypes.map((tp) => (
              <option key={tp} value={tp}>
                {TASK_TYPE_LABELS[tp] || tp.replace(/_/g, ' ')}
              </option>
            ))}
          </select>

          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700"
          >
            <option value="ALL">All Priorities</option>
            <option value="URGENT">Urgent</option>
            <option value="HIGH">High</option>
            <option value="MEDIUM">Medium</option>
            <option value="LOW">Low</option>
          </select>

          <select
            value={triggerFilter}
            onChange={(e) => setTriggerFilter(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700"
          >
            <option value="ALL">All Triggers (Manual + Auto)</option>
            <option value="MANUAL">Manual Only</option>
            <option value="AUTO">All Automatic Triggers</option>
            <option value="CANDIDATE_SHORTLISTED">Candidate Shortlisted</option>
            <option value="CANDIDATE_SUBMITTED">Submitted to Client</option>
            <option value="CLIENT_FEEDBACK_PENDING">Client Feedback Pending</option>
            <option value="CANDIDATE_SELECTED">Candidate Selected</option>
            <option value="OFFER_ACCEPTED">Offer Accepted</option>
            <option value="JOINING_APPROACHING">Joining Date Approaching</option>
          </select>
        </div>

        {/* Task List */}
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center text-xs text-slate-500">
            Loading tasks and syncing automatic follow-up triggers...
          </div>
        ) : tasks.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center space-y-3">
            <p className="text-sm font-bold text-slate-800">No tasks match the selected filters</p>
            <p className="text-xs text-slate-500">
              Create a task manually or advance candidates in the pipeline to trigger automated follow-ups.
            </p>
            <div className="flex justify-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('ALL');
                  setDueFilter('all');
                  setTypeFilter('ALL');
                  setPriorityFilter('ALL');
                  setTriggerFilter('ALL');
                  setSearch('');
                }}
                className="px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer"
              >
                Reset Filters
              </button>
              <button
                type="button"
                onClick={openCreateModal}
                className="px-4 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold cursor-pointer"
              >
                + Create Task
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {tasks.map((task) => (
              <div
                key={task.id}
                className={`rounded-2xl bg-white border p-5 shadow-2xs transition-all ${
                  task.isOverdue
                    ? 'border-rose-300 ring-1 ring-rose-100'
                    : task.isReminderDue || task.isDueToday
                    ? 'border-amber-200'
                    : 'border-slate-200/90'
                }`}
              >
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                  <div className="space-y-2 min-w-0 flex-1">
                    {/* Badges Row */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {task.taskCode && (
                        <span className="font-mono text-[10px] font-bold px-2 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                          {task.taskCode}
                        </span>
                      )}
                      <span className={`px-2 py-0.5 rounded-full border text-[10px] font-extrabold ${PRIORITY_STYLES[task.priority]}`}>
                        {task.priority}
                      </span>
                      <span className={`px-2 py-0.5 rounded-full border text-[10px] font-extrabold ${STATUS_STYLES[task.status]}`}>
                        {task.status.replace(/_/g, ' ')}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 text-[10px] font-bold">
                        {TASK_TYPE_LABELS[task.taskType] || task.taskType.replace(/_/g, ' ')}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          task.isAutoTriggered
                            ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                            : 'bg-slate-50 text-slate-500 border-slate-200'
                        }`}
                      >
                        {TRIGGER_LABELS[task.triggerType || 'MANUAL'] || task.triggerType}
                      </span>
                      {task.isOverdue && (
                        <span className="px-2 py-0.5 rounded-full bg-rose-600 text-white text-[10px] font-black">
                          OVERDUE ({task.daysOverdue}d)
                        </span>
                      )}
                      {!task.isOverdue && task.isDueToday && (
                        <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 text-[10px] font-extrabold">
                          DUE TODAY
                        </span>
                      )}
                      {!task.isOverdue && task.isReminderDue && (
                        <span className="px-2 py-0.5 rounded-full bg-purple-50 text-purple-700 border border-purple-200 text-[10px] font-bold">
                          🔔 Reminder Due
                        </span>
                      )}
                    </div>

                    {/* Title & Description */}
                    <h3 className={`text-sm sm:text-base font-extrabold ${task.status === 'COMPLETED' ? 'line-through text-slate-400' : 'text-slate-900'}`}>
                      {task.title}
                    </h3>
                    {task.description && (
                      <p className="text-xs text-slate-600 leading-relaxed">{task.description}</p>
                    )}

                    {/* Linked Candidate / Job / Application / Client Pills */}
                    {(task.application || task.candidate || task.job || task.client) && (
                      <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px]">
                        {task.application && (
                          <Link
                            href={`/applications/${task.application.id}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-[#3563E9] font-bold border border-blue-200"
                          >
                            <span>App: {task.application.applicationCode || task.application.id.slice(0, 8)}</span>
                            {task.application.currentStage && (
                              <span className="text-[10px] opacity-80">({task.application.currentStage.replace(/_/g, ' ')})</span>
                            )}
                          </Link>
                        )}
                        {task.candidate && (
                          <Link
                            href={`/candidates/${task.candidate.id}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 font-bold border border-emerald-200"
                          >
                            Candidate: {task.candidate.name}
                          </Link>
                        )}
                        {task.job && (
                          <Link
                            href={`/jobs/${task.job.id}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold border border-slate-200"
                          >
                            Job: {task.job.position}
                          </Link>
                        )}
                        {task.client && (
                          <Link
                            href={`/clients/${task.client.id}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-800 font-bold border border-purple-200"
                          >
                            Client: {task.client.name}
                          </Link>
                        )}
                      </div>
                    )}

                    {/* Metadata & Follow-up Assignee Card */}
                    <div className="mt-2 rounded-xl bg-slate-50/90 border border-slate-200/80 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-[11px]">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                        <span className="inline-flex items-center gap-1.5 text-slate-600">
                          <span className="w-5 h-5 rounded-full bg-[#3563E9] text-white text-[10px] font-black flex items-center justify-center shrink-0">
                            {(task.assignedTo?.name || task.assignedTo?.email || 'U').charAt(0).toUpperCase()}
                          </span>
                          <span>
                            Follow-up Assignee:{' '}
                            <strong className="text-slate-900">
                              {task.assignedTo?.name || task.assignedTo?.email || 'Unassigned'}
                            </strong>
                            {task.assignedTo?.role && (
                              <span className="ml-1 text-[10px] font-semibold text-slate-500">
                                ({task.assignedTo.role})
                              </span>
                            )}
                          </span>
                        </span>

                        {(task.application?.assignedRecruiter || task.candidate?.user) && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-600">
                            Candidate Assignee:{' '}
                            <strong className="text-slate-900">
                              {task.application?.assignedRecruiter?.name ||
                                task.application?.assignedRecruiter?.email ||
                                task.candidate?.user?.name ||
                                task.candidate?.user?.email}
                            </strong>
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-500">
                        <span>
                          Due:{' '}
                          <strong className={task.isOverdue ? 'text-rose-600' : 'text-slate-800'}>
                            {task.dueAt ? new Date(task.dueAt).toLocaleString() : 'No due date'}
                          </strong>
                        </span>
                        <span>
                          Reminder:{' '}
                          <strong className="text-slate-700">
                            {task.reminderEnabled && task.reminderAt
                              ? `${new Date(task.reminderAt).toLocaleString()} (${task.reminderChannel || 'IN_APP'})`
                              : 'Off'}
                          </strong>
                        </span>
                        {task.completedAt && (
                          <span className="text-emerald-700 font-semibold">
                            Completed {new Date(task.completedAt).toLocaleString()}
                          </span>
                        )}
                      </div>
                    </div>

                    {task.completionNotes && (
                      <div className="mt-2 rounded-xl bg-emerald-50/70 border border-emerald-200 px-3 py-2 text-xs text-emerald-900">
                        <strong className="text-[10px] uppercase tracking-wider block text-emerald-700">Completion Notes</strong>
                        {task.completionNotes}
                      </div>
                    )}
                  </div>

                  {/* Quick Actions */}
                  <div className="flex flex-wrap lg:flex-col items-stretch gap-2 shrink-0 lg:w-48">
                    <select
                      value={task.status}
                      onChange={(e) => handleQuickStatusChange(task, e.target.value as TaskStatus)}
                      className="px-3 py-1.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold text-slate-800 cursor-pointer"
                    >
                      <option value="OPEN">Open</option>
                      <option value="IN_PROGRESS">In Progress</option>
                      <option value="BLOCKED">Blocked</option>
                      <option value="COMPLETED">Completed</option>
                      <option value="CANCELLED">Cancelled</option>
                    </select>

                    {task.status !== 'COMPLETED' && (
                      <button
                        type="button"
                        onClick={() => handleQuickStatusChange(task, 'COMPLETED')}
                        className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
                      >
                        ✓ Complete &amp; Note
                      </button>
                    )}

                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => openEditModal(task)}
                        className="flex-1 px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700 cursor-pointer"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteTask(task)}
                        className="px-3 py-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-xs font-bold text-rose-700 cursor-pointer"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </main>

      {/* CREATE / EDIT TASK MODAL */}
      {taskModalOpen && (
        <div
          className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !savingTask) setTaskModalOpen(false);
          }}
        >
          <div className="bg-white border border-[#EAECF0] rounded-3xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-hidden flex flex-col">
            <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/70 px-6 py-4 shrink-0">
              <div>
                <h2 className="text-lg font-black text-[#101828] tracking-tight">
                  {editingTask ? `Edit Follow-up Task ${editingTask.taskCode || ''}` : 'Create Follow-up Task'}
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Configure task details, follow-up assignee, schedule reminder, and candidate linkage.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setTaskModalOpen(false)}
                className="w-8 h-8 rounded-full hover:bg-slate-200/70 text-slate-400 hover:text-slate-700 text-xl font-bold flex items-center justify-center cursor-pointer transition"
              >
                ×
              </button>
            </div>

            <form onSubmit={handleSaveTask} className="overflow-y-auto p-6 space-y-4 text-xs">
              {/* Card 1: Core Task Info */}
              <div className="rounded-2xl border border-slate-200/90 bg-white p-4 space-y-3.5 shadow-2xs">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
                  1. Task Overview
                </div>

                <div>
                  <label className="font-bold text-slate-800 block mb-1">Task Title *</label>
                  <input
                    required
                    type="text"
                    value={fTitle}
                    onChange={(e) => setFTitle(e.target.value)}
                    placeholder="e.g. Follow up with Acme HR for Technical Round feedback"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50/60 focus:bg-white outline-none focus:border-[#3563E9] focus:ring-2 focus:ring-[#3563E9]/15 transition"
                  />
                </div>

                <div>
                  <label className="font-bold text-slate-800 block mb-1">Description / Context</label>
                  <textarea
                    rows={2}
                    value={fDescription}
                    onChange={(e) => setFDescription(e.target.value)}
                    placeholder="Add call points, feedback questions, or onboarding checklist details..."
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50/60 focus:bg-white outline-none focus:border-[#3563E9] focus:ring-2 focus:ring-[#3563E9]/15 transition resize-none"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Task Type</label>
                    <select
                      value={fTaskType}
                      onChange={(e) => setFTaskType(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/60 focus:bg-white font-semibold outline-none focus:border-[#3563E9]"
                    >
                      {taskTypes.map((tp) => (
                        <option key={tp} value={tp}>
                          {TASK_TYPE_LABELS[tp] || tp.replace(/_/g, ' ')}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Priority</label>
                    <select
                      value={fPriority}
                      onChange={(e) => setFPriority(e.target.value as TaskPriority)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/60 focus:bg-white font-semibold outline-none focus:border-[#3563E9]"
                    >
                      <option value="LOW">Low</option>
                      <option value="MEDIUM">Medium</option>
                      <option value="HIGH">High</option>
                      <option value="URGENT">Urgent</option>
                    </select>
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Status</label>
                    <select
                      value={fStatus}
                      onChange={(e) => setFStatus(e.target.value as TaskStatus)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/60 focus:bg-white font-semibold outline-none focus:border-[#3563E9]"
                    >
                      <option value="OPEN">Open</option>
                      <option value="IN_PROGRESS">In Progress</option>
                      <option value="BLOCKED">Blocked</option>
                      <option value="COMPLETED">Completed</option>
                      <option value="CANCELLED">Cancelled</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Card 2: Follow-up Assignment & Due Date */}
              <div className="rounded-2xl border border-slate-200/90 bg-slate-50/60 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
                    2. Follow-up Assignee &amp; Schedule
                  </span>
                  {selectedAssigneeUser && (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#EFF4FF] border border-[#C7D7FE] text-[10px] font-bold text-[#3563E9]">
                      Assigned for Follow-ups: {selectedAssigneeUser.name || selectedAssigneeUser.email}
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">
                      Follow-up Assignee {!isManager && <span className="text-[10px] text-slate-400">(Assigned to you)</span>}
                    </label>
                    <select
                      value={fAssignedToId}
                      disabled={!isManager}
                      onChange={(e) => setFAssignedToId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-semibold disabled:opacity-70 outline-none focus:border-[#3563E9]"
                    >
                      <option value="">Unassigned</option>
                      {lookups.users.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name || u.email} ({u.role})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Due Date &amp; Time</label>
                    <input
                      type="datetime-local"
                      value={fDueAt}
                      onChange={(e) => setFDueAt(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                </div>

                {candidateFollowupAssignee && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white border border-emerald-200 px-3 py-2 text-[11px]">
                    <div className="flex items-center gap-2 text-slate-700">
                      <span className="w-5 h-5 rounded-full bg-emerald-600 text-white text-[10px] font-black flex items-center justify-center shrink-0">
                        {candidateFollowupAssignee.name.charAt(0).toUpperCase()}
                      </span>
                      <span>
                        Candidate Assigned To:{' '}
                        <strong className="text-slate-900">{candidateFollowupAssignee.name}</strong>{' '}
                        <span className="text-slate-400">({candidateFollowupAssignee.role})</span>
                      </span>
                    </div>
                    {isManager && fAssignedToId !== candidateFollowupAssignee.id && (
                      <button
                        type="button"
                        onClick={() => setFAssignedToId(candidateFollowupAssignee.id)}
                        className="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 font-bold text-[10px] cursor-pointer"
                      >
                        Assign Follow-up to {candidateFollowupAssignee.name.split(' ')[0]}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Card 3: Configurable Reminder Box */}
              <div className="rounded-2xl bg-blue-50/40 border border-blue-200/80 p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="flex items-center gap-2 font-bold text-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={fReminderEnabled}
                      onChange={(e) => setFReminderEnabled(e.target.checked)}
                      className="w-4 h-4 rounded accent-[#3563E9]"
                    />
                    <span>Enable Task Reminder</span>
                  </label>
                  {fReminderEnabled && (
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={fReminderOffsetHours}
                        onChange={(e) => setFReminderOffsetHours(e.target.value)}
                        className="min-w-[165px] px-3 py-1.5 rounded-xl border border-slate-200 bg-white text-[11px] font-semibold text-slate-800 outline-none focus:border-[#3563E9]"
                      >
                        <option value="1">1 hour before due</option>
                        <option value="4">4 hours before due</option>
                        <option value="12">12 hours before due</option>
                        <option value="24">24 hours before due</option>
                        <option value="48">48 hours before due</option>
                        <option value="0">At due time</option>
                      </select>
                      <select
                        value={fReminderChannel}
                        onChange={(e) => setFReminderChannel(e.target.value as any)}
                        className="min-w-[130px] px-3 py-1.5 rounded-xl border border-slate-200 bg-white text-[11px] font-semibold text-slate-800 outline-none focus:border-[#3563E9]"
                      >
                        <option value="IN_APP">In-App Bell</option>
                        <option value="EMAIL">Email Alert</option>
                        <option value="BOTH">In-App + Email</option>
                      </select>
                    </div>
                  )}
                </div>
              </div>

              {/* Card 4: Entity Linking Section */}
              <div className="rounded-2xl border border-slate-200/90 bg-slate-50/60 p-4 space-y-3">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
                  3. Link Candidate, Application &amp; Job
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">
                      Link Application <span className="font-normal text-slate-400">(auto-fills details)</span>
                    </label>
                    <select
                      value={fApplicationId}
                      onChange={(e) => handleApplicationSelect(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    >
                      <option value="">No Application Linked</option>
                      {lookups.applications.map((a) => {
                        const recName = a.assignedRecruiter?.name || a.assignedRecruiter?.email || a.candidate?.user?.name;
                        return (
                          <option key={a.id} value={a.id}>
                            {(a.applicationCode || a.id.slice(0, 8))} — {a.candidate?.name || 'Candidate'} ({a.job?.position || 'Job'}){recName ? ` • ${recName}` : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Link Candidate</label>
                    <select
                      value={fCandidateId}
                      onChange={(e) => handleCandidateSelect(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    >
                      <option value="">No Candidate Linked</option>
                      {lookups.candidates.map((c) => {
                        const cRec = c.user?.name || c.user?.email;
                        return (
                          <option key={c.id} value={c.id}>
                            {c.name} {c.candidateCode ? `(${c.candidateCode})` : ''}{cRec ? ` — Assigned: ${cRec}` : ''}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Link Job Requisition</label>
                    <select
                      value={fJobId}
                      onChange={(e) => setFJobId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    >
                      <option value="">No Job Linked</option>
                      {lookups.jobs.map((j) => (
                        <option key={j.id} value={j.id}>
                          {j.position} — {j.client}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Link Client</label>
                    <select
                      value={fClientId}
                      onChange={(e) => setFClientId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    >
                      <option value="">No Client Linked</option>
                      {lookups.clients.map((cl) => (
                        <option key={cl.id} value={cl.id}>
                          {cl.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {(fStatus === 'COMPLETED' || fCompletionNotes) && (
                <div>
                  <label className="font-bold text-slate-700 block mb-1">Completion Notes</label>
                  <textarea
                    rows={2}
                    value={fCompletionNotes}
                    onChange={(e) => setFCompletionNotes(e.target.value)}
                    placeholder="Record outcome summary or client/candidate response..."
                    className="w-full px-3.5 py-2 rounded-xl border border-emerald-200 bg-emerald-50/40 outline-none focus:border-emerald-500 resize-none"
                  />
                </div>
              )}

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setTaskModalOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingTask}
                  className="px-5 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-extrabold cursor-pointer disabled:opacity-50"
                >
                  {savingTask ? 'Saving...' : editingTask ? 'Save Changes' : 'Create Task'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* QUICK COMPLETE + COMPLETION NOTES MODAL */}
      {completeTarget && (
        <div className="fixed inset-0 z-[330] flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
          <div className="bg-white border border-slate-200 rounded-3xl shadow-2xl w-full max-w-md p-6 space-y-4">
            <h2 className="text-base font-extrabold text-slate-900">Complete Task &amp; Record Outcome</h2>
            <p className="text-xs text-slate-600 font-semibold">{completeTarget.title}</p>
            <form onSubmit={handleConfirmComplete} className="space-y-3 text-xs">
              <div>
                <label className="font-bold text-slate-700 block mb-1">Completion Notes</label>
                <textarea
                  rows={3}
                  value={completeNotesInput}
                  onChange={(e) => setCompleteNotesInput(e.target.value)}
                  placeholder="Summarize call outcome, client feedback, or next milestone..."
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 outline-none focus:border-emerald-500 resize-none"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCompleteTarget(null)}
                  className="px-4 py-2 rounded-xl border border-slate-200 font-bold text-slate-700 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={completingTask}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold cursor-pointer disabled:opacity-50"
                >
                  {completingTask ? 'Completing...' : 'Mark Completed'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CONFIGURABLE REMINDERS & AUTO-TRIGGER SETTINGS MODAL */}
      {settingsOpen && (
        <div className="fixed inset-0 z-[330] flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4">
          <div className="bg-white border border-slate-200 rounded-3xl shadow-2xl w-full max-w-xl max-h-[90vh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h2 className="text-lg font-extrabold text-slate-900">Configurable Reminders &amp; Auto-Triggers</h2>
                <p className="text-xs text-slate-500">
                  {isManager
                    ? 'Configure default reminder timing and automated follow-up task rules for your workspace.'
                    : 'View active reminder & auto-trigger rules configured by your workspace administrator.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="text-slate-400 hover:text-slate-700 text-xl font-bold cursor-pointer"
              >
                ×
              </button>
            </div>

            <form onSubmit={handleSaveSettings} className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="font-bold text-slate-700 block mb-1">Default Reminder Lead Time (Hours)</label>
                  <input
                    type="number"
                    min={0}
                    max={168}
                    disabled={!isManager}
                    value={settings.defaultReminderOffsetHours}
                    onChange={(e) => setSettings((s) => ({ ...s, defaultReminderOffsetHours: Number(e.target.value) }))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 disabled:opacity-70"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-700 block mb-1">Default Reminder Channel</label>
                  <select
                    disabled={!isManager}
                    value={settings.defaultReminderChannel}
                    onChange={(e) => setSettings((s) => ({ ...s, defaultReminderChannel: e.target.value as any }))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-semibold disabled:opacity-70"
                  >
                    <option value="IN_APP">In-App Notification Bell</option>
                    <option value="EMAIL">Email Alert</option>
                    <option value="BOTH">Both In-App &amp; Email</option>
                  </select>
                </div>
              </div>

              <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 space-y-3">
                <label className="flex items-center justify-between font-extrabold text-slate-900 cursor-pointer">
                  <span>Enable Automatic Workflow Task Triggers (Deduplicated)</span>
                  <input
                    type="checkbox"
                    disabled={!isManager}
                    checked={settings.enableAutoTriggers}
                    onChange={(e) => setSettings((s) => ({ ...s, enableAutoTriggers: e.target.checked }))}
                  />
                </label>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-200/80">
                  {[
                    { key: 'autoShortlisted', label: 'Candidate Shortlisted' },
                    { key: 'autoSubmitted', label: 'Candidate Submitted to Client' },
                    { key: 'autoFeedbackPending', label: 'Client Feedback Pending' },
                    { key: 'autoSelected', label: 'Candidate Selected' },
                    { key: 'autoOfferAccepted', label: 'Offer Accepted' },
                    { key: 'autoJoiningApproaching', label: 'Joining Date Approaching' },
                  ].map((item) => (
                    <label key={item.key} className="flex items-center gap-2 font-semibold text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        disabled={!isManager || !settings.enableAutoTriggers}
                        checked={Boolean((settings as any)[item.key])}
                        onChange={(e) => setSettings((s) => ({ ...s, [item.key]: e.target.checked }))}
                      />
                      <span>{item.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="font-bold text-slate-700 block mb-1">Feedback Pending SLA (Hours)</label>
                  <input
                    type="number"
                    min={1}
                    max={336}
                    disabled={!isManager}
                    value={settings.clientFeedbackPendingHours}
                    onChange={(e) => setSettings((s) => ({ ...s, clientFeedbackPendingHours: Number(e.target.value) }))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 disabled:opacity-70"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-700 block mb-1">Joining Approaching Window (Days)</label>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    disabled={!isManager}
                    value={settings.joiningApproachingDays}
                    onChange={(e) => setSettings((s) => ({ ...s, joiningApproachingDays: Number(e.target.value) }))}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 disabled:opacity-70"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 font-bold text-slate-700 cursor-pointer"
                >
                  Close
                </button>
                {isManager && (
                  <button
                    type="submit"
                    disabled={savingSettings}
                    className="px-5 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white font-extrabold cursor-pointer disabled:opacity-50"
                  >
                    {savingSettings ? 'Saving...' : 'Save Configuration'}
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}

      <Footer />
    </div>
  );
}
