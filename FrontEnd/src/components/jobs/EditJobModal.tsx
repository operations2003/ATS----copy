'use client';

import React, { useEffect, useState } from 'react';
import { fetchApi } from '@/lib/api';

interface ClientOption {
  id: string;
  name: string;
  portalId?: string | null;
}

interface EditJobModalProps {
  isOpen: boolean;
  onClose: () => void;
  job: any | null;
  token?: string | null;
  onSaved: (updatedJob: any) => void;
}

export default function EditJobModal({
  isOpen,
  onClose,
  job,
  token,
  onSaved,
}: EditJobModalProps) {
  const [clients, setClients] = useState<ClientOption[]>([]);
  const [useCustomClient, setUseCustomClient] = useState(false);
  const [client, setClient] = useState('');
  const [clientId, setClientId] = useState('');
  const [position, setPosition] = useState('');
  const [department, setDepartment] = useState('');
  const [location, setLocation] = useState('');
  const [workMode, setWorkMode] = useState('Hybrid');
  const [salary, setSalary] = useState('');
  const [minExperience, setMinExperience] = useState('');
  const [maxExperience, setMaxExperience] = useState('');
  const [openingsCount, setOpeningsCount] = useState('1');
  const [targetClosureDate, setTargetClosureDate] = useState('');
  const [priority, setPriority] = useState('MEDIUM');
  const [status, setStatus] = useState('active');
  const [jdText, setJdText] = useState('');
  const [mandatorySkillsText, setMandatorySkillsText] = useState('');
  const [preferredSkillsText, setPreferredSkillsText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isOpen || !job) return;
    setError('');
    setClient(job.client || '');
    setClientId(job.clientId || '');
    setUseCustomClient(false);
    setPosition(job.position || job.title || '');
    setDepartment(job.department || '');
    setLocation(job.location || '');
    const rawMode = String(job.work_mode || job.workMode || job.mode || 'Hybrid');
    setWorkMode(
      rawMode.toLowerCase().includes('rem')
        ? 'Remote'
        : rawMode.toLowerCase().includes('on')
        ? 'Onsite'
        : 'Hybrid'
    );
    setSalary(job.salary || '');
    setMinExperience(job.minExperience !== null && job.minExperience !== undefined ? String(job.minExperience) : '');
    setMaxExperience(job.maxExperience !== null && job.maxExperience !== undefined ? String(job.maxExperience) : '');
    setOpeningsCount(String(job.openingsCount || 1));
    setTargetClosureDate(
      job.targetClosureDate ? String(job.targetClosureDate).slice(0, 10) : ''
    );
    setPriority(String(job.priority || 'MEDIUM').toUpperCase());
    setStatus(String(job.status || 'active').toLowerCase());
    setJdText(job.jd_text || job.description || '');

    const mandList = Array.isArray(job.mandatorySkills) && job.mandatorySkills.length > 0
      ? job.mandatorySkills
      : Array.isArray(job.requirements)
      ? job.requirements.filter((r: any) => r.is_mandatory).map((r: any) => r.requirement)
      : [];
    const prefList = Array.isArray(job.preferredSkills) && job.preferredSkills.length > 0
      ? job.preferredSkills
      : Array.isArray(job.requirements)
      ? job.requirements.filter((r: any) => !r.is_mandatory).map((r: any) => r.requirement)
      : [];

    setMandatorySkillsText(mandList.join(', '));
    setPreferredSkillsText(prefList.join(', '));

    fetchApi<{ clients?: ClientOption[] }>('/api/jobs/clients-list', { cache: 'no-store' }, token)
      .then((res) => {
        const list = Array.isArray(res?.clients) ? res.clients : [];
        setClients(list);
        if (job.client && !list.some((c) => c.name.toLowerCase() === String(job.client).toLowerCase().trim())) {
          setUseCustomClient(true);
        }
      })
      .catch(() => setClients([]));
  }, [isOpen, job, token]);

  if (!isOpen || !job) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!client.trim()) {
      setError('Client name is required.');
      return;
    }
    if (!position.trim()) {
      setError('Position title is required.');
      return;
    }
    const minExpVal = minExperience.trim() ? Number(minExperience) : null;
    const maxExpVal = maxExperience.trim() ? Number(maxExperience) : null;
    if (minExpVal !== null && maxExpVal !== null && minExpVal > maxExpVal) {
      setError('Minimum experience cannot exceed maximum experience.');
      return;
    }
    const vacanciesVal = Math.max(1, Math.round(Number(openingsCount) || 1));

    const parseSkills = (raw: string) =>
      Array.from(
        new Set(
          raw
            .split(/[,;\n]/)
            .map((s) => s.trim())
            .filter(Boolean)
        )
      );

    setSaving(true);
    try {
      const payload = {
        client: client.trim(),
        ...(clientId ? { clientId } : {}),
        position: position.trim(),
        department: department.trim() || null,
        location: location.trim() || null,
        work_mode: workMode,
        salary: salary.trim() || null,
        minExperience: minExpVal,
        maxExperience: maxExpVal,
        openingsCount: vacanciesVal,
        targetClosureDate: targetClosureDate || null,
        priority,
        status,
        jd_text: jdText.trim() || null,
        mandatorySkills: parseSkills(mandatorySkillsText),
        preferredSkills: parseSkills(preferredSkillsText),
      };

      const res = await fetchApi<{ job?: any }>(
        `/api/jobs/${encodeURIComponent(job.id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        token
      );

      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('tasknera_jobs_updated'));
        window.dispatchEvent(new Event('tasknera_portal_sync'));
      }
      onSaved(res?.job || { ...job, ...payload });
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to update job.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs overflow-y-auto">
      <div className="bg-white border border-slate-200 rounded-3xl shadow-2xl max-w-3xl w-full overflow-hidden my-6">
        <div className="px-6 py-5 border-b border-slate-100 bg-[#F8FAFC] flex items-center justify-between">
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-brand-orange">
              {job.jobCode ? `${job.jobCode} • ` : ''}Requisition Editor
            </div>
            <h3 className="text-lg font-extrabold text-slate-900">Edit Job Requisition</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white hover:bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-500 cursor-pointer"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5 max-h-[80vh] overflow-y-auto">
          {error && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-bold text-slate-700">Client *</label>
                {clients.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setUseCustomClient(!useCustomClient)}
                    className="text-[11px] font-bold text-brand-orange hover:underline cursor-pointer"
                  >
                    {useCustomClient ? 'Select existing client' : '+ New / Custom client'}
                  </button>
                )}
              </div>
              {!useCustomClient && clients.length > 0 ? (
                <select
                  value={client}
                  onChange={(e) => {
                    const selectedName = e.target.value;
                    setClient(selectedName);
                    const matched = clients.find((c) => c.name === selectedName);
                    setClientId(matched?.id || '');
                  }}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
                >
                  <option value="">Select Client</option>
                  {clients.map((c) => (
                    <option key={c.id} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={client}
                  onChange={(e) => {
                    setClient(e.target.value);
                    setClientId('');
                  }}
                  placeholder="Client Name"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
                />
              )}
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">Position Title *</label>
              <input
                type="text"
                value={position}
                onChange={(e) => setPosition(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">Department</label>
              <input
                type="text"
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                placeholder="e.g. Engineering, Operations, Support"
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">Location</label>
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="e.g. Bengaluru / Pune / Remote"
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">Work Mode</label>
              <select
                value={workMode}
                onChange={(e) => setWorkMode(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
              >
                <option value="Remote">Remote</option>
                <option value="Hybrid">Hybrid</option>
                <option value="Onsite">Onsite</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">Salary / Compensation</label>
              <input
                type="text"
                value={salary}
                onChange={(e) => setSalary(e.target.value)}
                placeholder="e.g. ₹6–9 LPA"
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">Min Exp (Yrs)</label>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  max="60"
                  value={minExperience}
                  onChange={(e) => setMinExperience(e.target.value)}
                  placeholder="0"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">Max Exp (Yrs)</label>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  max="60"
                  value={maxExperience}
                  onChange={(e) => setMaxExperience(e.target.value)}
                  placeholder="5"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">Vacancies *</label>
                <input
                  type="number"
                  min="1"
                  max="1000"
                  value={openingsCount}
                  onChange={(e) => setOpeningsCount(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">Target Closure Date</label>
                <input
                  type="date"
                  value={targetClosureDate}
                  onChange={(e) => setTargetClosureDate(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">Status</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
              >
                <option value="active">Active</option>
                <option value="paused">Paused</option>
                <option value="draft">Draft</option>
                <option value="closed">Closed</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">Priority</label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
              >
                <option value="LOW">Low</option>
                <option value="MEDIUM">Medium</option>
                <option value="HIGH">High</option>
                <option value="URGENT">Urgent</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold text-rose-700 mb-1.5">
                Mandatory Skills (comma-separated)
              </label>
              <textarea
                rows={2}
                value={mandatorySkillsText}
                onChange={(e) => setMandatorySkillsText(e.target.value)}
                placeholder="e.g. English Fluency, Voice Support, CRM"
                className="w-full rounded-xl border border-rose-200 bg-rose-50/30 px-3.5 py-2 text-xs text-slate-800 focus:bg-white focus:border-rose-400 outline-none resize-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-blue-700 mb-1.5">
                Preferred / Good-to-Have Skills (comma-separated)
              </label>
              <textarea
                rows={2}
                value={preferredSkillsText}
                onChange={(e) => setPreferredSkillsText(e.target.value)}
                placeholder="e.g. Salesforce, BPO Escalation, Zendesk"
                className="w-full rounded-xl border border-blue-200 bg-blue-50/30 px-3.5 py-2 text-xs text-slate-800 focus:bg-white focus:border-blue-400 outline-none resize-none"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5">Job Description</label>
            <textarea
              rows={5}
              value={jdText}
              onChange={(e) => setJdText(e.target.value)}
              placeholder="Full job description..."
              className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-xs font-mono text-slate-800 focus:bg-white focus:border-brand-orange outline-none"
            />
          </div>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2.5 rounded-xl bg-brand-orange hover:bg-brand-orange-hover text-white text-xs font-bold shadow-sm disabled:opacity-50 cursor-pointer"
            >
              {saving ? 'Saving Changes...' : 'Save Job Updates'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
