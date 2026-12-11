'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';

type AuditLogRow = {
  id: string;
  source?: string;
  userId?: string | null;
  userName?: string | null;
  userEmail?: string | null;
  userRole?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  recordAffected?: string | null;
  summary?: string | null;
  previousValue?: unknown;
  newValue?: unknown;
  timestamp: string;
};

type RolePermissionItem = {
  tier?: 'ADMIN' | 'MANAGER' | 'TEAM_LEAD' | 'RECRUITER';
  roleCode: 'ADMIN' | 'MANAGER' | 'TEAM_LEAD' | 'RECRUITER';
  code?: string;
  name: string;
  description: string;
  permissions: string[];
};

type SoftDeletedRecord = {
  entityType: string;
  id: string;
  label: string;
  deletedAt: string;
  deletedById?: string | null;
  deleteReason?: string | null;
};

const formatJsonInline = (val: unknown): string => {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
};

export default function AuditPage() {
  const { token, user } = useAuth();
  const [activeTab, setActiveTab] = useState<'logs' | 'roles' | 'deleted'>('logs');

  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [actionFilter, setActionFilter] = useState('ALL');
  const [entityFilter, setEntityFilter] = useState('ALL');
  const [loadingLogs, setLoadingLogs] = useState(true);
  const [logsError, setLogsError] = useState('');

  const [roles, setRoles] = useState<RolePermissionItem[]>([]);
  const [catalog, setCatalog] = useState<string[]>([]);
  const [selectedRoleCode, setSelectedRoleCode] = useState<'ADMIN' | 'MANAGER' | 'TEAM_LEAD' | 'RECRUITER'>('MANAGER');
  const [roleDraftPerms, setRoleDraftPerms] = useState<string[]>([]);
  const [savingRole, setSavingRole] = useState(false);
  const [roleBanner, setRoleBanner] = useState('');

  const [deletedRecords, setDeletedRecords] = useState<SoftDeletedRecord[]>([]);
  const [loadingDeleted, setLoadingDeleted] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [deletedBanner, setDeletedBanner] = useState('');

  const callerRole = String(user?.role || '').toUpperCase().trim();
  const isAdminUser =
    ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN'].includes(callerRole) ||
    ['operations@tasknera.com', 'admin@gmail.com'].includes(String(user?.email || '').toLowerCase().trim());

  const loadAuditLogs = async () => {
    if (!token) {
      setLoadingLogs(false);
      return;
    }
    setLoadingLogs(true);
    setLogsError('');
    try {
      const qs = new URLSearchParams({ limit: '250' });
      if (actionFilter !== 'ALL') qs.set('action', actionFilter);
      if (entityFilter !== 'ALL') qs.set('entityType', entityFilter);
      if (searchQuery.trim()) qs.set('search', searchQuery.trim());
      const res = await fetchApi<{ success?: boolean; logs?: AuditLogRow[]; error?: string }>(
        `/audit/logs?${qs.toString()}`,
        {},
        token
      );
      setLogs(Array.isArray(res?.logs) ? res.logs : []);
    } catch (err: any) {
      setLogsError(err?.message || 'Unable to load audit logs (check RBAC permissions).');
      setLogs([]);
    } finally {
      setLoadingLogs(false);
    }
  };

  const loadRoles = async () => {
    if (!token) return;
    try {
      const res = await fetchApi<{
        success?: boolean;
        roles?: Array<RolePermissionItem & { tier?: 'ADMIN' | 'MANAGER' | 'TEAM_LEAD' | 'RECRUITER' }>;
        allPermissions?: string[];
        permissionCatalog?: string[];
      }>('/audit/roles', {}, token);
      if (Array.isArray(res?.roles)) {
        const normalizedRoles: RolePermissionItem[] = res.roles.map((r) => ({
          ...r,
          roleCode: (r.tier || r.roleCode || 'RECRUITER') as RolePermissionItem['roleCode'],
        }));
        setRoles(normalizedRoles);
        const current = normalizedRoles.find((r) => r.roleCode === selectedRoleCode) || normalizedRoles[0];
        if (current) {
          setSelectedRoleCode(current.roleCode);
          setRoleDraftPerms(current.permissions || []);
        }
      }
      const catalogList = res?.allPermissions || res?.permissionCatalog;
      if (Array.isArray(catalogList)) {
        setCatalog(catalogList);
      }
    } catch (err: any) {
      setRoleBanner(err?.message || 'Unable to fetch role permissions.');
    }
  };

  const loadDeletedRecords = async () => {
    if (!token || !isAdminUser) return;
    setLoadingDeleted(true);
    setDeletedBanner('');
    try {
      const res = await fetchApi<{ success?: boolean; items?: SoftDeletedRecord[]; records?: SoftDeletedRecord[] }>(
        '/audit/deleted',
        {},
        token
      );
      const list = res?.items || res?.records;
      setDeletedRecords(Array.isArray(list) ? list : []);
    } catch (err: any) {
      setDeletedBanner(err?.message || 'Unable to load archived records.');
    } finally {
      setLoadingDeleted(false);
    }
  };

  useEffect(() => {
    loadAuditLogs();
  }, [token, actionFilter, entityFilter]);

  useEffect(() => {
    if (activeTab === 'roles' && roles.length === 0) {
      loadRoles();
    } else if (activeTab === 'deleted' && isAdminUser) {
      loadDeletedRecords();
    }
  }, [activeTab, token, isAdminUser]);

  const uniqueActions = useMemo(
    () => Array.from(new Set(logs.map((l) => l.action).filter(Boolean))).sort(),
    [logs]
  );

  const uniqueEntities = useMemo(
    () => Array.from(new Set(logs.map((l) => l.targetType).filter(Boolean) as string[])).sort(),
    [logs]
  );

  const visibleLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter((l) =>
      [l.userId, l.userName, l.userEmail, l.action, l.recordAffected, l.summary, formatJsonInline(l.previousValue), formatJsonInline(l.newValue)]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q))
    );
  }, [logs, searchQuery]);

  const groupedCatalog = useMemo(() => {
    const groups = new Map<string, string[]>();
    for (const perm of catalog) {
      const [mod] = perm.split('.');
      const arr = groups.get(mod) || [];
      arr.push(perm);
      groups.set(mod, arr);
    }
    return Array.from(groups.entries());
  }, [catalog]);

  const handleSelectRole = (roleCode: 'ADMIN' | 'MANAGER' | 'TEAM_LEAD' | 'RECRUITER') => {
    setSelectedRoleCode(roleCode);
    setRoleBanner('');
    const found = roles.find((r) => r.roleCode === roleCode);
    setRoleDraftPerms(found?.permissions || []);
  };

  const handleSaveRolePermissions = async () => {
    if (!token || !isAdminUser) return;
    setSavingRole(true);
    setRoleBanner('');
    try {
      await fetchApi(
        `/audit/roles/${selectedRoleCode}`,
        {
          method: 'PUT',
          body: JSON.stringify({ permissions: roleDraftPerms }),
        },
        token
      );
      setRoleBanner(`Updated permissions for ${selectedRoleCode} and recorded audit log.`);
      await loadRoles();
      await loadAuditLogs();
    } catch (err: any) {
      setRoleBanner(err?.message || 'Failed to update role permissions.');
    } finally {
      setSavingRole(false);
    }
  };

  const handleRestoreRecord = async (rec: SoftDeletedRecord) => {
    if (!token || !isAdminUser) return;
    setRestoringId(rec.id);
    setDeletedBanner('');
    try {
      await fetchApi(
        '/audit/restore',
        {
          method: 'POST',
          body: JSON.stringify({ entityType: rec.entityType, id: rec.id }),
        },
        token
      );
      setDeletedBanner(`Restored ${rec.entityType} (${rec.label}) cleanly.`);
      await Promise.all([loadDeletedRecords(), loadAuditLogs()]);
    } catch (err: any) {
      setDeletedBanner(err?.message || 'Failed to restore soft-deleted record.');
    } finally {
      setRestoringId(null);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F8FAFC] text-[#0F172A]">
      <Header />
      <main className="flex-1 max-w-7xl mx-auto w-full px-4 sm:px-6 lg:px-8 py-8 space-y-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">Security, RBAC &amp; Audit Logs</h1>
            <p className="text-xs text-slate-500 mt-1">
              Track user actions with previous/new state diffs, manage 4-tier role permissions, and recover soft-deleted records.
            </p>
          </div>
          <div className="flex items-center gap-2 bg-white border border-slate-200 rounded-xl p-1 shadow-xs">
            <button
              type="button"
              onClick={() => setActiveTab('logs')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                activeTab === 'logs' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Audit Logs ({visibleLogs.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('roles')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                activeTab === 'roles' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Role Permissions
            </button>
            {isAdminUser && (
              <button
                type="button"
                onClick={() => setActiveTab('deleted')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  activeTab === 'deleted' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Soft-Deleted Recovery
              </button>
            )}
          </div>
        </div>

        {activeTab === 'logs' && (
          <div className="space-y-4">
            <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-wrap items-center gap-3 shadow-xs">
              <input
                type="text"
                placeholder="Search user ID, email, action, record, or diff values..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="flex-1 min-w-[220px] px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <select
                value={actionFilter}
                onChange={(e) => setActionFilter(e.target.value)}
                className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700"
              >
                <option value="ALL">All Actions</option>
                {uniqueActions.map((act) => (
                  <option key={act} value={act}>
                    {act}
                  </option>
                ))}
              </select>
              <select
                value={entityFilter}
                onChange={(e) => setEntityFilter(e.target.value)}
                className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700"
              >
                <option value="ALL">All Records</option>
                {uniqueEntities.map((ent) => (
                  <option key={ent} value={ent}>
                    {ent}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={loadAuditLogs}
                className="px-3.5 py-2 bg-slate-900 text-white rounded-xl text-xs font-bold hover:bg-slate-800 cursor-pointer"
              >
                Refresh
              </button>
            </div>

            {logsError && (
              <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-700">
                {logsError}
              </div>
            )}

            <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                    <tr>
                      <th className="py-3 px-4">Timestamp</th>
                      <th className="py-3 px-4">User ID / Actor</th>
                      <th className="py-3 px-4">Action</th>
                      <th className="py-3 px-4">Record Affected</th>
                      <th className="py-3 px-4">Previous Value</th>
                      <th className="py-3 px-4">New Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {loadingLogs ? (
                      <tr>
                        <td colSpan={6} className="py-12 text-center text-slate-400">
                          Loading audit trail...
                        </td>
                      </tr>
                    ) : visibleLogs.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-12 text-center text-slate-400">
                          No audit log events match the selected filters.
                        </td>
                      </tr>
                    ) : (
                      visibleLogs.map((log) => (
                        <tr key={log.id} className="hover:bg-slate-50/70 align-top">
                          <td className="py-3 px-4 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                            {new Date(log.timestamp).toLocaleString()}
                          </td>
                          <td className="py-3 px-4">
                            <div className="font-bold text-slate-900">{log.userName || 'System'}</div>
                            <div className="text-[10px] text-slate-500 font-mono">
                              {log.userId ? `${log.userId.slice(0, 8)}...` : 'system'} · {log.userRole || 'ROLE'}
                            </div>
                          </td>
                          <td className="py-3 px-4">
                            <span className="inline-flex px-2 py-0.5 rounded-md text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
                              {log.action}
                            </span>
                            {log.summary && (
                              <div className="text-[11px] text-slate-600 mt-1 max-w-xs">{log.summary}</div>
                            )}
                          </td>
                          <td className="py-3 px-4 font-mono text-[11px] text-slate-700">
                            {log.recordAffected || `${log.targetType || 'Record'}${log.targetId ? `:${log.targetId}` : ''}`}
                          </td>
                          <td className="py-3 px-4 max-w-[220px]">
                            <pre className="text-[10px] font-mono bg-rose-50/70 text-rose-800 border border-rose-100 rounded-lg p-2 overflow-x-auto max-h-28">
                              {formatJsonInline(log.previousValue)}
                            </pre>
                          </td>
                          <td className="py-3 px-4 max-w-[220px]">
                            <pre className="text-[10px] font-mono bg-emerald-50/70 text-emerald-800 border border-emerald-100 rounded-lg p-2 overflow-x-auto max-h-28">
                              {formatJsonInline(log.newValue)}
                            </pre>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'roles' && (
          <div className="space-y-4">
            {roleBanner && (
              <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-xs font-semibold text-blue-800">
                {roleBanner}
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
              <div className="space-y-2">
                {roles.map((r) => (
                  <button
                    key={r.roleCode}
                    type="button"
                    onClick={() => handleSelectRole(r.roleCode)}
                    className={`w-full text-left p-4 rounded-2xl border transition-all cursor-pointer ${
                      selectedRoleCode === r.roleCode
                        ? 'bg-slate-900 text-white border-slate-900 shadow-sm'
                        : 'bg-white text-slate-800 border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="font-bold text-sm">{r.name}</div>
                    <div
                      className={`text-[11px] mt-1 ${
                        selectedRoleCode === r.roleCode ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {r.description}
                    </div>
                    <div className="text-[10px] font-mono mt-2 opacity-80">
                      {(r.permissions || []).length} permissions enabled
                    </div>
                  </button>
                ))}
              </div>

              <div className="lg:col-span-3 bg-white rounded-2xl border border-slate-200 p-5 space-y-5 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
                  <div>
                    <h2 className="text-base font-bold text-slate-900">
                      Module Permissions — {selectedRoleCode}
                    </h2>
                    <p className="text-xs text-slate-500">
                      {isAdminUser
                        ? selectedRoleCode === 'ADMIN'
                          ? 'Administrator retains full system access.'
                          : 'Toggle module permissions and save to enforce on backend APIs immediately.'
                        : 'Read-only view of configured RBAC policy.'}
                    </p>
                  </div>
                  {isAdminUser && selectedRoleCode !== 'ADMIN' && (
                    <button
                      type="button"
                      disabled={savingRole}
                      onClick={handleSaveRolePermissions}
                      className="px-4 py-2 bg-slate-900 text-white rounded-xl text-xs font-bold hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                    >
                      {savingRole ? 'Saving Policy...' : 'Save Role Policy'}
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {groupedCatalog.map(([modName, perms]) => (
                    <div key={modName} className="rounded-xl border border-slate-200 p-3.5 bg-slate-50/50">
                      <div className="text-[11px] font-extrabold text-slate-700 uppercase tracking-wider mb-2">
                        {modName}
                      </div>
                      <div className="space-y-1.5">
                        {perms.map((perm) => {
                          const checked = roleDraftPerms.includes(perm);
                          const disabled = !isAdminUser || selectedRoleCode === 'ADMIN';
                          return (
                            <label
                              key={perm}
                              className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabled}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setRoleDraftPerms((prev) => Array.from(new Set([...prev, perm])));
                                  } else {
                                    setRoleDraftPerms((prev) => prev.filter((p) => p !== perm));
                                  }
                                }}
                                className="rounded border-slate-300"
                              />
                              <span className="font-mono text-[11px]">{perm.split('.').slice(1).join('.')}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'deleted' && isAdminUser && (
          <div className="space-y-4">
            {deletedBanner && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800">
                {deletedBanner}
              </div>
            )}

            <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-bold text-slate-900">Soft-Deleted Records (Admin Recovery)</h2>
                  <p className="text-xs text-slate-500">
                    Important records deleted from active views are archived safely here and can be restored anytime.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={loadDeletedRecords}
                  className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Refresh Archive
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                    <tr>
                      <th className="py-3 px-4">Entity</th>
                      <th className="py-3 px-4">Record</th>
                      <th className="py-3 px-4">Deleted At</th>
                      <th className="py-3 px-4">Reason</th>
                      <th className="py-3 px-4 text-right">Recovery</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {loadingDeleted ? (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-slate-400">
                          Loading soft-deleted archive...
                        </td>
                      </tr>
                    ) : deletedRecords.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-slate-400">
                          Archive is clean — no soft-deleted records pending recovery.
                        </td>
                      </tr>
                    ) : (
                      deletedRecords.map((rec) => (
                        <tr key={`${rec.entityType}:${rec.id}`} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4 font-mono text-[11px] font-bold text-slate-700">
                            {rec.entityType}
                          </td>
                          <td className="py-3 px-4 font-semibold text-slate-900">{rec.label}</td>
                          <td className="py-3 px-4 text-slate-500">
                            {new Date(rec.deletedAt).toLocaleString()}
                          </td>
                          <td className="py-3 px-4 text-slate-600">{rec.deleteReason || '—'}</td>
                          <td className="py-3 px-4 text-right">
                            <button
                              type="button"
                              disabled={restoringId === rec.id}
                              onClick={() => handleRestoreRecord(rec)}
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
                            >
                              {restoringId === rec.id ? 'Restoring...' : 'Restore'}
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </main>
      <Footer />
    </div>
  );
}
