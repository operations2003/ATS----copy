'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import Header from '@/components/Header';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';
import { getResolvedBackendUrl } from '@/lib/backendUrl';

interface ApplicationSummaryItem {
  applicationId?: string;
  jobId: string;
  jobTitle?: string;
  clientName?: string;
  stage: string;
  currentStage?: string;
  matchScore?: number | null;
}

interface CandidateListItem {
  id: string;
  candidateCode?: string;
  jobId: string;
  name: string;
  email: string;
  phone: string;
  location: string;
  totalExperience?: string | null;
  relevantExperience?: string | null;
  currentTitle?: string | null;
  currentCompany?: string | null;
  currentCtc?: string | null;
  expectedCtc?: string | null;
  noticePeriod?: string | null;
  source?: string;
  skills?: string[];
  matchScore?: number;
  atsScore?: number;
  decision?: string;
  parsingStatus?: string;
  fileName?: string;
  uploadedAt?: string;
  uploadedBy?: string;
  recruiterName?: string;
  uploadedByName?: string;
  applicationsCount?: number;
  applicationsSummary?: ApplicationSummaryItem[];
}

interface JobOption {
  id: string;
  jobCode?: string | null;
  position: string;
  client: string;
}

interface RecruiterOption {
  id: string;
  name: string;
  email: string;
}

interface UploadQueueItem {
  id: string;
  file: File;
  name: string;
  size: number;
  status: 'QUEUED' | 'UPLOADING' | 'PARSED' | 'DUPLICATE' | 'FAILED';
  candidateId?: string;
  candidateCode?: string;
  error?: string;
}

interface DuplicateCandidateSummary {
  id: string;
  candidateCode?: string | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  resumeFileName?: string | null;
  source?: string | null;
  uploaderName?: string | null;
  createdAt?: string | null;
  parsingStatus?: string;
  completenessScore?: number;
  evaluationCount: number;
  applicationCount: number;
}

interface DuplicateGroupItem {
  matchBasis: 'file_hash' | 'email' | 'phone' | 'contactless_name' | 'name_review' | 'manual_merge';
  matchKey: string;
  primaryCandidateId: string;
  primaryName: string | null;
  duplicateCandidateIds: string[];
  candidates: DuplicateCandidateSummary[];
}

interface DuplicatePreviewResponse {
  success?: boolean;
  totalScanned: number;
  duplicateGroups: DuplicateGroupItem[];
  reviewGroups: DuplicateGroupItem[];
}

const SOURCE_OPTIONS = [
  { value: 'manual_entry', label: 'Manual Entry' },
  { value: 'resume_upload', label: 'Resume Upload' },
  { value: 'naukri', label: 'Naukri' },
  { value: 'linkedin', label: 'LinkedIn' },
  { value: 'referral', label: 'Referral' },
  { value: 'job_board', label: 'Job Board' },
  { value: 'career_portal', label: 'Career Portal' },
  { value: 'vendor', label: 'Vendor / Agency' },
  { value: 'other', label: 'Other' },
];

