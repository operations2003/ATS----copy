'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Header from '@/components/Header';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';

type CanonicalField = {
  key: string;
  label: string;
  required?: boolean;
};

type DuplicateResolutionAction = 'SKIP' | 'MERGE_FILL' | 'CREATE_APPLICATION_ONLY';

type MappedRow = {
  name: string;
  rawEmail?: string;
  normalizedEmail: string | null;
  rawPhone?: string;
  normalizedPhone: string | null;
  location: string | null;
  skills: string[];
  jobCode: string | null;
  clientName: string | null;
  jobTitle: string | null;
  rawStage?: string;
  normalizedStage: string;
  recruiterEmail: string | null;
};

type PreviewRow = {
  rowIndex: number;
  mapped: MappedRow;
};

type ValidatedRow = {
  rowIndex: number;
  mapped: MappedRow;
  matchedJob?: { id: string; jobCode?: string | null; position?: string; client?: string } | null;
  duplicateType: 'NONE' | 'IN_SHEET' | 'EXISTING_DB';
  duplicateMatch?: {
    firstRowIndex?: number;
    candidateId?: string;
    candidateCode?: string;
    matchedBy?: string;
  } | null;
  errors: string[];
  warnings: string[];
  status: 'VALID' | 'DUPLICATE' | 'ERROR';
};

type UatCheckResult = {
  id: number;
  name: string;
  status: 'PASSED' | 'FAILED';
  detail: string;
  ms: number;
};

type MigrationBatch = {
  id: string;
  batchCode: string;
  organizationId: string;
  targetOrganizationId?: string | null;
  environmentMode: string;
  parallelSheetsActive: boolean;
  sourceName: string;
  fileName: string;
  fileType: string;
  sheetNames: string[];
  activeSheet?: string | null;
  status: string;
  sourceRowCount: number;
  rawHeaders: string[];
  columnMapping?: Record<string, string> | null;
  validationReport?: {
    totalRows: number;
    validCount: number;
    duplicateCount: number;
    inFileDuplicateCount: number;
    existingDbDuplicateCount: number;
    errorCount: number;
    normalizedEmailCount: number;
    normalizedPhoneCount: number;
    unmatchedJobCount: number;
    createMissingJobs?: boolean;
    rows: ValidatedRow[];
  } | null;
  duplicateResolutions?: Record<string, DuplicateResolutionAction> | null;
  importSummary?: {
    targetOrganizationId: string;
    environmentMode: string;
    parallelSheetsActive: boolean;
    sourceRowCount: number;
    candidatesCreated: number;
    existingCandidatesMergedOrLinked: number;
    duplicatesSkipped: number;
    errorRowsSkipped: number;
    applicationsCreated: number;
    jobsCreated: number;
    offersCreated: number;
  } | null;
  reconciliationReport?: {
    reconciledAt: string;
    sourceRowCount: number;
    accountedRows: number;
    discrepancy: number;
    passed: boolean;
    liveDbCounts: {
      activeCandidates: number;
      activeJobs: number;
      activeApplications: number;
      activeOffers: number;
    };
    integrityChecks: {
      zeroRowDiscrepancy: boolean;
      zeroOrphanApplications: boolean;
      zeroDuplicateCanonicalKeys: boolean;
      orphanApplicationsCount: number;
      duplicateCanonicalKeysCount: number;
    };
  } | null;
  uatResults?: {
    executedAt: string;
    uatOrganizationId: string;
    totalChecks: number;
    passedCount: number;
    failedCount: number;
    overallStatus: 'PASSED' | 'FAILED';
    checks: UatCheckResult[];
  } | null;
  uploadedByEmail?: string | null;
  cutoverApprovedAt?: string | null;
  createdAt: string;
};

const STEPS = [
  { id: 1, label: '1. Upload Sheet' },
  { id: 2, label: '2. Map & Preview' },
  { id: 3, label: '3. Validate & Dedupe' },
  { id: 4, label: '4. Test Import & Reconcile' },
  { id: 5, label: '5. 13-Point UAT & Backup' },
];

