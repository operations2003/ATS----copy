'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';

export default function ApplicationsDirectoryPage() {
  const { token, isAuthenticated, isLoading: authLoading } = useAuth();
  const [applications, setApplications] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [stage, setStage] = useState('ALL');
  const [outcome, setOutcome] = useState('ALL');

  const loadApplications = useCallback(async () => {
    const authToken = token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null);
    if (!authToken) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (search.trim()) qs.set('search', search.trim());
      if (stage !== 'ALL') qs.set('stage', stage);
      if (outcome !== 'ALL') qs.set('outcome', outcome);
      const res = await fetchApi<{ applications?: any[] }>(
        `/api/applications${qs.toString() ? `?${qs.toString()}` : ''}`,
        { cache: 'no-store' },
        authToken
      );
      setApplications(Array.isArray(res?.applications) ? res.applications : []);
    } catch {
      setApplications([]);
    } finally {
      setLoading(false);
    }
  }, [token, search, stage, outcome]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      loadApplications();
    } else if (!authLoading && !isAuthenticated) {
      setLoading(false);
    }
  }, [authLoading, isAuthenticated, loadApplications]);

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900 flex flex-col justify-between">
      <Header />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 pt-24 pb-16 w-full flex-1">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900">Applications Directory</h1>
            <p className="text-xs text-slate-500 mt-1">
              Track independent candidate applications per job requisition with dedicated stage, recruiter, source, and outcome.
            </p>
          </div>
          <Link
            href="/candidates"
            className="px-4 py-2.5 rounded-xl bg-brand-orange hover:bg-brand-orange-hover text-white text-xs font-bold shadow-xs"
          >
            + Create from Candidate Profile
          </Link>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 p-4 mb-6 flex flex-wrap items-center gap-3 shadow-xs">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by APP-ID, candidate, email, job, client, or recruiter..."
            className="flex-1 min-w-[240px] px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs outline-none focus:border-brand-orange"
          />
          <select
            value={stage}
            onChange={(e) => setStage(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold outline-none"
          >
            <option value="ALL">All Stages</option>
            <option value="NEW_CV">New CV</option>
            <option value="AI_SCREENING">AI Screening</option>
            <option value="RECRUITER_REVIEW">Recruiter Review</option>
            <option value="SHORTLISTED">Shortlisted</option>
            <option value="SUBMITTED_TO_CLIENT">Submitted to Client</option>
            <option value="CLIENT_REVIEW">Client Review</option>
            <option value="INTERVIEW_IN_PROGRESS">Interview in Progress</option>
            <option value="SELECTED">Selected</option>
            <option value="REJECTED">Rejected</option>
            <option value="OFFERED">Offer</option>
            <option value="JOINED">Joined</option>
            <option value="DROPPED">Dropped</option>
            <option value="WITHDRAWN">Withdrawn</option>
            <option value="ON_HOLD">On Hold</option>
          </select>
          <select
            value={outcome}
            onChange={(e) => setOutcome(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold outline-none"
          >
            <option value="ALL">All Outcomes</option>
            <option value="IN_PROGRESS">In Progress</option>
            <option value="SHORTLISTED">Shortlisted</option>
            <option value="SELECTED">Selected</option>
            <option value="HIRED">Hired</option>
            <option value="REJECTED">Rejected</option>
            <option value="ON_HOLD">On Hold</option>
          </select>
        </div>

        <div className="bg-white rounded-3xl border border-slate-200 shadow-sm overflow-hidden">
          {loading ? (
            <div className="p-12 text-center text-xs text-slate-400">Loading applications...</div>
          ) : applications.length === 0 ? (
            <div className="p-12 text-center text-xs text-slate-400">No applications match your filter.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="bg-[#F8FAFC] border-b border-slate-200 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                    <th className="px-5 py-3.5">App ID</th>
                    <th className="px-4 py-3.5">Candidate</th>
                    <th className="px-4 py-3.5">Job & Client</th>
                    <th className="px-4 py-3.5 text-center">Stage</th>
                    <th className="px-4 py-3.5 text-center">Outcome</th>
                    <th className="px-4 py-3.5">Recruiter & Source</th>
                    <th className="px-4 py-3.5">Stage Entry</th>
                    <th className="px-5 py-3.5 text-right">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {applications.map((app) => (
                    <tr key={app.id} className="hover:bg-slate-50/70">
                      <td className="px-5 py-3.5">
                        <Link href={`/applications/${app.id}`} className="font-mono font-bold text-slate-900 hover:text-brand-orange">
                          {app.applicationCode || app.id.slice(0, 8)}
                        </Link>
                      </td>
                      <td className="px-4 py-3.5">
                        <Link href={`/candidates/${app.candidate_id}`} className="font-bold text-slate-900 hover:text-[#3563E9]">
                          {app.candidate?.name || 'Candidate'}
                        </Link>
                        <div className="text-[11px] text-slate-500">
                          {app.candidate?.candidateCode ? `${app.candidate.candidateCode} • ` : ''}
                          {app.candidate?.email || app.candidate?.phone || '—'}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <Link href={`/jobs/${app.job_id}`} className="font-bold text-slate-800 hover:text-brand-orange">
                          {app.job?.jobCode ? `${app.job.jobCode} • ` : ''}{app.job?.position || 'Job'}
                        </Link>
                        <div className="text-[11px] text-slate-500">{app.job?.client || '—'}</div>
                      </td>
                      <td className="px-4 py-3.5 text-center">
                        <span className="px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-bold text-[11px]">
                          {String(app.currentStage || app.stage).replace(/_/g, ' ')}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-center">
                        <span className="px-2.5 py-1 rounded-full bg-slate-100 text-slate-700 font-bold text-[11px]">
                          {app.outcome || 'IN_PROGRESS'}
                        </span>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="font-semibold text-slate-800">{app.assignedRecruiter?.name || 'Unassigned'}</div>
                        <div className="text-[11px] text-slate-400">{app.source || 'manual_upload'}</div>
                      </td>
                      <td className="px-4 py-3.5 text-slate-600">
                        {new Date(app.stageEnteredAt || app.updated_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        <Link href={`/applications/${app.id}`} className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold text-slate-800">
                          Open →
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </main>
      <Footer />
    </div>
  );
}
