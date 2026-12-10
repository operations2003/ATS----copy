'use client';

import React, { useEffect, useState } from 'react';
import { fetchApi } from '@/lib/api';

interface OrgUserOption {
  id: string;
  name: string;
  email?: string;
  role?: string;
}

interface RecruiterAssignmentRow {
  userId: string;
  assignmentRole: string;
}

interface AssignRecruitersModalProps {
  isOpen: boolean;
  onClose: () => void;
  jobId: string;
  jobTitle: string;
  clientName: string;
  initialOwnerId?: string | null;
  token?: string | null;
  onSaved: () => void;
}

const ASSIGNMENT_ROLES = [
  { value: 'LEAD_RECRUITER', label: 'Lead Recruiter' },
  { value: 'RECRUITER', label: 'Recruiter' },
  { value: 'SOURCER', label: 'Sourcer' },
  { value: 'ACCOUNT_MANAGER', label: 'Account Manager' },
];

export default function AssignRecruitersModal({
  isOpen,
  onClose,
  jobId,
  jobTitle,
  clientName,
  initialOwnerId,
  token,
  onSaved,
}: AssignRecruitersModalProps) {
  const [members, setMembers] = useState<OrgUserOption[]>([]);
  const [selectedMap, setSelectedMap] = useState<Map<string, string>>(new Map());
  const [ownerId, setOwnerId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isOpen || !jobId) return;
    setError('');
    setLoading(true);
    Promise.all([
      fetchApi<{ users?: any[] }>('/api/users', { cache: 'no-store' }, token).catch(() => ({ users: [] })),
      fetchApi<{ recruiters?: any[]; ownerId?: string }>(
        `/api/jobs/${encodeURIComponent(jobId)}/recruiters`,
        { cache: 'no-store' },
        token
      ).catch(() => ({ recruiters: [], ownerId: initialOwnerId || '' })),
    ])
      .then(([usersRes, recRes]) => {
        const list = (usersRes?.users || [])
          .filter((u: any) => u?.id && u?.email)
          .map((u: any) => ({
            id: String(u.id),
            name: String(u.name || u.email.split('@')[0]),
            email: u.email,
            role: u.customRole || u.role || 'RECRUITER',
          }));
        setMembers(list);

        const nextMap = new Map<string, string>();
        for (const r of recRes?.recruiters || []) {
          if (r?.userId) {
            nextMap.set(String(r.userId), String(r.assignmentRole || 'RECRUITER'));
          }
        }
        setSelectedMap(nextMap);
        setOwnerId(String(recRes?.ownerId || initialOwnerId || ''));
      })
      .finally(() => setLoading(false));
  }, [isOpen, jobId, initialOwnerId, token]);

  if (!isOpen || !jobId) return null;

  const toggleMember = (userId: string) => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      if (next.has(userId)) {
        next.delete(userId);
      } else {
        next.set(userId, userId === ownerId ? 'LEAD_RECRUITER' : 'RECRUITER');
      }
      return next;
    });
  };

  const setRoleForMember = (userId: string, assignmentRole: string) => {
    setSelectedMap((prev) => {
      const next = new Map(prev);
      next.set(userId, assignmentRole);
      return next;
    });
  };

  const handleSave = async () => {
    setError('');
    setSaving(true);
    try {
      const recruiters: RecruiterAssignmentRow[] = Array.from(selectedMap.entries()).map(
        ([userId, assignmentRole]) => ({ userId, assignmentRole })
      );
      await fetchApi(
        `/api/jobs/${encodeURIComponent(jobId)}/recruiters`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recruiters,
            ...(ownerId ? { ownerId } : {}),
          }),
        },
        token
      );
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('tasknera_jobs_updated'));
      }
      onSaved();
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to save recruiter assignments.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs overflow-y-auto">
      <div className="bg-white border border-slate-200 rounded-3xl shadow-2xl max-w-lg w-full overflow-hidden my-8">
        <div className="px-6 py-5 border-b border-slate-100 bg-[#F8FAFC] flex items-center justify-between">
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-brand-orange">
              Multi-Recruiter Allocation
            </div>
            <h3 className="text-base font-extrabold text-slate-900">Assign Recruiters & Owner</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white hover:bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-500 cursor-pointer"
          >
            ✕
          </button>
        </div>

        <div className="p-6 space-y-4">
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80">
            <div className="text-xs font-bold text-slate-800">{jobTitle}</div>
            <div className="text-[11px] text-slate-500">{clientName}</div>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
              {error}
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5">Primary Requisition Owner</label>
            <select
              value={ownerId}
              onChange={(e) => {
                const nextOwner = e.target.value;
                setOwnerId(nextOwner);
                if (nextOwner) {
                  setSelectedMap((prev) => {
                    const next = new Map(prev);
                    if (!next.has(nextOwner)) next.set(nextOwner, 'LEAD_RECRUITER');
                    return next;
                  });
                }
              }}
              className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs font-semibold text-slate-800 outline-none focus:border-brand-orange"
            >
              <option value="">-- Preserve Current Owner --</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} ({m.email})
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-bold text-slate-700">
                Assigned Team ({selectedMap.size} selected)
              </label>
            </div>
            {loading ? (
              <div className="py-8 text-center text-xs text-slate-400">Loading organization members...</div>
            ) : members.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">No active organization users found.</div>
            ) : (
              <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                {members.map((m) => {
                  const checked = selectedMap.has(m.id);
                  const assignedRole = selectedMap.get(m.id) || 'RECRUITER';
                  return (
                    <div
                      key={m.id}
                      className={`flex items-center justify-between gap-3 p-2.5 rounded-xl border transition-all ${
                        checked ? 'border-brand-orange/40 bg-orange-50/40' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <label className="flex items-center gap-2.5 cursor-pointer flex-1 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleMember(m.id)}
                          className="rounded border-slate-300 text-brand-orange focus:ring-brand-orange"
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-slate-800 truncate">{m.name}</div>
                          <div className="text-[10px] text-slate-500 truncate">{m.email}</div>
                        </div>
                      </label>

                      {checked && (
                        <select
                          value={assignedRole}
                          onChange={(e) => setRoleForMember(m.id, e.target.value)}
                          className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 outline-none"
                        >
                          {ASSIGNMENT_ROLES.map((r) => (
                            <option key={r.value} value={r.value}>
                              {r.label}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="px-6 py-4 border-t border-slate-100 bg-[#F8FAFC] flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-slate-100 px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-200 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || loading}
            className="rounded-xl bg-brand-orange px-5 py-2.5 text-xs font-bold text-white shadow-sm hover:bg-brand-orange-hover disabled:opacity-40 cursor-pointer"
          >
            {saving ? 'Saving...' : `Save Allocation (${selectedMap.size})`}
          </button>
        </div>
      </div>
    </div>
  );
}