export default function MigrationWorkbenchPage() {
  const { token, user } = useAuth();
  const [activeStep, setActiveStep] = useState<number>(1);
  const [batches, setBatches] = useState<MigrationBatch[]>([]);
  const [batch, setBatch] = useState<MigrationBatch | null>(null);
  const [fields, setFields] = useState<CanonicalField[]>([]);
  const [previewRows, setPreviewRows] = useState<PreviewRow[]>([]);
  const [columnMapping, setColumnMapping] = useState<Record<string, string>>({});
  const [resolutions, setResolutions] = useState<Record<string, DuplicateResolutionAction>>({});
  const [createMissingJobs, setCreateMissingJobs] = useState<boolean>(true);
  const [environmentMode, setEnvironmentMode] = useState<'PARALLEL_TEST' | 'PRODUCTION'>('PARALLEL_TEST');
  const [sourceName, setSourceName] = useState<string>('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

  const [loading, setLoading] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [successMsg, setSuccessMsg] = useState<string>('');

  const loadInitial = async () => {
    if (!token) return;
    setLoading(true);
    try {
      const [fieldsRes, batchesRes] = await Promise.all([
        fetchApi<{ fields: CanonicalField[] }>('/migration/fields', {}, token),
        fetchApi<{ batches: MigrationBatch[] }>('/migration/batches', {}, token),
      ]);
      setFields(fieldsRes.fields || []);
      setBatches(batchesRes.batches || []);
      if (batchesRes.batches?.length && !batch) {
        await selectBatch(batchesRes.batches[0].id);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load migration workbench.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadInitial();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const selectBatch = async (id: string) => {
    if (!token) return;
    setErrorMsg('');
    setBusyAction('Loading batch...');
    try {
      const res = await fetchApi<{
        batch: MigrationBatch;
        previewRows: PreviewRow[];
        fields: CanonicalField[];
      }>(`/migration/${id}`, {}, token);
      setBatch(res.batch);
      setPreviewRows(res.previewRows || []);
      if (res.fields?.length) setFields(res.fields);
      setColumnMapping(res.batch.columnMapping || {});
      setResolutions(res.batch.duplicateResolutions || {});
      if (res.batch.validationReport?.createMissingJobs !== undefined) {
        setCreateMissingJobs(Boolean(res.batch.validationReport.createMissingJobs));
      }
      if (res.batch.uatResults) setActiveStep(5);
      else if (res.batch.importSummary || res.batch.reconciliationReport) setActiveStep(4);
      else if (res.batch.validationReport) setActiveStep(3);
      else setActiveStep(2);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load batch detail.');
    } finally {
      setBusyAction('');
    }
  };

  const handleDownloadBlob = async (apiPath: string, fallbackName: string) => {
    if (!token) return;
    setErrorMsg('');
    try {
      const res = await fetch(apiPath, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || `Download failed (${res.status})`);
      }
      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') || '';
      const match = /filename="?([^"]+)"?/.exec(disp);
      const filename = match?.[1] || fallbackName;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Download failed.');
    }
  };

  const handleUploadSpreadsheet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !selectedFile) {
      setErrorMsg('Please select a .csv, .xlsx, or .xls Google Sheets export file.');
      return;
    }
    setErrorMsg('');
    setSuccessMsg('');
    setBusyAction('Parsing spreadsheet...');
    try {
      const fd = new FormData();
      fd.append('file', selectedFile);
      fd.append('environmentMode', environmentMode);
      if (sourceName.trim()) fd.append('sourceName', sourceName.trim());

      const res = await fetch('/api/migration/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload failed.');

      setBatch(data.batch);
      setPreviewRows(data.previewRows || []);
      setColumnMapping(data.batch?.columnMapping || {});
      setResolutions({});
      if (data.fields?.length) setFields(data.fields);
      setSuccessMsg(
        `Uploaded ${data.batch.fileName} (${data.batch.sourceRowCount} rows) as ${data.batch.batchCode}. Google Sheets parallel mode remains active.`
      );
      setActiveStep(2);

      const listRes = await fetchApi<{ batches: MigrationBatch[] }>('/migration/batches', {}, token);
      setBatches(listRes.batches || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Spreadsheet upload failed.');
    } finally {
      setBusyAction('');
    }
  };

  const handleSaveMappingAndPreview = async () => {
    if (!token || !batch) return;
    setErrorMsg('');
    setSuccessMsg('');
    setBusyAction('Updating preview...');
    try {
      const res = await fetchApi<{ batch: MigrationBatch; previewRows: PreviewRow[] }>(
        `/migration/${batch.id}/preview`,
        {
          method: 'POST',
          body: JSON.stringify({ columnMapping }),
        },
        token
      );
      setBatch(res.batch);
      setPreviewRows(res.previewRows || []);
      setSuccessMsg('Column mapping saved and live preview updated.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update preview.');
    } finally {
      setBusyAction('');
    }
  };

  const handleValidateBatch = async () => {
    if (!token || !batch) return;
    setErrorMsg('');
    setSuccessMsg('');
    setBusyAction('Normalizing & validating rows...');
    try {
      const res = await fetchApi<{ batch: MigrationBatch }>(
        `/migration/${batch.id}/validate`,
        {
          method: 'POST',
          body: JSON.stringify({ columnMapping, createMissingJobs }),
        },
        token
      );
      setBatch(res.batch);
      setResolutions(res.batch.duplicateResolutions || {});
      setActiveStep(3);
      setSuccessMsg('Validation & duplicate detection complete.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Validation failed.');
    } finally {
      setBusyAction('');
    }
  };

  const handleSaveResolutions = async () => {
    if (!token || !batch) return;
    setErrorMsg('');
    setBusyAction('Saving duplicate resolutions...');
    try {
      const res = await fetchApi<{ batch: MigrationBatch }>(
        `/migration/${batch.id}/resolve-duplicates`,
        {
          method: 'POST',
          body: JSON.stringify({ resolutions }),
        },
        token
      );
      setBatch(res.batch);
      setSuccessMsg('Duplicate resolutions saved.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save resolutions.');
    } finally {
      setBusyAction('');
    }
  };

  const handleExecuteImport = async () => {
    if (!token || !batch) return;
    setErrorMsg('');
    setSuccessMsg('');
    setBusyAction('Importing into isolated test workspace...');
    try {
      const res = await fetchApi<{ batch: MigrationBatch }>(
        `/migration/${batch.id}/import`,
        {
          method: 'POST',
          body: JSON.stringify({ resolutions, createMissingJobs }),
        },
        token
      );
      setBatch(res.batch);
      setActiveStep(4);
      setSuccessMsg(
        `Import finished into ${res.batch.targetOrganizationId || res.batch.organizationId}. Next: Run Mathematical Reconciliation.`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Import failed.');
    } finally {
      setBusyAction('');
    }
  };

  const handleReconcile = async () => {
    if (!token || !batch) return;
    setErrorMsg('');
    setSuccessMsg('');
    setBusyAction('Running record reconciliation...');
    try {
      const res = await fetchApi<{ batch: MigrationBatch }>(
        `/migration/${batch.id}/reconcile`,
        { method: 'POST', body: JSON.stringify({}) },
        token
      );
      setBatch(res.batch);
      setSuccessMsg(
        res.batch.reconciliationReport?.passed
          ? 'Reconciliation PASSED: 0 row discrepancy, 0 orphan applications, 0 duplicate canonical keys.'
          : 'Reconciliation completed with warnings.'
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Reconciliation failed.');
    } finally {
      setBusyAction('');
    }
  };

  const handleRunUat = async () => {
    if (!token || !batch) return;
    setErrorMsg('');
    setSuccessMsg('');
    setBusyAction('Executing 13-point automated UAT suite...');
    try {
      const res = await fetchApi<{ batch: MigrationBatch }>(
        `/migration/${batch.id}/run-uat`,
        { method: 'POST', body: JSON.stringify({}) },
        token
      );
      setBatch(res.batch);
      setActiveStep(5);
      const uat = res.batch.uatResults;
      setSuccessMsg(
        uat?.overallStatus === 'PASSED'
          ? `13-Point Acceptance Testing PASSED (${uat.passedCount}/${uat.totalChecks}).`
          : `UAT completed: ${uat?.passedCount || 0}/${uat?.totalChecks || 13} passed.`
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to run UAT.');
    } finally {
      setBusyAction('');
    }
  };

  const handleRollback = async () => {
    if (!token || !batch) return;
    if (
      !window.confirm(
        `Soft-rollback test-imported records from ${batch.batchCode}? Your original historical data and uploaded spreadsheet remain untouched.`
      )
    ) {
      return;
    }
    setErrorMsg('');
    setSuccessMsg('');
    setBusyAction('Rolling back batch records...');
    try {
      const res = await fetchApi<{ batch: MigrationBatch }>(
        `/migration/${batch.id}/rollback`,
        { method: 'POST', body: JSON.stringify({}) },
        token
      );
      setBatch(res.batch);
      setSuccessMsg(`Batch ${batch.batchCode} rolled back cleanly. Historical records preserved.`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Rollback failed.');
    } finally {
      setBusyAction('');
    }
  };

  const handleApproveCutover = async (parallelSheetsActive: boolean) => {
    if (!token || !batch) return;
    setErrorMsg('');
    setSuccessMsg('');
    setBusyAction('Updating cutover state...');
    try {
      const res = await fetchApi<{ batch: MigrationBatch }>(
        `/migration/${batch.id}/cutover`,
        {
          method: 'PATCH',
          body: JSON.stringify({ parallelSheetsActive }),
        },
        token
      );
      setBatch(res.batch);
      setSuccessMsg(
        parallelSheetsActive
          ? 'Google Sheets Parallel Mode re-enabled.'
          : 'Controlled cutover readiness approved after Reconciliation + 13-Point UAT PASSED!'
      );
    } catch (err: any) {
      setErrorMsg(err?.message || 'Cutover gate failed.');
    } finally {
      setBusyAction('');
    }
  };

  const duplicateRows = useMemo(
    () => (batch?.validationReport?.rows || []).filter((r) => r.duplicateType !== 'NONE'),
    [batch]
  );

  const errorRows = useMemo(
    () => (batch?.validationReport?.rows || []).filter((r) => r.errors.length > 0),
    [batch]
  );

  const userRole = String(user?.role || '').toUpperCase();
  const isAuthorized =
    userRole.includes('ADMIN') || userRole.includes('MANAGER') || userRole === 'SUPER_ADMIN';

  return (
    <div className="min-h-screen flex flex-col bg-[#F8FAFC] text-[#0F172A]">
      <Header />
      <main className="flex-1 max-w-7xl mx-auto w-full px-4 sm:px-6 lg:px-8 py-8 space-y-6">
          {/* Page Header + Parallel Safety Banner */}
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div>
              <h1 className="text-2xl font-bold text-slate-900">
                Google Sheets Migration & Reconciliation
              </h1>
              <p className="text-sm text-slate-600 mt-1">
                Controlled CSV/XLSX import, normalization, duplicate resolution, mathematical reconciliation, and 13-point UAT.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  handleDownloadBlob('/api/migration/template?format=xlsx', 'HireIQ_Migration_Template.xlsx')
                }
                className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
              >
                Download .XLSX Template
              </button>
              <button
                type="button"
                onClick={() =>
                  handleDownloadBlob('/api/migration/template?format=csv', 'HireIQ_Migration_Template.csv')
                }
                className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
              >
                Download .CSV Template
              </button>
            </div>
          </div>

          <div
            className={`rounded-xl border px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
              batch?.parallelSheetsActive === false
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            <div className="text-sm">
              <span className="font-semibold">
                {batch?.parallelSheetsActive === false
                  ? 'Controlled Cutover Approved:'
                  : 'Parallel Run Active (Google Sheets Safe Mode):'}
              </span>{' '}
              {batch?.parallelSheetsActive === false
                ? 'Reconciliation & 13-Point UAT have passed and Admin approved cutover.'
                : 'Keep existing ATS & Google Sheets running in parallel until Reconciliation (0 discrepancy) & 13-Point UAT pass. Historical data is never deleted.'}
            </div>
            {batch && (
              <span className="text-xs font-mono px-2.5 py-1 rounded-md bg-white/80 border border-current/20">
                {batch.batchCode} • {batch.environmentMode} • {batch.status}
              </span>
            )}
          </div>

          {!isAuthorized && !loading && (
            <div className="rounded-xl bg-red-50 border border-red-200 p-4 text-sm text-red-700">
              Only Admin or Manager accounts can run Google Sheets migrations.
            </div>
          )}

          {errorMsg && (
            <div className="rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">
              {errorMsg}
            </div>
          )}
          {successMsg && (
            <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-sm text-emerald-800">
              {successMsg}
            </div>
          )}
          {busyAction && (
            <div className="rounded-xl bg-blue-50 border border-blue-200 px-4 py-2.5 text-sm text-blue-800 font-medium">
              {busyAction}
            </div>
          )}

          {/* Stepper */}
          <div className="bg-white rounded-xl border border-slate-200 p-2 flex flex-wrap gap-2">
            {STEPS.map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => setActiveStep(st.id)}
                className={`px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                  activeStep === st.id
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {st.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Sidebar: Recent Batches */}
            <div className="lg:col-span-3 space-y-3">
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-semibold text-slate-900">Migration Batches</h2>
                  <button
                    type="button"
                    onClick={() => setActiveStep(1)}
                    className="text-xs font-medium text-blue-600 hover:underline"
                  >
                    + New Upload
                  </button>
                </div>
                {batches.length === 0 ? (
                  <p className="text-xs text-slate-500">No batches uploaded yet.</p>
                ) : (
                  <div className="space-y-2 max-h-[520px] overflow-y-auto pr-1">
                    {batches.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => selectBatch(b.id)}
                        className={`w-full text-left p-2.5 rounded-lg border text-xs transition-colors ${
                          batch?.id === b.id
                            ? 'border-blue-500 bg-blue-50'
                            : 'border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center justify-between font-semibold text-slate-900">
                          <span>{b.batchCode}</span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-700">
                            {b.status}
                          </span>
                        </div>
                        <div className="text-slate-600 truncate mt-0.5">{b.fileName}</div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {b.sourceRowCount} rows • {b.environmentMode}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Main Workspace */}
            <div className="lg:col-span-9 space-y-6">
              {/* STEP 1: CSV / XLSX UPLOAD */}
              {activeStep === 1 && (
                <form
                  onSubmit={handleUploadSpreadsheet}
                  className="bg-white rounded-xl border border-slate-200 p-6 space-y-5"
                >
                  <div>
                    <h2 className="text-lg font-semibold text-slate-900">
                      Step 1: Upload Google Sheets Export (CSV / XLSX)
                    </h2>
                    <p className="text-sm text-slate-500 mt-1">
                      Export your Google Sheet as <code>.xlsx</code> or <code>.csv</code>. Default mode imports safely into an isolated Parallel Test workspace.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Tracker / Source Name
                      </label>
                      <input
                        type="text"
                        value={sourceName}
                        onChange={(e) => setSourceName(e.target.value)}
                        placeholder="e.g. Q4 Master Recruitment Sheet"
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm text-slate-900"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Target Environment
                      </label>
                      <select
                        value={environmentMode}
                        onChange={(e) =>
                          setEnvironmentMode(
                            e.target.value === 'PRODUCTION' ? 'PRODUCTION' : 'PARALLEL_TEST'
                          )
                        }
                        className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm text-slate-900 bg-white"
                      >
                        <option value="PARALLEL_TEST">
                          Isolated Test Environment (Recommended — keeps Sheets & Prod untouched)
                        </option>
                        <option value="PRODUCTION">
                          Controlled Production Import (Additive — preserves historical records)
                        </option>
                      </select>
                    </div>
                  </div>

                  <div className="border-2 border-dashed border-slate-300 rounded-xl p-6 text-center bg-slate-50">
                    <input
                      type="file"
                      accept=".csv,.xlsx,.xls"
                      onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                      className="block mx-auto text-sm text-slate-700"
                    />
                    <p className="text-xs text-slate-500 mt-2">
                      Supports <code>.csv</code>, <code>.xlsx</code>, <code>.xls</code> up to 15 MB.
                    </p>
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={!selectedFile || Boolean(busyAction)}
                      className="px-5 py-2.5 rounded-lg bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50"
                    >
                      Upload & Auto-Map Columns →
                    </button>
                  </div>
                </form>
              )}

              {/* STEP 2: COLUMN MAPPING & DATA PREVIEW */}
              {activeStep === 2 && batch && (
                <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-6">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-semibold text-slate-900">
                        Step 2: Column Mapping & Live Normalization Preview
                      </h2>
                      <p className="text-xs text-slate-500 mt-0.5">
                        File: <strong>{batch.fileName}</strong> • Sheet: <strong>{batch.activeSheet || 'Default'}</strong> • {batch.sourceRowCount} rows
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={handleSaveMappingAndPreview}
                        className="px-3.5 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Refresh Preview
                      </button>
                      <button
                        type="button"
                        onClick={handleValidateBatch}
                        className="px-4 py-2 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700"
                      >
                        Validate & Detect Duplicates →
                      </button>
                    </div>
                  </div>

                  {/* Mapping Grid */}
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 bg-slate-50 p-4 rounded-xl border border-slate-200">
                    {(batch.rawHeaders || []).map((header) => (
                      <div key={header} className="bg-white p-2.5 rounded-lg border border-slate-200">
                        <div className="text-[11px] font-semibold text-slate-500 truncate mb-1">
                          Sheet Header: <span className="text-slate-900">{header}</span>
                        </div>
                        <select
                          value={columnMapping[header] || ''}
                          onChange={(e) =>
                            setColumnMapping((prev) => ({ ...prev, [header]: e.target.value }))
                          }
                          className="w-full px-2 py-1.5 rounded border border-slate-300 text-xs text-slate-900 bg-white"
                        >
                          <option value="">— Ignore Column —</option>
                          {fields.map((f) => (
                            <option key={f.key} value={f.key}>
                              {f.label} {f.required ? '*' : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>

                  {/* Preview Table */}
                  <div>
                    <h3 className="text-sm font-semibold text-slate-800 mb-2">
                      Normalized Preview (First {previewRows.length} rows)
                    </h3>
                    <div className="overflow-x-auto border border-slate-200 rounded-xl">
                      <table className="min-w-full divide-y divide-slate-200 text-xs">
                        <thead className="bg-slate-50 text-slate-600">
                          <tr>
                            <th className="px-3 py-2 text-left">Row</th>
                            <th className="px-3 py-2 text-left">Candidate</th>
                            <th className="px-3 py-2 text-left">Normalized Email</th>
                            <th className="px-3 py-2 text-left">Normalized Phone</th>
                            <th className="px-3 py-2 text-left">Job / Client</th>
                            <th className="px-3 py-2 text-left">Stage</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 bg-white">
                          {previewRows.map((r) => (
                            <tr key={r.rowIndex}>
                              <td className="px-3 py-2 font-mono text-slate-500">#{r.rowIndex}</td>
                              <td className="px-3 py-2 font-medium text-slate-900">{r.mapped?.name || '—'}</td>
                              <td className="px-3 py-2 text-slate-700">{r.mapped?.normalizedEmail || '—'}</td>
                              <td className="px-3 py-2 font-mono text-slate-700">{r.mapped?.normalizedPhone || '—'}</td>
                              <td className="px-3 py-2 text-slate-700">
                                {r.mapped?.jobCode || r.mapped?.jobTitle || '—'}{' '}
                                {r.mapped?.clientName ? `(${r.mapped.clientName})` : ''}
                              </td>
                              <td className="px-3 py-2">
                                <span className="px-2 py-0.5 rounded bg-blue-50 text-blue-700 font-medium">
                                  {r.mapped?.normalizedStage || 'NEW_CV'}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 3: VALIDATION, ERRORS & DUPLICATE RESOLUTION */}
              {activeStep === 3 && batch && (
                <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-6">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-semibold text-slate-900">
                        Step 3: Validation, Relationship Check & Duplicate Resolution
                      </h2>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Review normalized emails/phones, resolve duplicates, and decide how missing jobs should be handled.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="flex items-center gap-1.5 text-xs text-slate-700 bg-slate-100 px-3 py-2 rounded-lg">
                        <input
                          type="checkbox"
                          checked={createMissingJobs}
                          onChange={(e) => setCreateMissingJobs(e.target.checked)}
                        />
                        Auto-create stub jobs for unmatched job rows
                      </label>
                      <button
                        type="button"
                        onClick={handleValidateBatch}
                        className="px-3 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Re-Validate
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadBlob(
                            `/api/migration/${batch.id}/report/export`,
                            `${batch.batchCode}_validation.csv`
                          )
                        }
                        className="px-3 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Export Errors CSV
                      </button>
                    </div>
                  </div>

                  {batch.validationReport && (
                    <>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                        <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                          <div className="text-xs text-slate-500">Total Source Rows</div>
                          <div className="text-xl font-bold text-slate-900">
                            {batch.validationReport.totalRows}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
                          <div className="text-xs text-emerald-700">Valid Clean Rows</div>
                          <div className="text-xl font-bold text-emerald-900">
                            {batch.validationReport.validCount}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
                          <div className="text-xs text-amber-700">Duplicates Found</div>
                          <div className="text-xl font-bold text-amber-900">
                            {batch.validationReport.duplicateCount}
                            <span className="text-xs font-normal ml-1">
                              ({batch.validationReport.inFileDuplicateCount} sheet /{' '}
                              {batch.validationReport.existingDbDuplicateCount} DB)
                            </span>
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-red-50 border border-red-200">
                          <div className="text-xs text-red-700">Error Rows</div>
                          <div className="text-xl font-bold text-red-900">
                            {batch.validationReport.errorCount}
                          </div>
                        </div>
                      </div>

                      {/* Duplicate Resolution Table */}
                      {duplicateRows.length > 0 && (
                        <div>
                          <div className="flex items-center justify-between mb-2">
                            <h3 className="text-sm font-semibold text-slate-800">
                              Duplicate Candidates Detected ({duplicateRows.length})
                            </h3>
                            <button
                              type="button"
                              onClick={handleSaveResolutions}
                              className="px-3 py-1.5 rounded-lg border border-blue-600 text-xs font-semibold text-blue-600 hover:bg-blue-50"
                            >
                              Save Resolutions
                            </button>
                          </div>
                          <div className="overflow-x-auto border border-slate-200 rounded-xl">
                            <table className="min-w-full divide-y divide-slate-200 text-xs">
                              <thead className="bg-slate-50 text-slate-600">
                                <tr>
                                  <th className="px-3 py-2 text-left">Row</th>
                                  <th className="px-3 py-2 text-left">Name</th>
                                  <th className="px-3 py-2 text-left">Email / Phone</th>
                                  <th className="px-3 py-2 text-left">Duplicate Source</th>
                                  <th className="px-3 py-2 text-left">Resolution Strategy</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {duplicateRows.map((r) => (
                                  <tr key={r.rowIndex}>
                                    <td className="px-3 py-2 font-mono">#{r.rowIndex}</td>
                                    <td className="px-3 py-2 font-medium text-slate-900">{r.mapped?.name}</td>
                                    <td className="px-3 py-2 text-slate-600">
                                      {r.mapped?.normalizedEmail || '—'} / {r.mapped?.normalizedPhone || '—'}
                                    </td>
                                    <td className="px-3 py-2">
                                      <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                                        {r.duplicateType === 'IN_SHEET'
                                          ? `Matches Sheet Row #${r.duplicateMatch?.firstRowIndex ?? '?'}`
                                          : `Matches DB ${r.duplicateMatch?.candidateCode || 'Candidate'}`}
                                      </span>
                                    </td>
                                    <td className="px-3 py-2">
                                      <select
                                        value={resolutions[String(r.rowIndex)] || 'SKIP'}
                                        onChange={(e) =>
                                          setResolutions((prev) => ({
                                            ...prev,
                                            [String(r.rowIndex)]: e.target.value as DuplicateResolutionAction,
                                          }))
                                        }
                                        className="px-2 py-1 rounded border border-slate-300 bg-white text-xs"
                                      >
                                        <option value="SKIP">Skip duplicate row</option>
                                        <option value="MERGE_FILL">
                                          Merge missing fields & link application if new job
                                        </option>
                                        <option value="CREATE_APPLICATION_ONLY">
                                          Keep permanent profile & create new Job Application
                                        </option>
                                      </select>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}

                      {/* Error Rows */}
                      {errorRows.length > 0 && (
                        <div>
                          <h3 className="text-sm font-semibold text-red-700 mb-2">
                            Rows With Validation Errors ({errorRows.length} — skipped safely during import)
                          </h3>
                          <div className="overflow-x-auto border border-red-200 rounded-xl">
                            <table className="min-w-full divide-y divide-red-100 text-xs">
                              <thead className="bg-red-50 text-red-700">
                                <tr>
                                  <th className="px-3 py-2 text-left">Row</th>
                                  <th className="px-3 py-2 text-left">Name</th>
                                  <th className="px-3 py-2 text-left">Errors</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-red-100 bg-white">
                                {errorRows.map((r) => (
                                  <tr key={r.rowIndex}>
                                    <td className="px-3 py-2 font-mono">#{r.rowIndex}</td>
                                    <td className="px-3 py-2">{r.mapped?.name || '(Empty)'}</td>
                                    <td className="px-3 py-2 text-red-700">{r.errors.join(' | ')}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}

                      <div className="flex justify-end gap-3 pt-2">
                        <button
                          type="button"
                          disabled={
                            Boolean(busyAction) ||
                            batch.status === 'IMPORTED' ||
                            batch.status === 'RECONCILED' ||
                            batch.status === 'UAT_PASSED'
                          }
                          onClick={handleExecuteImport}
                          className="px-5 py-2.5 rounded-lg bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 disabled:opacity-50"
                        >
                          {batch.importSummary
                            ? 'Already Imported'
                            : `Import into ${batch.environmentMode === 'PARALLEL_TEST' ? 'Isolated Test Env' : 'Controlled Production'} →`}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* STEP 4: MIGRATION SUMMARY & RECONCILIATION */}
              {activeStep === 4 && batch && (
                <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-6">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-semibold text-slate-900">
                        Step 4: Migration Summary & Mathematical Reconciliation
                      </h2>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Target Workspace: <code>{batch.targetOrganizationId || batch.organizationId}</code>
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={handleReconcile}
                        disabled={!batch.importSummary || Boolean(busyAction)}
                        className="px-4 py-2 rounded-lg bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 disabled:opacity-50"
                      >
                        Run Mathematical Reconciliation
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadBlob(
                            `/api/migration/${batch.id}/report/export`,
                            `${batch.batchCode}_reconciliation.csv`
                          )
                        }
                        className="px-3 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Download Reconciliation CSV
                      </button>
                    </div>
                  </div>

                  {batch.importSummary && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                        <div className="text-xs text-slate-500">Candidates Created</div>
                        <div className="text-xl font-bold text-slate-900">
                          {batch.importSummary.candidatesCreated}
                        </div>
                      </div>
                      <div className="p-3 rounded-xl bg-blue-50 border border-blue-200">
                        <div className="text-xs text-blue-700">Merged / Linked</div>
                        <div className="text-xl font-bold text-blue-900">
                          {batch.importSummary.existingCandidatesMergedOrLinked}
                        </div>
                      </div>
                      <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200">
                        <div className="text-xs text-indigo-700">Applications Created</div>
                        <div className="text-xl font-bold text-indigo-900">
                          {batch.importSummary.applicationsCreated}
                        </div>
                      </div>
                      <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
                        <div className="text-xs text-amber-700">Skipped / Error Rows</div>
                        <div className="text-xl font-bold text-amber-900">
                          {batch.importSummary.duplicatesSkipped + batch.importSummary.errorRowsSkipped}
                        </div>
                      </div>
                    </div>
                  )}

                  {batch.reconciliationReport && (
                    <div
                      className={`rounded-xl border p-5 space-y-3 ${
                        batch.reconciliationReport.passed
                          ? 'bg-emerald-50 border-emerald-200'
                          : 'bg-red-50 border-red-200'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <h3 className="text-base font-bold text-slate-900">
                          Reconciliation Status:{' '}
                          {batch.reconciliationReport.passed ? 'PASSED (100% Reconciled)' : 'FAILED'}
                        </h3>
                        <span className="font-mono text-sm font-bold">
                          Discrepancy: {batch.reconciliationReport.discrepancy}
                        </span>
                      </div>
                      <div className="text-xs text-slate-700 font-mono bg-white/80 rounded-lg p-3 border border-slate-200">
                        Source Rows ({batch.reconciliationReport.sourceRowCount}) === Accounted Rows (
                        {batch.reconciliationReport.accountedRows}) = Created ({batch.importSummary?.candidatesCreated}) + Merged/Linked (
                        {batch.importSummary?.existingCandidatesMergedOrLinked}) + Duplicates Skipped (
                        {batch.importSummary?.duplicatesSkipped}) + Errors Skipped (
                        {batch.importSummary?.errorRowsSkipped})
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                        <div className="p-2.5 rounded-lg bg-white border border-slate-200">
                          Zero Row Discrepancy:{' '}
                          <strong>
                            {batch.reconciliationReport.integrityChecks.zeroRowDiscrepancy ? 'YES' : 'NO'}
                          </strong>
                        </div>
                        <div className="p-2.5 rounded-lg bg-white border border-slate-200">
                          Zero Orphan Applications:{' '}
                          <strong>
                            {batch.reconciliationReport.integrityChecks.zeroOrphanApplications
                              ? 'YES'
                              : `NO (${batch.reconciliationReport.integrityChecks.orphanApplicationsCount})`}
                          </strong>
                        </div>
                        <div className="p-2.5 rounded-lg bg-white border border-slate-200">
                          Zero Duplicate Canonical Keys:{' '}
                          <strong>
                            {batch.reconciliationReport.integrityChecks.zeroDuplicateCanonicalKeys
                              ? 'YES'
                              : `NO (${batch.reconciliationReport.integrityChecks.duplicateCanonicalKeysCount})`}
                          </strong>
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={handleRunUat}
                      disabled={Boolean(busyAction)}
                      className="px-5 py-2.5 rounded-lg bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50"
                    >
                      Proceed to 13-Point Acceptance Testing (UAT) →
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 5: 13-POINT UAT SUITE, BACKUP & RESTORE, CUTOVER GATE */}
              {activeStep === 5 && batch && (
                <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-6">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-semibold text-slate-900">
                        Step 5: Complete Post-Migration Acceptance Testing (UAT), Backup & Cutover
                      </h2>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Executes all 13 live end-to-end HireIQ checks in an isolated sandbox without modifying production or Google Sheets.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleRunUat}
                      disabled={Boolean(busyAction)}
                      className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {batch.uatResults ? 'Re-Run 13-Point UAT' : 'Run 13-Point UAT Suite'}
                    </button>
                  </div>

                  {batch.uatResults && (
                    <div className="space-y-4">
                      <div
                        className={`p-4 rounded-xl border flex items-center justify-between ${
                          batch.uatResults.overallStatus === 'PASSED'
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                            : 'bg-red-50 border-red-200 text-red-900'
                        }`}
                      >
                        <div className="font-semibold text-sm">
                          Acceptance Suite: {batch.uatResults.passedCount} / {batch.uatResults.totalChecks} Passed
                        </div>
                        <span className="text-xs font-mono">
                          Executed {new Date(batch.uatResults.executedAt).toLocaleString()}
                        </span>
                      </div>

                      <div className="overflow-x-auto border border-slate-200 rounded-xl">
                        <table className="min-w-full divide-y divide-slate-200 text-xs">
                          <thead className="bg-slate-50 text-slate-600">
                            <tr>
                              <th className="px-3 py-2 text-left">#</th>
                              <th className="px-3 py-2 text-left">Acceptance Scenario</th>
                              <th className="px-3 py-2 text-left">Result</th>
                              <th className="px-3 py-2 text-left">Observed Verification Detail</th>
                              <th className="px-3 py-2 text-right">Time</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 bg-white">
                            {batch.uatResults.checks.map((c) => (
                              <tr key={c.id}>
                                <td className="px-3 py-2 font-mono text-slate-500">{c.id}</td>
                                <td className="px-3 py-2 font-semibold text-slate-900">{c.name}</td>
                                <td className="px-3 py-2">
                                  <span
                                    className={`px-2 py-0.5 rounded font-semibold ${
                                      c.status === 'PASSED'
                                        ? 'bg-emerald-100 text-emerald-800'
                                        : 'bg-red-100 text-red-800'
                                    }`}
                                  >
                                    {c.status}
                                  </span>
                                </td>
                                <td className="px-3 py-2 text-slate-700">{c.detail}</td>
                                <td className="px-3 py-2 text-right font-mono text-slate-500">{c.ms}ms</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Backup, Restore & Controlled Cutover Controls */}
                  <div className="pt-4 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadBlob(
                            `/api/migration/${batch.id}/backup`,
                            `${batch.batchCode}_backup_snapshot.json`
                          )
                        }
                        className="px-3.5 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        Download Full JSON Backup
                      </button>
                      <button
                        type="button"
                        onClick={handleRollback}
                        disabled={!batch.importSummary || batch.status === 'ROLLED_BACK' || Boolean(busyAction)}
                        className="px-3.5 py-2 rounded-lg border border-red-300 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-40"
                      >
                        Rollback Batch Import (Safe Soft-Delete)
                      </button>
                    </div>

                    {userRole.includes('ADMIN') || userRole === 'SUPER_ADMIN' ? (
                      batch.parallelSheetsActive ? (
                        <button
                          type="button"
                          disabled={
                            !batch.reconciliationReport?.passed ||
                            batch.uatResults?.overallStatus !== 'PASSED' ||
                            Boolean(busyAction)
                          }
                          onClick={() => handleApproveCutover(false)}
                          className="px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:opacity-40"
                        >
                          Approve Controlled Cutover Readiness
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleApproveCutover(true)}
                          className="px-4 py-2 rounded-lg border border-amber-400 text-amber-800 text-xs font-semibold hover:bg-amber-50"
                        >
                          Re-Enable Google Sheets Parallel Mode
                        </button>
                      )
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          </div>
      </main>
    </div>
  );
}