export default function CandidateDatabasePage() {
  const { user, token, isAuthenticated, isLoading: authLoading } = useAuth();
  const [candidates, setCandidates] = useState<CandidateListItem[]>([]);
  const [jobs, setJobs] = useState<JobOption[]>([]);
  const [recruiters, setRecruiters] = useState<RecruiterOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [total, setTotal] = useState(0);

  // 7 Required Filters + Quick Search
  const [nameFilter, setNameFilter] = useState('');
  const [phoneFilter, setPhoneFilter] = useState('');
  const [emailFilter, setEmailFilter] = useState('');
  const [skillsFilter, setSkillsFilter] = useState('');
  const [locationFilter, setLocationFilter] = useState('');
  const [jobFilter, setJobFilter] = useState('all');
  const [recruiterFilter, setRecruiterFilter] = useState('all');

  // Unified Add Candidate Modal State (Manual Entry + Bulk Resume Upload + Excel Import)
  const [showAddModal, setShowAddModal] = useState(false);
  const [addModalTab, setAddModalTab] = useState<'manual' | 'upload' | 'excel'>('manual');
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [manualCvFile, setManualCvFile] = useState<File | null>(null);
  const [excelFile, setExcelFile] = useState<File | null>(null);
  const [excelDefaultJobId, setExcelDefaultJobId] = useState('');
  const [excelDefaultSource, setExcelDefaultSource] = useState('excel_import');
  const [excelDuplicateMode, setExcelDuplicateMode] = useState<'UPDATE' | 'SKIP'>('UPDATE');
  const [excelPreview, setExcelPreview] = useState<any | null>(null);
  const [excelResult, setExcelResult] = useState<any | null>(null);
  const [excelLoading, setExcelLoading] = useState(false);
  const [excelImporting, setExcelImporting] = useState(false);
  const [excelProgress, setExcelProgress] = useState<{ done: number; total: number } | null>(null);
  const [excelError, setExcelError] = useState<string | null>(null);
  const [createForm, setCreateForm] = useState({
    name: '',
    email: '',
    phone: '',
    location: '',
    currentTitle: '',
    currentCompany: '',
    totalExperience: '',
    relevantExperience: '',
    skills: '',
    currentCtc: '',
    expectedCtc: '',
    noticePeriod: '',
    source: 'manual_entry',
    linkedinUrl: '',
    jobId: '',
    runEvaluation: true,
  });

  // Bulk Upload Tab State
  const [uploadTargetJobId, setUploadTargetJobId] = useState('pool');
  const [uploadSource, setUploadSource] = useState('resume_upload');
  const [uploadCurCtc, setUploadCurCtc] = useState('');
  const [uploadExpCtc, setUploadExpCtc] = useState('');
  const [uploadNotice, setUploadNotice] = useState('');
  const [uploadQueue, setUploadQueue] = useState<UploadQueueItem[]>([]);
  const [isUploading, setIsUploading] = useState(false);

  // Permanent Candidate Delete Modal State
  const [deleteTarget, setDeleteTarget] = useState<CandidateListItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Duplicate Detection & Cleanup Modal State
  const [showDuplicatesModal, setShowDuplicatesModal] = useState(false);
  const [duplicatesLoading, setDuplicatesLoading] = useState(false);
  const [duplicatesCleaning, setDuplicatesCleaning] = useState(false);
  const [mergingGroupKey, setMergingGroupKey] = useState<string | null>(null);
  const [duplicatesPreview, setDuplicatesPreview] = useState<DuplicatePreviewResponse | null>(null);
  const [duplicatesError, setDuplicatesError] = useState<string | null>(null);

  const callerRole = String(user?.role || '').toUpperCase().trim();
  const callerEmail = String(user?.email || '').toLowerCase().trim();
  const canDeleteCandidate =
    callerRole === 'SUPER_ADMIN' ||
    callerRole === 'CLIENT_ADMIN' ||
    callerRole === 'ADMIN' ||
    callerRole === 'MANAGER' ||
    callerEmail === 'operations@tasknera.com' ||
    callerEmail === 'admin@gmail.com';

  const searchSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadMetadata = useCallback(async () => {
    if (!token) return;
    try {
      const [jobsRes, taRes] = await Promise.all([
        fetchApi<{ jobs?: any[] }>('/jobs?limit=200', {}, token).catch(() => ({ jobs: [] as any[] })),
        fetchApi<{ members?: any[]; recruiters?: any[] }>('/users/ta-members?light=1&includeAdmins=true', {}, token).catch(() => ({ members: [] as any[], recruiters: [] as any[] })),
      ]);
      const rawJobs = Array.isArray(jobsRes?.jobs) ? jobsRes.jobs : [];
      setJobs(
        rawJobs.map((j: any) => ({
          id: j.id,
          jobCode: j.jobCode || null,
          position: j.position || 'Open Role',
          client: j.client || 'Client',
        }))
      );
      const rawRecs = Array.isArray(taRes?.members) ? taRes.members : Array.isArray(taRes?.recruiters) ? taRes.recruiters : [];
      setRecruiters(rawRecs.map((r: any) => ({ id: r.id, name: r.name || r.email, email: r.email || '' })));
    } catch {}
  }, [token]);

  const fetchCandidates = useCallback(async (overrideFilters?: {
    name?: string;
    phone?: string;
    email?: string;
    skills?: string;
    location?: string;
    jobId?: string;
    recruiterId?: string;
  }) => {
    if (!token) return;
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const seq = ++searchSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const nVal = (overrideFilters?.name ?? nameFilter).trim();
      const pVal = (overrideFilters?.phone ?? phoneFilter).trim();
      const eVal = (overrideFilters?.email ?? emailFilter).trim();
      const sVal = (overrideFilters?.skills ?? skillsFilter).trim();
      const lVal = (overrideFilters?.location ?? locationFilter).trim();
      const jVal = overrideFilters?.jobId ?? jobFilter;
      const rVal = overrideFilters?.recruiterId ?? recruiterFilter;

      const params = new URLSearchParams();
      params.set('limit', '250');
      if (nVal) params.set('name', nVal);
      if (pVal) params.set('phone', pVal);
      if (eVal) params.set('email', eVal);
      if (sVal) params.set('skills', sVal);
      if (lVal) params.set('location', lVal);
      if (jVal && jVal !== 'all') params.set('jobId', jVal);
      if (rVal && rVal !== 'all') params.set('recruiterId', rVal);

      const res = await fetchApi<{ success: boolean; total: number; candidates: CandidateListItem[] }>(
        `/candidates?${params.toString()}`,
        {},
        token
      );
      if (seq !== searchSeqRef.current) return;
      setCandidates(Array.isArray(res.candidates) ? res.candidates : []);
      setTotal(res.total || (Array.isArray(res.candidates) ? res.candidates.length : 0));
    } catch (err: any) {
      if (seq !== searchSeqRef.current) return;
      setError(err?.message || 'Failed to load candidates');
    } finally {
      if (seq === searchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [token, nameFilter, phoneFilter, emailFilter, skillsFilter, locationFilter, jobFilter, recruiterFilter]);

  useEffect(() => {
    if (!authLoading && isAuthenticated && token) {
      loadMetadata();
    } else if (!authLoading && !isAuthenticated) {
      setLoading(false);
    }
  }, [authLoading, isAuthenticated, token, loadMetadata]);

  useEffect(() => {
    if (authLoading || !isAuthenticated || !token) return;
    debounceTimerRef.current = setTimeout(() => {
      fetchCandidates();
    }, 220);
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [authLoading, isAuthenticated, token, fetchCandidates]);

  const clearAllFilters = () => {
    setNameFilter('');
    setPhoneFilter('');
    setEmailFilter('');
    setSkillsFilter('');
    setLocationFilter('');
    setJobFilter('all');
    setRecruiterFilter('all');
    fetchCandidates({
      name: '',
      phone: '',
      email: '',
      skills: '',
      location: '',
      jobId: 'all',
      recruiterId: 'all',
    });
  };

  const handleCreateCandidate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setCreateSubmitting(true);
    setCreateError(null);
    try {
      const payload = {
        ...createForm,
        jobId: createForm.jobId || null,
      };
      const res = await fetchApi<{ success: boolean; updatedExisting?: boolean; message?: string; candidate: CandidateListItem }>(
        '/candidates',
        { method: 'POST', body: JSON.stringify(payload) },
        token
      );
      if (res?.candidate) {
        if (res.updatedExisting) {
          setToastMsg(
            res.message ||
              `Existing candidate profile (${res.candidate.candidateCode || res.candidate.name}) updated — duplicate skipped.`
          );
          setTimeout(() => setToastMsg(null), 4000);
        }
        if (manualCvFile) {
          const cvFd = new FormData();
          cvFd.append('file', manualCvFile);
          const backendBase = getResolvedBackendUrl();
          try {
            let upRes = await fetch(
              `${backendBase}/candidates/${encodeURIComponent(res.candidate.id)}/cv`,
              { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: cvFd }
            ).catch(() => null);
            if (!upRes || !upRes.ok) {
              await fetch(
                `/api/candidates/${encodeURIComponent(res.candidate.id)}/cv`,
                { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: cvFd }
              ).catch(() => null);
            }
          } catch {}
        }
        setShowAddModal(false);
        setManualCvFile(null);
        setCreateForm({
          name: '', email: '', phone: '', location: '', currentTitle: '', currentCompany: '',
          totalExperience: '', relevantExperience: '', skills: '', currentCtc: '', expectedCtc: '',
          noticePeriod: '', source: 'manual_entry', linkedinUrl: '', jobId: '',
          runEvaluation: true,
        });
        await fetchCandidates();
      }
    } catch (err: any) {
      setCreateError(err?.message || 'Unable to create candidate profile');
    } finally {
      setCreateSubmitting(false);
    }
  };

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || !fileList.length || !token) return;
    // Deduplicate identical files chosen together in one batch selection
    const seenSelection = new Set<string>();
    const uniqueFiles = Array.from(fileList).filter((f) => {
      const k = `${f.name.toLowerCase()}::${f.size}`;
      if (seenSelection.has(k)) return false;
      seenSelection.add(k);
      return true;
    });
    const newItems: UploadQueueItem[] = uniqueFiles.map((f, idx) => ({
      id: `${Date.now()}-${idx}-${f.name}`,
      file: f,
      name: f.name,
      size: f.size,
      status: 'QUEUED',
    }));
    setUploadQueue((prev) => [...newItems, ...prev]);
    setIsUploading(true);

    let batchParsed = 0;
    let batchDuplicates = 0;
    let batchFailed = 0;

    const backendBase = getResolvedBackendUrl();
    const endpointPath =
      uploadTargetJobId && uploadTargetJobId !== 'pool'
        ? `/jobs/${encodeURIComponent(uploadTargetJobId)}/candidates/upload`
        : '/candidates/upload';

    for (const item of newItems) {
      setUploadQueue((prev) => prev.map((q) => (q.id === item.id ? { ...q, status: 'UPLOADING' } : q)));
      const fd = new FormData();
      fd.append('jobId', uploadTargetJobId || 'pool');
      fd.append('source', uploadSource || 'resume_upload');
      if (uploadCurCtc.trim()) fd.append('currentCtc', uploadCurCtc.trim());
      if (uploadExpCtc.trim()) fd.append('expectedCtc', uploadExpCtc.trim());
      if (uploadNotice.trim()) fd.append('noticePeriod', uploadNotice.trim());
      fd.append('files', item.file);

      try {
        let res: Response;
        try {
          res = await fetch(`${backendBase}${endpointPath}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: fd,
          });
        } catch {
          res = await fetch(`/api${endpointPath}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: fd,
          });
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data?.error || `HTTP ${res.status}`);
        }
        const cand = data?.candidate || data?.candidates?.[0];
        const isDup = Boolean(data?.isDuplicate || cand?.isDuplicate || cand?.parsingStatus === 'DUPLICATE');
        const isFail = cand?.parsingStatus === 'FAILED';
        if (isDup) batchDuplicates += 1;
        else if (isFail) batchFailed += 1;
        else batchParsed += 1;

        setUploadQueue((prev) =>
          prev.map((q) =>
            q.id === item.id
              ? {
                  ...q,
                  status: isDup ? 'DUPLICATE' : isFail ? 'FAILED' : 'PARSED',
                  candidateId: cand?.id,
                  candidateCode: cand?.candidateCode,
                  error: cand?.errorMessage || data?.message,
                }
              : q
          )
        );
      } catch (err: any) {
        batchFailed += 1;
        setUploadQueue((prev) =>
          prev.map((q) =>
            q.id === item.id ? { ...q, status: 'FAILED', error: err?.message || 'Upload failed' } : q
          )
        );
      }
    }

    setIsUploading(false);
    if (batchDuplicates > 0 || batchParsed > 0) {
      const parts: string[] = [];
      if (batchParsed > 0) parts.push(`${batchParsed} added`);
      if (batchDuplicates > 0) parts.push(`${batchDuplicates} duplicate skipped`);
      if (batchFailed > 0) parts.push(`${batchFailed} failed`);
      setToastMsg(`Upload complete: ${parts.join(', ')}.`);
      setTimeout(() => setToastMsg(null), 4500);
    }
    await fetchCandidates();
  };

  const handleDownloadCv = async (cand: CandidateListItem) => {
    if (!token) return;
    const backendBase = getResolvedBackendUrl();
    try {
      let res = await fetch(`${backendBase}/candidates/${encodeURIComponent(cand.id)}/cv?download=1`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        res = await fetch(`/api/candidates/${encodeURIComponent(cand.id)}/cv?download=1`, {
          headers: { Authorization: `Bearer ${token}` },
        });
      }
      if (!res.ok) {
        alert('No CV binary or text available for download.');
        return;
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = cand.fileName || `${cand.name || 'Candidate'}_CV.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch {
      alert('Failed to download CV.');
    }
  };

  const handleConfirmDeleteCandidate = async () => {
    if (!token || !deleteTarget) return;
    setIsDeleting(true);
    setDeleteError(null);
    try {
      await fetchApi(
        `/candidates/${encodeURIComponent(deleteTarget.id)}?permanent=true`,
        { method: 'DELETE' },
        token
      );
      const removedName = deleteTarget.name;
      const removedId = deleteTarget.id;
      setDeleteTarget(null);
      setCandidates((prev) => prev.filter((c) => c.id !== removedId));
      setTotal((prev) => Math.max(0, prev - 1));
      setToastMsg(`Deleted candidate "${removedName}" permanently from the database.`);
      setTimeout(() => setToastMsg(null), 3500);
      await fetchCandidates();
    } catch (err: any) {
      setDeleteError(err?.message || 'Failed to delete candidate from database.');
    } finally {
      setIsDeleting(false);
    }
  };

  const loadDuplicatesPreview = useCallback(async () => {
    if (!token) return;
    setDuplicatesLoading(true);
    setDuplicatesError(null);
    try {
      const res = await fetchApi<DuplicatePreviewResponse>('/candidates/duplicates/preview', {}, token);
      setDuplicatesPreview({
        totalScanned: res.totalScanned || 0,
        duplicateGroups: Array.isArray(res.duplicateGroups) ? res.duplicateGroups : [],
        reviewGroups: Array.isArray(res.reviewGroups) ? res.reviewGroups : [],
      });
    } catch (err: any) {
      setDuplicatesError(err?.message || 'Failed to scan for duplicate candidates.');
    } finally {
      setDuplicatesLoading(false);
    }
  }, [token]);

  const handleOpenDuplicatesModal = async () => {
    setShowDuplicatesModal(true);
    await loadDuplicatesPreview();
  };

  const handleRunVerifiedCleanup = async () => {
    if (!token) return;
    setDuplicatesCleaning(true);
    setDuplicatesError(null);
    try {
      const res = await fetchApi<{
        mergedGroupsCount?: number;
        removedCandidateCount?: number;
      }>('/candidates/duplicates/cleanup', { method: 'POST', body: JSON.stringify({ dryRun: false }) }, token);
      const removedCount = res?.removedCandidateCount || 0;
      const mergedCount = res?.mergedGroupsCount || 0;
      setToastMsg(`Merged ${mergedCount} group(s) and removed ${removedCount} duplicate record(s).`);
      setTimeout(() => setToastMsg(null), 4000);
      await Promise.all([loadDuplicatesPreview(), fetchCandidates()]);
    } catch (err: any) {
      setDuplicatesError(err?.message || 'Failed to clean up duplicate candidates.');
    } finally {
      setDuplicatesCleaning(false);
    }
  };

  const handleMergeReviewGroup = async (group: DuplicateGroupItem, primaryId: string) => {
    if (!token) return;
    const dupIds = group.candidates.filter((c) => c.id !== primaryId).map((c) => c.id);
    if (dupIds.length === 0) return;
    setMergingGroupKey(group.matchKey);
    setDuplicatesError(null);
    try {
      await fetchApi(
        '/candidates/duplicates/merge',
        {
          method: 'POST',
          body: JSON.stringify({
            primaryCandidateId: primaryId,
            duplicateCandidateIds: dupIds,
          }),
        },
        token
      );
      setToastMsg(`Merged ${dupIds.length} duplicate profile(s) for "${group.primaryName || group.matchKey}".`);
      setTimeout(() => setToastMsg(null), 4000);
      await Promise.all([loadDuplicatesPreview(), fetchCandidates()]);
    } catch (err: any) {
      setDuplicatesError(err?.message || 'Failed to merge candidate group.');
    } finally {
      setMergingGroupKey(null);
    }
  };

  const sendExcelImportRequest = async (payload: FormData | Record<string, any>) => {
    const backendBase = getResolvedBackendUrl();
    const isForm = typeof FormData !== 'undefined' && payload instanceof FormData;
    const buildInit = (): RequestInit => ({
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(isForm ? {} : { 'Content-Type': 'application/json' }),
      },
      body: isForm ? payload : JSON.stringify(payload),
    });

    let res: Response | null = null;
    let primaryErr: any = null;
    try {
      res = await fetch(`${backendBase}/candidates/import-excel`, buildInit());
      if ((res.status === 404 || res.status === 502 || res.status === 504) && !backendBase.startsWith('/api')) {
        const fallbackRes = await fetch('/api/candidates/import-excel', buildInit()).catch(() => null);
        if (fallbackRes && (fallbackRes.ok || fallbackRes.status < 500)) {
          res = fallbackRes;
        }
      }
    } catch (err: any) {
      primaryErr = err;
      res = await fetch('/api/candidates/import-excel', buildInit()).catch(() => null);
    }

    if (!res) {
      throw new Error(
        primaryErr?.message ||
          'Request timed out or blocked by backend gateway. Please ensure both frontend and backend deployments are updated.'
      );
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Import failed (HTTP ${res.status})`);
    }
    return data;
  };

  const postExcelImport = async (file: File, dryRun: boolean) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('dryRun', dryRun ? 'true' : 'false');
    if (excelDefaultJobId) fd.append('defaultJobId', excelDefaultJobId);
    if (excelDefaultSource) fd.append('defaultSource', excelDefaultSource);
    fd.append('duplicateMode', excelDuplicateMode);
    return sendExcelImportRequest(fd);
  };

  const handleDownloadExcelTemplate = async () => {
    if (!token) return;
    setExcelError(null);
    const backendBase = getResolvedBackendUrl();
    try {
      let res = await fetch(`${backendBase}/candidates/import-excel/template`, {
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => null);
      if (!res || !res.ok) {
        res = await fetch('/api/candidates/import-excel/template', {
          headers: { Authorization: `Bearer ${token}` },
        });
      }
      if (!res.ok) {
        throw new Error('Failed to download Excel template.');
      }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'candidate_import_template.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      setExcelError(err?.message || 'Unable to download Excel template.');
    }
  };

  const handleExcelFileSelected = async (file: File | null) => {
    if (!file || !token) return;
    setExcelFile(file);
    setExcelResult(null);
    setExcelError(null);
    setExcelLoading(true);
    try {
      const preview = await postExcelImport(file, true);
      setExcelPreview(preview);
    } catch (err: any) {
      setExcelPreview(null);
      setExcelError(err?.message || 'Failed to read the Excel file.');
    } finally {
      setExcelLoading(false);
    }
  };

  const handleConfirmExcelImport = async () => {
    if (!excelFile || !token) return;
    setExcelImporting(true);
    setExcelError(null);
    setExcelProgress(null);
    try {
      const previewRows: any[] = Array.isArray(excelPreview?.rows) ? excelPreview.rows : [];
      if (previewRows.length === 0) {
        const result = await postExcelImport(excelFile, false);
        setExcelResult(result);
        setExcelPreview(null);
        const s = result?.summary || {};
        setToastMsg(
          `Excel import finished: ${s.createdCount || 0} created, ${s.updatedCount || 0} updated, ${s.skippedCount || 0} skipped.`
        );
        setTimeout(() => setToastMsg(null), 5000);
        await fetchCandidates();
        return;
      }

      // Send parsed rows in compact batches of 35 so each request finishes fast (<2s) even on Vercel
      const CHUNK_SIZE = 35;
      const totalRows = previewRows.length;
      let createdCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;
      let errorCount = 0;
      const allResults: any[] = [];

      setExcelProgress({ done: 0, total: totalRows });

      for (let i = 0; i < totalRows; i += CHUNK_SIZE) {
        const chunk = previewRows.slice(i, i + CHUNK_SIZE).map((r: any) => ({
          rowNumber: r.rowNumber,
          name: r.name || '',
          email: r.email || '',
          phone: r.phone || '',
          location: r.location || '',
          currentTitle: r.currentTitle || '',
          currentCompany: r.currentCompany || '',
          totalExperience: r.totalExperience || '',
          relevantExperience: r.relevantExperience || '',
          currentCtc: r.currentCtc || '',
          expectedCtc: r.expectedCtc || '',
          noticePeriod: r.noticePeriod || '',
          source: r.source || excelDefaultSource,
          skills: Array.isArray(r.skills) ? r.skills : [],
          linkedinUrl: r.linkedinUrl || '',
          cvLink: r.cvLink || '',
          jobRef: r.jobRef || '',
          clientName: r.clientName || '',
          recruiterName: r.recruiterName || '',
          candidateStatus: r.candidateStatus || '',
          remarks: r.remarks || '',
          targetJobId: r.targetJobId || excelDefaultJobId || null,
          assignedRecruiterId: r.assignedRecruiterId || null,
          requestedCode: r.requestedCode || '',
        }));
        const isLastChunk = i + CHUNK_SIZE >= totalRows;
        const batchRes = await sendExcelImportRequest({
          dryRun: false,
          fileName: excelFile.name,
          defaultJobId: excelDefaultJobId || null,
          defaultSource: excelDefaultSource,
          duplicateMode: excelDuplicateMode,
          recordSummaryLog: isLastChunk,
          rows: chunk,
        });
        const bs = batchRes?.summary || {};
        createdCount += Number(bs.createdCount || 0);
        updatedCount += Number(bs.updatedCount || 0);
        skippedCount += Number(bs.skippedCount || 0);
        errorCount += Number(bs.errorCount || 0);
        if (Array.isArray(batchRes?.results)) {
          allResults.push(...batchRes.results);
        }
        setExcelProgress({ done: Math.min(totalRows, i + chunk.length), total: totalRows });
      }

      const aggregated = {
        success: true,
        dryRun: false,
        fileName: excelFile.name,
        summary: {
          totalRows,
          createdCount,
          updatedCount,
          skippedCount,
          errorCount,
        },
        results: allResults,
      };
      setExcelResult(aggregated);
      setExcelPreview(null);
      setToastMsg(
        `Excel import finished: ${createdCount} created, ${updatedCount} updated, ${skippedCount} skipped.`
      );
      setTimeout(() => setToastMsg(null), 5000);
      await fetchCandidates();
    } catch (err: any) {
      setExcelError(err?.message || 'Failed to import candidates from Excel.');
    } finally {
      setExcelImporting(false);
      setExcelProgress(null);
    }
  };

  const parsedCount = candidates.filter((c) => c.parsingStatus !== 'FAILED').length;
  const totalAppsCount = candidates.reduce((acc, c) => acc + (c.applicationsCount || 0), 0);
  const evaluatedCount = candidates.filter((c) => typeof c.matchScore === 'number').length;

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900">
      <Header />
      {toastMsg && (
        <div className="fixed bottom-6 right-6 z-[400] px-4 py-3 rounded-2xl bg-slate-900 text-white text-xs font-bold shadow-xl border border-slate-700">
          {toastMsg}
        </div>
      )}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Header Bar */}
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 mb-6">
          <div>
            <h1 className="text-2xl font-extrabold text-slate-900 tracking-tight">Candidate Database</h1>
            <p className="text-sm text-slate-500 mt-0.5">
              Permanent, deduplicated candidate profiles with resume parsing, compensation tracking, documents, and cross-job AI evaluations.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {canDeleteCandidate && (
              <button
                type="button"
                onClick={handleOpenDuplicatesModal}
                className="px-4 py-2.5 rounded-xl border border-amber-200 bg-amber-50 text-amber-800 font-bold text-sm hover:bg-amber-100 transition-colors cursor-pointer"
              >
                Remove Duplicates
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setCreateError(null);
                setExcelError(null);
                setAddModalTab('excel');
                setShowAddModal(true);
              }}
              className="px-4 py-2.5 rounded-xl border border-emerald-200 bg-emerald-50 text-emerald-800 font-bold text-sm hover:bg-emerald-100 transition-colors cursor-pointer"
            >
              Import Excel
            </button>
            <button
              type="button"
              onClick={() => {
                setCreateError(null);
                setAddModalTab('manual');
                setShowAddModal(true);
              }}
              className="px-4 py-2.5 rounded-xl bg-[#3563E9] text-white font-bold text-sm hover:bg-[#2851D6] transition-colors cursor-pointer shadow-sm"
            >
              + Add Candidate
            </button>
          </div>
        </div>

        {/* KPI Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
          <div className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-xs">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Permanent Profiles</div>
            <div className="text-2xl font-extrabold text-slate-900 mt-1">{total}</div>
          </div>
          <div className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-xs">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Parsed & Ready</div>
            <div className="text-2xl font-extrabold text-emerald-600 mt-1">{parsedCount}</div>
          </div>
          <div className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-xs">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Job Applications</div>
            <div className="text-2xl font-extrabold text-blue-600 mt-1">{totalAppsCount}</div>
          </div>
          <div className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-xs">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">AI Evaluated</div>
            <div className="text-2xl font-extrabold text-indigo-600 mt-1">{evaluatedCount}</div>
          </div>
        </div>

        {/* 7-Filter Search Panel */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-5 shadow-xs mb-6">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500">
              Search & Filter Candidates
            </h2>
            <button
              type="button"
              onClick={clearAllFilters}
              className="text-xs font-semibold text-[#3563E9] hover:underline cursor-pointer"
            >
              Clear All Filters
            </button>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              fetchCandidates();
            }}
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
          >
            <input
              type="text"
              value={nameFilter}
              onChange={(e) => setNameFilter(e.target.value)}
              placeholder="Name or Candidate ID (CAND-...)"
              className="px-3.5 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
            <input
              type="text"
              value={phoneFilter}
              onChange={(e) => setPhoneFilter(e.target.value)}
              placeholder="Phone number..."
              className="px-3.5 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
            <input
              type="text"
              value={emailFilter}
              onChange={(e) => setEmailFilter(e.target.value)}
              placeholder="Email address..."
              className="px-3.5 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
            <input
              type="text"
              value={skillsFilter}
              onChange={(e) => setSkillsFilter(e.target.value)}
              placeholder="Skills (e.g. React, CRM, SQL)..."
              className="px-3.5 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
            <input
              type="text"
              value={locationFilter}
              onChange={(e) => setLocationFilter(e.target.value)}
              placeholder="Location / City..."
              className="px-3.5 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            />
            <select
              value={jobFilter}
              onChange={(e) => setJobFilter(e.target.value)}
              className="px-3.5 py-2 rounded-xl border border-slate-200 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            >
              <option value="all">All Jobs</option>
              {jobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.jobCode ? `[${j.jobCode}] ` : ''}{j.position} ({j.client})
                </option>
              ))}
            </select>
            <select
              value={recruiterFilter}
              onChange={(e) => setRecruiterFilter(e.target.value)}
              className="px-3.5 py-2 rounded-xl border border-slate-200 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
            >
              <option value="all">All Recruiters</option>
              {recruiters.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name || r.email}
                </option>
              ))}
            </select>
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-slate-900 text-white text-sm font-bold hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Apply Search
            </button>
          </form>
        </div>

        {/* Error / Auth States */}
        {error && (
          <div className="mb-4 p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-sm font-medium">
            {error}
          </div>
        )}

        {/* Candidates Table */}
        <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
          {loading ? (
            <div className="p-12 text-center text-sm text-slate-500">Loading Candidate Database...</div>
          ) : candidates.length === 0 ? (
            <div className="p-12 text-center">
              <p className="text-slate-700 font-semibold">No candidate profiles match your current filters.</p>
              <p className="text-xs text-slate-400 mt-1">Try clearing filters, adding a candidate manually, or uploading CVs.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    <th className="py-3.5 px-4">ID & Candidate</th>
                    <th className="py-3.5 px-4">Contact & Location</th>
                    <th className="py-3.5 px-4">Exp / CTC / Notice</th>
                    <th className="py-3.5 px-4">Skills</th>
                    <th className="py-3.5 px-4">Apps & AI Score</th>
                    <th className="py-3.5 px-4">Source & Recruiter</th>
                    <th className="py-3.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-sm">
                  {candidates.map((cand) => (
                    <tr key={cand.id} className="hover:bg-slate-50/60 transition-colors">
                      <td className="py-3.5 px-4 align-top">
                        <div className="flex items-center gap-2 mb-1">
                          <span className="px-2 py-0.5 rounded-md bg-blue-50 text-[#3563E9] border border-blue-200 text-[10px] font-mono font-bold">
                            {cand.candidateCode || cand.id.slice(0, 8).toUpperCase()}
                          </span>
                        </div>
                        <Link
                          href={`/candidates/${cand.id}`}
                          className="font-bold text-slate-900 hover:text-[#3563E9] transition-colors block"
                        >
                          {cand.name || 'Unnamed Candidate'}
                        </Link>
                        {(cand.currentTitle || cand.currentCompany) && (
                          <div className="text-xs text-slate-500 truncate max-w-[220px]">
                            {[cand.currentTitle, cand.currentCompany].filter(Boolean).join(' @ ')}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-4 align-top text-xs text-slate-600 space-y-0.5">
                        <div className="truncate max-w-[200px]">{cand.email || '—'}</div>
                        <div>{cand.phone || '—'}</div>
                        <div className="text-slate-400">{cand.location || 'Location not specified'}</div>
                      </td>
                      <td className="py-3.5 px-4 align-top text-xs text-slate-600 space-y-0.5">
                        <div className="font-semibold text-slate-800">{cand.totalExperience || '—'}</div>
                        {(cand.currentCtc || cand.expectedCtc) && (
                          <div>
                            {cand.currentCtc || '—'} → <span className="font-semibold">{cand.expectedCtc || '—'}</span>
                          </div>
                        )}
                        <div className="text-slate-500">Notice: {cand.noticePeriod || '—'}</div>
                      </td>
                      <td className="py-3.5 px-4 align-top">
                        <div className="flex flex-wrap gap-1 max-w-[210px]">
                          {(cand.skills || []).slice(0, 4).map((sk, i) => (
                            <span
                              key={`${cand.id}-sk-${i}`}
                              className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[11px] font-medium"
                            >
                              {sk}
                            </span>
                          ))}
                          {(cand.skills || []).length > 4 && (
                            <span className="px-1.5 py-0.5 text-[11px] text-slate-400 font-semibold">
                              +{(cand.skills || []).length - 4}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 align-top text-xs">
                        <div className="font-bold text-slate-800">
                          {cand.applicationsCount ?? 0} Application{(cand.applicationsCount ?? 0) === 1 ? '' : 's'}
                        </div>
                        {typeof cand.matchScore === 'number' && (
                          <span className="inline-block mt-1 px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold text-[11px]">
                            AI Score: {cand.matchScore}%
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 align-top text-xs text-slate-600">
                        <span className="inline-block px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-medium capitalize">
                          {(cand.source || 'manual_upload').replace(/_/g, ' ')}
                        </span>
                        <div className="text-slate-400 mt-1 truncate max-w-[150px]">
                          {cand.recruiterName || cand.uploadedByName || user?.name || 'Recruiter'}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 align-top text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <Link
                            href={`/candidates/${cand.id}`}
                            className="px-3 py-1.5 rounded-lg bg-[#3563E9] text-white text-xs font-bold hover:bg-[#2851D6] transition-colors"
                          >
                            View Profile
                          </Link>
                          <button
                            type="button"
                            onClick={() => handleDownloadCv(cand)}
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-700 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                            title="Download CV"
                          >
                            CV
                          </button>
                          {canDeleteCandidate && (
                            <button
                              type="button"
                              onClick={() => {
                                setDeleteError(null);
                                setDeleteTarget(cand);
                              }}
                              className="px-2.5 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-xs font-bold hover:bg-rose-100 transition-colors cursor-pointer"
                              title="Delete candidate from database"
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </main>

      {/* Unified Add Candidate Modal (Manual Entry + Bulk Resume Upload) */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] overflow-y-auto p-6 shadow-xl border border-slate-200">
            <div className="flex items-center justify-between mb-4 pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-lg font-extrabold text-slate-900">Add Candidate</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Create a candidate manually (with optional resume) or bulk-upload resume(s) for automatic parsing.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-slate-700 font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="inline-flex flex-wrap rounded-xl bg-slate-100 p-1 mb-5">
              <button
                type="button"
                onClick={() => setAddModalTab('manual')}
                className={`px-4 py-2 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  addModalTab === 'manual'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Manual Entry (+ Optional CV)
              </button>
              <button
                type="button"
                onClick={() => setAddModalTab('excel')}
                className={`px-4 py-2 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  addModalTab === 'excel'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Import Excel / CSV
              </button>
              <button
                type="button"
                onClick={() => setAddModalTab('upload')}
                className={`px-4 py-2 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  addModalTab === 'upload'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Upload Resume(s) & Auto-Parse
              </button>
            </div>

            {addModalTab === 'manual' ? (
              <>
                {createError && (
                  <div className="mb-4 p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
                    {createError}
                  </div>
                )}
                <form onSubmit={handleCreateCandidate} className="space-y-4 text-sm">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Full Name *</label>
                      <input
                        required
                        value={createForm.name}
                        onChange={(e) => setCreateForm((p) => ({ ...p, name: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="e.g. Ananya Sharma"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Email Address</label>
                      <input
                        type="email"
                        value={createForm.email}
                        onChange={(e) => setCreateForm((p) => ({ ...p, email: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="candidate@example.com"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Phone Number</label>
                      <input
                        value={createForm.phone}
                        onChange={(e) => setCreateForm((p) => ({ ...p, phone: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="+91 9876543210"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Location</label>
                      <input
                        value={createForm.location}
                        onChange={(e) => setCreateForm((p) => ({ ...p, location: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="Bengaluru / Noida / Remote"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Current Title / Role</label>
                      <input
                        value={createForm.currentTitle}
                        onChange={(e) => setCreateForm((p) => ({ ...p, currentTitle: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="Senior Java Developer"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Current Company</label>
                      <input
                        value={createForm.currentCompany}
                        onChange={(e) => setCreateForm((p) => ({ ...p, currentCompany: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="Acme Corp"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Total Experience</label>
                      <input
                        value={createForm.totalExperience}
                        onChange={(e) => setCreateForm((p) => ({ ...p, totalExperience: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="4.5 years"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Relevant Experience</label>
                      <input
                        value={createForm.relevantExperience}
                        onChange={(e) => setCreateForm((p) => ({ ...p, relevantExperience: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="3 years"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Current CTC</label>
                      <input
                        value={createForm.currentCtc}
                        onChange={(e) => setCreateForm((p) => ({ ...p, currentCtc: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="8.5 LPA"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Expected CTC</label>
                      <input
                        value={createForm.expectedCtc}
                        onChange={(e) => setCreateForm((p) => ({ ...p, expectedCtc: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="12 LPA"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Notice Period</label>
                      <input
                        value={createForm.noticePeriod}
                        onChange={(e) => setCreateForm((p) => ({ ...p, noticePeriod: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="Immediate / 30 days / 60 days"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Source</label>
                      <select
                        value={createForm.source}
                        onChange={(e) => setCreateForm((p) => ({ ...p, source: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      >
                        {SOURCE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-600 mb-1">Skills (comma-separated)</label>
                    <input
                      value={createForm.skills}
                      onChange={(e) => setCreateForm((p) => ({ ...p, skills: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                      placeholder="React, TypeScript, Node.js, MongoDB, AWS"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">LinkedIn URL</label>
                      <input
                        value={createForm.linkedinUrl}
                        onChange={(e) => setCreateForm((p) => ({ ...p, linkedinUrl: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200"
                        placeholder="https://linkedin.com/in/..."
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-slate-600 mb-1">Link to Job Requisition (Optional)</label>
                      <select
                        value={createForm.jobId}
                        onChange={(e) => setCreateForm((p) => ({ ...p, jobId: e.target.value }))}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                      >
                        <option value="">Talent Pool Only (No initial job)</option>
                        {jobs.map((j) => (
                          <option key={j.id} value={j.id}>
                            {j.position} — {j.client}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-slate-600 mb-1">
                      Attach Original Resume / CV (Optional — PDF, DOCX, DOC, TXT)
                    </label>
                    <div className="flex items-center gap-3">
                      <input
                        type="file"
                        accept=".pdf,.doc,.docx,.txt"
                        onChange={(e) => setManualCvFile(e.target.files?.[0] || null)}
                        className="text-xs text-slate-700"
                      />
                      {manualCvFile && (
                        <button
                          type="button"
                          onClick={() => setManualCvFile(null)}
                          className="text-xs font-semibold text-rose-600 hover:underline"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>

                  {createForm.jobId && (
                    <label className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                      <input
                        type="checkbox"
                        checked={createForm.runEvaluation}
                        onChange={(e) => setCreateForm((p) => ({ ...p, runEvaluation: e.target.checked }))}
                      />
                      Automatically run AI evaluation against the selected Job Requisition
                    </label>
                  )}

                  <div className="flex justify-end gap-3 pt-2 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setShowAddModal(false)}
                      className="px-4 py-2 rounded-xl border border-slate-200 text-slate-700 font-semibold cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={createSubmitting}
                      className="px-5 py-2 rounded-xl bg-[#3563E9] text-white font-bold hover:bg-[#2851D6] disabled:opacity-60 cursor-pointer"
                    >
                      {createSubmitting ? 'Saving Candidate...' : 'Save Candidate Profile'}
                    </button>
                  </div>
                </form>
              </>
            ) : addModalTab === 'upload' ? (
              <div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4 text-sm">
                  <div>
                    <label className="block text-xs font-bold text-slate-600 mb-1">Target Job (Optional)</label>
                    <select
                      value={uploadTargetJobId}
                      onChange={(e) => setUploadTargetJobId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="pool">Candidate Database Pool (Parse Only)</option>
                      {jobs.map((j) => (
                        <option key={j.id} value={j.id}>
                          {j.position} — {j.client} (Parse + AI Score)
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-600 mb-1">Candidate Source</label>
                    <select
                      value={uploadSource}
                      onChange={(e) => setUploadSource(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      {SOURCE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                  <input
                    value={uploadCurCtc}
                    onChange={(e) => setUploadCurCtc(e.target.value)}
                    placeholder="Default Current CTC (optional)"
                    className="px-3 py-2 rounded-xl border border-slate-200"
                  />
                  <input
                    value={uploadExpCtc}
                    onChange={(e) => setUploadExpCtc(e.target.value)}
                    placeholder="Default Expected CTC (optional)"
                    className="px-3 py-2 rounded-xl border border-slate-200"
                  />
                  <input
                    value={uploadNotice}
                    onChange={(e) => setUploadNotice(e.target.value)}
                    placeholder="Default Notice Period (optional)"
                    className="px-3 py-2 rounded-xl border border-slate-200 sm:col-span-2"
                  />
                </div>

                <label className="block border-2 border-dashed border-slate-300 rounded-2xl p-8 text-center hover:border-[#3563E9] transition-colors cursor-pointer bg-slate-50/50">
                  <input
                    type="file"
                    multiple
                    accept=".pdf,.doc,.docx,.txt"
                    className="hidden"
                    disabled={isUploading}
                    onChange={(e) => {
                      handleFilesSelected(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <div className="font-bold text-slate-800 text-sm">
                    {isUploading ? 'Parsing & Evaluating Resumes...' : 'Click to Select Resume Files (PDF, DOCX, TXT)'}
                  </div>
                  <div className="text-xs text-slate-500 mt-1">
                    Automatically extracts name, contact, skills, experience, compensation & generates unique Candidate ID.
                  </div>
                </label>

                {uploadQueue.length > 0 && (
                  <div className="mt-4 space-y-2 max-h-56 overflow-y-auto">
                    {uploadQueue.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs"
                      >
                        <div className="min-w-0 flex-1 pr-3">
                          <div className="font-bold text-slate-800 truncate">{item.name}</div>
                          {item.error && (
                            <div
                              className={`truncate mt-0.5 ${
                                item.status === 'DUPLICATE' ? 'text-amber-700 font-medium' : 'text-rose-600'
                              }`}
                            >
                              {item.error}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span
                            className={`px-2 py-0.5 rounded font-bold ${
                              item.status === 'PARSED'
                                ? 'bg-emerald-50 text-emerald-700'
                                : item.status === 'DUPLICATE'
                                ? 'bg-amber-50 text-amber-700'
                                : item.status === 'FAILED'
                                ? 'bg-rose-50 text-rose-700'
                                : 'bg-blue-50 text-blue-700'
                            }`}
                          >
                            {item.status}
                          </span>
                          {item.candidateId && (
                            <Link
                              href={`/candidates/${item.candidateId}`}
                              className="px-2.5 py-1 rounded-lg bg-[#3563E9] text-white font-bold"
                            >
                              Open Profile
                            </Link>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs text-slate-600">
                    Upload your candidate tracker sheet (<strong>.xlsx</strong>, <strong>.xls</strong>, or{' '}
                    <strong>.csv</strong>) directly.
                  </div>
                  <button
                    type="button"
                    onClick={handleDownloadExcelTemplate}
                    className="text-xs font-bold text-[#3563E9] hover:underline cursor-pointer shrink-0"
                  >
                    Download Sample Template
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block font-bold text-slate-600 mb-1">
                      Default Job Link (if JD matches nothing)
                    </label>
                    <select
                      value={excelDefaultJobId}
                      onChange={(e) => setExcelDefaultJobId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="">Auto-match JD Name or Talent Pool</option>
                      {jobs.map((j) => (
                        <option key={j.id} value={j.id}>
                          {j.jobCode ? `[${j.jobCode}] ` : ''}{j.position}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-bold text-slate-600 mb-1">
                      Duplicate Candidates
                    </label>
                    <select
                      value={excelDuplicateMode}
                      onChange={(e) => setExcelDuplicateMode(e.target.value === 'SKIP' ? 'SKIP' : 'UPDATE')}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="UPDATE">Merge Missing Fields &amp; Keep Unique</option>
                      <option value="SKIP">Skip Existing Duplicates</option>
                    </select>
                  </div>
                </div>

                {excelError && (
                  <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
                    {excelError}
                  </div>
                )}

                <label className="block border-2 border-dashed border-slate-300 rounded-2xl p-7 text-center hover:border-[#3563E9] transition-colors cursor-pointer bg-slate-50/50">
                  <input
                    type="file"
                    accept=".xlsx,.xls,.csv"
                    className="hidden"
                    disabled={excelLoading || excelImporting}
                    onChange={(e) => {
                      const f = e.target.files?.[0] || null;
                      handleExcelFileSelected(f);
                      e.target.value = '';
                    }}
                  />
                  <div className="font-bold text-slate-800 text-sm">
                    {excelLoading
                      ? 'Reading Excel Sheet...'
                      : excelFile
                      ? `${excelFile.name} — Click to change file`
                      : 'Click to Select Excel or CSV File'}
                  </div>
                  <div className="text-xs text-slate-500 mt-1">
                    Supports columns like Candidate Name, Email ID, Phone Number, Location, Designation, Experience, CTC, Notice Period, CV Link &amp; JD Name.
                  </div>
                </label>

                {excelPreview && (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                        <div className="text-[10px] font-bold uppercase text-slate-500">Total Rows</div>
                        <div className="text-lg font-extrabold text-slate-900">{excelPreview.summary?.totalRows || 0}</div>
                      </div>
                      <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
                        <div className="text-[10px] font-bold uppercase text-emerald-700">New</div>
                        <div className="text-lg font-extrabold text-emerald-800">{excelPreview.summary?.readyToCreate || 0}</div>
                      </div>
                      <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200">
                        <div className="text-[10px] font-bold uppercase text-amber-700">Existing / Dedupe</div>
                        <div className="text-lg font-extrabold text-amber-800">{excelPreview.summary?.existingMatches || 0}</div>
                      </div>
                      <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200">
                        <div className="text-[10px] font-bold uppercase text-rose-700">Missing Name</div>
                        <div className="text-lg font-extrabold text-rose-800">{excelPreview.summary?.invalidRows || 0}</div>
                      </div>
                    </div>

                    <div className="max-h-56 overflow-auto rounded-xl border border-slate-200">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead className="bg-slate-50 text-[10px] uppercase font-bold text-slate-500 sticky top-0">
                          <tr className="border-b border-slate-200">
                            <th className="py-2 px-3">Row</th>
                            <th className="py-2 px-3">Candidate &amp; Contact</th>
                            <th className="py-2 px-3">Designation / JD</th>
                            <th className="py-2 px-3">Exp / CTC / Notice</th>
                            <th className="py-2 px-3">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {(excelPreview.rows || []).slice(0, 100).map((r: any) => (
                            <tr key={r.rowNumber} className="hover:bg-slate-50/70">
                              <td className="py-2 px-3 font-semibold text-slate-500">#{r.rowNumber}</td>
                              <td className="py-2 px-3">
                                <div className="font-bold text-slate-900">{r.name || '—'}</div>
                                <div className="text-[11px] text-slate-500">
                                  {r.email || '—'} · {r.phone || '—'}
                                  {r.location ? ` · ${r.location}` : ''}
                                </div>
                              </td>
                              <td className="py-2 px-3 text-slate-700">
                                <div>{r.currentTitle || '—'}</div>
                                {r.targetJobLabel && (
                                  <div className="text-[10px] text-slate-500 truncate max-w-[180px]">{r.targetJobLabel}</div>
                                )}
                              </td>
                              <td className="py-2 px-3 text-[11px] text-slate-600">
                                {r.totalExperience || '—'}
                                {(r.currentCtc || r.expectedCtc) && (
                                  <div>{r.currentCtc || '—'} → {r.expectedCtc || '—'}</div>
                                )}
                                {r.noticePeriod && <div>Notice: {r.noticePeriod}</div>}
                              </td>
                              <td className="py-2 px-3">
                                <span
                                  className={`inline-block px-2 py-0.5 rounded font-bold text-[10px] ${
                                    r.status === 'READY'
                                      ? 'bg-emerald-50 text-emerald-700'
                                      : r.status === 'INVALID'
                                      ? 'bg-rose-50 text-rose-700'
                                      : 'bg-amber-50 text-amber-700'
                                  }`}
                                >
                                  {r.status}
                                </span>
                                {r.note && <div className="text-[10px] text-slate-500 mt-0.5">{r.note}</div>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {(excelPreview.rows || []).length > 100 && (
                      <div className="text-[11px] text-slate-500">
                        Showing first 100 rows of {excelPreview.rows.length}. All valid rows will be imported.
                      </div>
                    )}

                    <div className="flex justify-end gap-3 pt-2 border-t border-slate-100">
                      <button
                        type="button"
                        onClick={() => {
                          setExcelFile(null);
                          setExcelPreview(null);
                        }}
                        className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        Clear
                      </button>
                      <button
                        type="button"
                        disabled={excelImporting}
                        onClick={handleConfirmExcelImport}
                        className="px-5 py-2 rounded-xl bg-[#3563E9] text-white text-xs font-extrabold hover:bg-[#2851D6] disabled:opacity-60 cursor-pointer"
                      >
                        {excelImporting
                          ? excelProgress
                            ? `Importing ${excelProgress.done} / ${excelProgress.total}...`
                            : 'Importing...'
                          : `Import ${(excelPreview.summary?.readyToCreate || 0) + (excelPreview.summary?.existingMatches || 0)} Candidate(s)`}
                      </button>
                    </div>
                  </div>
                )}

                {excelResult && (
                  <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 space-y-2">
                    <div className="text-sm font-extrabold text-emerald-900">
                      Excel Import Complete ({excelResult.fileName})
                    </div>
                    <div className="text-xs text-emerald-800">
                      Created: <strong>{excelResult.summary?.createdCount || 0}</strong> · Updated/Merged:{' '}
                      <strong>{excelResult.summary?.updatedCount || 0}</strong> · Skipped:{' '}
                      <strong>{excelResult.summary?.skippedCount || 0}</strong> · Errors:{' '}
                      <strong>{excelResult.summary?.errorCount || 0}</strong>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {/* Confirm Permanent Delete Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isDeleting) setDeleteTarget(null);
          }}
        >
          <div className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-extrabold text-slate-900">
                  Delete Candidate from Database
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  This will permanently remove{' '}
                  <strong className="text-slate-800">{deleteTarget.name}</strong>
                  {deleteTarget.candidateCode ? ` (${deleteTarget.candidateCode})` : ''} along with all associated applications, evaluations, notes, and CVs from the database.
                </p>
              </div>
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setDeleteTarget(null)}
                className="text-slate-400 hover:text-slate-700 text-lg font-bold cursor-pointer disabled:opacity-50"
              >
                ✕
              </button>
            </div>

            {deleteError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
                {deleteError}
              </div>
            )}

            <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={handleConfirmDeleteCandidate}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold cursor-pointer disabled:opacity-50"
              >
                {isDeleting ? 'Deleting...' : 'Delete Permanently'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Duplicate Detection & Cleanup Modal */}
      {showDuplicatesModal && (
        <div
          className="fixed inset-0 z-[325] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !duplicatesCleaning && !mergingGroupKey) {
              setShowDuplicatesModal(false);
            }
          }}
        >
          <div className="bg-white border border-slate-200 rounded-2xl max-w-3xl w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden">
            <div className="flex items-start justify-between gap-4 px-6 py-4 border-b border-slate-100">
              <div>
                <h3 className="text-base font-extrabold text-slate-900">
                  Duplicate Candidate Scanner &amp; Cleanup
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Merges duplicate profiles safely while preserving CV files, applications, AI evaluations, and notes.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowDuplicatesModal(false)}
                className="text-slate-400 hover:text-slate-700 text-lg font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-5 flex-1">
              {duplicatesError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
                  {duplicatesError}
                </div>
              )}

              {duplicatesLoading ? (
                <div className="py-10 text-center text-sm text-slate-500">
                  Scanning Candidate Database for duplicate profiles...
                </div>
              ) : duplicatesPreview ? (
                <>
                  <div className="grid grid-cols-3 gap-3">
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200/80">
                      <div className="text-[11px] font-bold uppercase text-slate-500">Scanned Profiles</div>
                      <div className="text-xl font-extrabold text-slate-900 mt-0.5">
                        {duplicatesPreview.totalScanned}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200/80">
                      <div className="text-[11px] font-bold uppercase text-amber-700">Verified Duplicate Groups</div>
                      <div className="text-xl font-extrabold text-amber-800 mt-0.5">
                        {duplicatesPreview.duplicateGroups.length}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200/80">
                      <div className="text-[11px] font-bold uppercase text-blue-700">Name Matches to Review</div>
                      <div className="text-xl font-extrabold text-blue-800 mt-0.5">
                        {duplicatesPreview.reviewGroups.length}
                      </div>
                    </div>
                  </div>

                  {duplicatesPreview.duplicateGroups.length === 0 && duplicatesPreview.reviewGroups.length === 0 ? (
                    <div className="p-6 rounded-2xl bg-emerald-50 border border-emerald-200 text-center">
                      <div className="text-sm font-bold text-emerald-800">
                        No duplicate candidates found in this database.
                      </div>
                      <p className="text-xs text-emerald-700 mt-1">
                        Future duplicate CV uploads or manual entries are automatically merged/skipped.
                      </p>
                    </div>
                  ) : (
                    <>
                      {duplicatesPreview.duplicateGroups.length > 0 && (
                        <div className="space-y-3">
                          <div className="flex items-center justify-between gap-3">
                            <div>
                              <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-700">
                                Verified Duplicates (Ready for Safe Auto-Merge)
                              </h4>
                              <p className="text-[11px] text-slate-500">
                                Matched by CV file hash, email, phone, or incomplete CV matching full name.
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={duplicatesCleaning}
                              onClick={handleRunVerifiedCleanup}
                              className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold cursor-pointer disabled:opacity-50 shrink-0"
                            >
                              {duplicatesCleaning
                                ? 'Merging...'
                                : `Merge All (${duplicatesPreview.duplicateGroups.reduce((a, g) => a + g.duplicateCandidateIds.length, 0)} duplicates)`}
                            </button>
                          </div>
                          {duplicatesPreview.duplicateGroups.map((grp) => (
                            <div
                              key={`${grp.matchBasis}:${grp.matchKey}:${grp.primaryCandidateId}`}
                              className="rounded-xl border border-amber-200 bg-amber-50/40 p-3.5 space-y-2"
                            >
                              <div className="flex items-center justify-between text-xs">
                                <span className="font-bold text-slate-900">
                                  {grp.primaryName || grp.matchKey}
                                </span>
                                <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold text-[10px] uppercase">
                                  Matched by {grp.matchBasis.replace('_', ' ')}
                                </span>
                              </div>
                              <div className="space-y-1.5">
                                {grp.candidates.map((c, idx) => (
                                  <div
                                    key={c.id}
                                    className="flex flex-wrap items-center justify-between gap-2 text-xs bg-white px-3 py-2 rounded-lg border border-slate-200/80"
                                  >
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span
                                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                          idx === 0
                                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                            : 'bg-rose-50 text-rose-700 border border-rose-200'
                                        }`}
                                      >
                                        {idx === 0 ? 'KEEP' : 'MERGE & REMOVE'}
                                      </span>
                                      <span className="font-bold text-slate-800">{c.candidateCode || c.id.slice(0, 8)}</span>
                                      <span className="text-slate-600 truncate">
                                        {c.email || 'no email'} · {c.phone || 'no phone'}
                                      </span>
                                    </div>
                                    <div className="text-[11px] text-slate-500">
                                      {c.resumeFileName ? `CV: ${c.resumeFileName}` : c.source || 'manual'}
                                      {c.uploaderName ? ` · by ${c.uploaderName}` : ''}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {duplicatesPreview.reviewGroups.length > 0 && (
                        <div className="space-y-3">
                          <div>
                            <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-700">
                              Same-Name Profiles to Review (Different Email / Phone)
                            </h4>
                            <p className="text-[11px] text-slate-500">
                              Review these side-by-side (e.g. OCR typo or alternate phone) and click Merge Only if it is the same person.
                            </p>
                          </div>
                          {duplicatesPreview.reviewGroups.map((grp) => (
                            <div
                              key={`review:${grp.matchKey}`}
                              className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5"
                            >
                              <div className="flex items-center justify-between gap-3">
                                <div className="text-xs font-bold text-slate-900">
                                  {grp.primaryName || grp.matchKey} ({grp.candidates.length} profiles)
                                </div>
                                <button
                                  type="button"
                                  disabled={mergingGroupKey === grp.matchKey}
                                  onClick={() => handleMergeReviewGroup(grp, grp.primaryCandidateId)}
                                  className="px-3 py-1.5 rounded-lg bg-[#3563E9] hover:bg-[#2851D6] text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                                >
                                  {mergingGroupKey === grp.matchKey
                                    ? 'Merging...'
                                    : `Merge into ${grp.candidates[0]?.candidateCode || 'Primary'}`}
                                </button>
                              </div>
                              <div className="space-y-1.5">
                                {grp.candidates.map((c, idx) => (
                                  <div
                                    key={c.id}
                                    className="flex flex-wrap items-center justify-between gap-2 text-xs bg-white px-3 py-2 rounded-lg border border-slate-200/80"
                                  >
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span
                                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                          idx === 0
                                            ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                            : 'bg-slate-100 text-slate-600'
                                        }`}
                                      >
                                        {idx === 0 ? 'PRIMARY' : 'DUPLICATE'}
                                      </span>
                                      <span className="font-bold text-slate-800">{c.candidateCode || c.id.slice(0, 8)}</span>
                                      <span className="text-slate-600 truncate">
                                        {c.email || 'no email'} · {c.phone || 'no phone'}
                                      </span>
                                    </div>
                                    <div className="text-[11px] text-slate-500">
                                      {c.resumeFileName ? `CV: ${c.resumeFileName}` : c.source || 'manual'}
                                      {c.uploaderName ? ` · by ${c.uploaderName}` : ''}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </>
              ) : null}
            </div>

            <div className="flex justify-end gap-2.5 px-6 py-3.5 border-t border-slate-100 bg-slate-50/70">
              <button
                type="button"
                onClick={loadDuplicatesPreview}
                disabled={duplicatesLoading || duplicatesCleaning}
                className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
              >
                Rescan
              </button>
              <button
                type="button"
                onClick={() => setShowDuplicatesModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-slate-800 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
