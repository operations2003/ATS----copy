'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useAuth } from '@/context/AuthContext';
import { fetchApi } from '@/lib/api';

type OfferStatus =
  | 'DRAFT'
  | 'EXTENDED'
  | 'ACCEPTED'
  | 'DECLINED'
  | 'WITHDRAWN'
  | 'JOINED'
  | 'NO_SHOW'
  | 'DROPPED';

interface OfferRecord {
  id: string;
  placementCode?: string | null;
  applicationId: string;
  candidateId: string;
  jobId: string;
  clientId?: string | null;
  offerStatus: OfferStatus;
  placementStatus: string;
  offeredCtc?: string | null;
  currency?: string;
  offerDate?: string | null;
  acceptedAt?: string | null;
  rejectedAt?: string | null;
  expectedJoiningDate?: string | null;
  actualJoiningDate?: string | null;
  noShowAt?: string | null;
  droppedAt?: string | null;
  bgvStatus?: string | null;
  declineReason?: string | null;
  noShowReason?: string | null;
  dropoutReason?: string | null;
  replacementPeriodDays?: number | null;
  replacementStartDate?: string | null;
  replacementEndDate?: string | null;
  replacementStatus: string;
  replacementNotes?: string | null;
  isReplacementActive?: boolean;
  replacementRemainingDays?: number;
  invoiceStatus: string;
  invoiceNumber?: string | null;
  invoiceAmount?: string | null;
  invoiceDate?: string | null;
  invoicePaidDate?: string | null;
  notes?: string | null;
  isJoiningOverdue?: boolean;
  candidate?: { id: string; candidateCode?: string | null; name: string; email?: string | null; phone?: string | null } | null;
  job?: { id: string; jobCode?: string | null; position: string; client?: string | null } | null;
  client?: { id?: string | null; clientCode?: string | null; name: string; replacementPeriodDays?: number; paymentTerms?: string } | null;
  application?: { id: string; applicationCode?: string | null; currentStage?: string | null; outcome?: string | null } | null;
  updatedAt: string;
}

interface OfferKpis {
  total: number;
  extended: number;
  accepted: number;
  declined: number;
  joined: number;
  noShow: number;
  dropped: number;
  activeReplacements: number;
  replacementRequested: number;
  invoicesRaised: number;
  invoicesPaid: number;
  invoicesPending: number;
}

const OFFER_STATUS_BADGE: Record<OfferStatus, string> = {
  DRAFT: 'bg-slate-100 text-slate-700 border-slate-200',
  EXTENDED: 'bg-blue-50 text-blue-700 border-blue-200',
  ACCEPTED: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  DECLINED: 'bg-rose-50 text-rose-700 border-rose-200',
  WITHDRAWN: 'bg-zinc-100 text-zinc-600 border-zinc-200',
  JOINED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  NO_SHOW: 'bg-amber-50 text-amber-800 border-amber-200',
  DROPPED: 'bg-rose-100 text-rose-800 border-rose-300',
};

const REPLACEMENT_BADGE: Record<string, string> = {
  NOT_APPLICABLE: 'bg-slate-100 text-slate-500 border-slate-200',
  ACTIVE: 'bg-blue-50 text-blue-700 border-blue-200',
  COMPLETED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  REPLACEMENT_REQUESTED: 'bg-rose-50 text-rose-700 border-rose-200',
  REPLACED: 'bg-purple-50 text-purple-700 border-purple-200',
  WAIVED: 'bg-zinc-100 text-zinc-600 border-zinc-200',
};

const INVOICE_BADGE: Record<string, string> = {
  NOT_APPLICABLE: 'bg-slate-100 text-slate-500 border-slate-200',
  PENDING: 'bg-amber-50 text-amber-700 border-amber-200',
  RAISED: 'bg-blue-50 text-blue-700 border-blue-200',
  PAID: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  OVERDUE: 'bg-rose-50 text-rose-700 border-rose-200',
  CANCELLED: 'bg-zinc-100 text-zinc-500 border-zinc-200',
};

const toDateInput = (iso?: string | null) => (iso ? String(iso).slice(0, 10) : '');

export default function OffersAndPlacementsPage() {
  const { token, isAuthenticated, isLoading: authLoading } = useAuth();

  const [offers, setOffers] = useState<OfferRecord[]>([]);
  const [kpis, setKpis] = useState<OfferKpis>({
    total: 0,
    extended: 0,
    accepted: 0,
    declined: 0,
    joined: 0,
    noShow: 0,
    dropped: 0,
    activeReplacements: 0,
    replacementRequested: 0,
    invoicesRaised: 0,
    invoicesPaid: 0,
    invoicesPending: 0,
  });
  const [applicationsLookup, setApplicationsLookup] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters
  const [search, setSearch] = useState('');
  const [offerStatusFilter, setOfferStatusFilter] = useState('ALL');
  const [replacementFilter, setReplacementFilter] = useState('ALL');
  const [invoiceFilter, setInvoiceFilter] = useState('ALL');

  // Create / Edit Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingOffer, setEditingOffer] = useState<OfferRecord | null>(null);
  const [saving, setSaving] = useState(false);

  const [fApplicationId, setFApplicationId] = useState('');
  const [fOfferStatus, setFOfferStatus] = useState<OfferStatus>('EXTENDED');
  const [fOfferedCtc, setFOfferedCtc] = useState('');
  const [fCurrency, setFCurrency] = useState('INR');
  const [fOfferDate, setFOfferDate] = useState('');
  const [fExpectedJoining, setFExpectedJoining] = useState('');
  const [fActualJoining, setFActualJoining] = useState('');
  const [fBgvStatus, setFBgvStatus] = useState('NOT_STARTED');
  const [fReason, setFReason] = useState('');
  const [fReplacementDays, setFReplacementDays] = useState('90');
  const [fReplacementStatus, setFReplacementStatus] = useState('');
  const [fReplacementNotes, setFReplacementNotes] = useState('');
  const [fInvoiceStatus, setFInvoiceStatus] = useState('NOT_APPLICABLE');
  const [fInvoiceNumber, setFInvoiceNumber] = useState('');
  const [fInvoiceAmount, setFInvoiceAmount] = useState('');
  const [fInvoiceDate, setFInvoiceDate] = useState('');
  const [fInvoicePaidDate, setFInvoicePaidDate] = useState('');
  const [fNotes, setFNotes] = useState('');

  const [toast, setToast] = useState<string | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  }, []);

  const getToken = useCallback(
    () => token || (typeof window !== 'undefined' ? localStorage.getItem('tasknera_token') : null),
    [token]
  );

  const loadOffers = useCallback(async () => {
    const tk = getToken();
    if (!tk) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (offerStatusFilter !== 'ALL') qs.set('offerStatus', offerStatusFilter);
      if (replacementFilter !== 'ALL') qs.set('replacementStatus', replacementFilter);
      if (invoiceFilter !== 'ALL') qs.set('invoiceStatus', invoiceFilter);
      if (search.trim()) qs.set('search', search.trim());

      const res = await fetchApi<any>(`/api/offers?${qs.toString()}`, { cache: 'no-store' }, tk);
      setOffers(Array.isArray(res?.offers) ? res.offers : []);
      if (res?.kpis) setKpis(res.kpis);
    } catch (err: any) {
      showToast(err?.message || 'Failed to load offers & placements');
    } finally {
      setLoading(false);
    }
  }, [getToken, offerStatusFilter, replacementFilter, invoiceFilter, search, showToast]);

  const loadLookups = useCallback(async () => {
    const tk = getToken();
    if (!tk) return;
    try {
      const res = await fetchApi<any>('/api/offers/lookups', { cache: 'no-store' }, tk);
      setApplicationsLookup(Array.isArray(res?.applications) ? res.applications : []);
    } catch {
      // Non-fatal
    }
  }, [getToken]);

  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      loadOffers();
      loadLookups();
    } else if (!authLoading && !isAuthenticated) {
      setLoading(false);
    }
  }, [authLoading, isAuthenticated, loadOffers, loadLookups]);

  const openCreateModal = () => {
    setEditingOffer(null);
    setFApplicationId('');
    setFOfferStatus('EXTENDED');
    setFOfferedCtc('');
    setFCurrency('INR');
    setFOfferDate(new Date().toISOString().slice(0, 10));
    setFExpectedJoining('');
    setFActualJoining('');
    setFBgvStatus('NOT_STARTED');
    setFReason('');
    setFReplacementDays('90');
    setFReplacementStatus('');
    setFReplacementNotes('');
    setFInvoiceStatus('NOT_APPLICABLE');
    setFInvoiceNumber('');
    setFInvoiceAmount('');
    setFInvoiceDate('');
    setFInvoicePaidDate('');
    setFNotes('');
    setModalOpen(true);
  };

  const openEditModal = (o: OfferRecord) => {
    setEditingOffer(o);
    setFApplicationId(o.applicationId);
    setFOfferStatus(o.offerStatus);
    setFOfferedCtc(o.offeredCtc || '');
    setFCurrency(o.currency || 'INR');
    setFOfferDate(toDateInput(o.offerDate));
    setFExpectedJoining(toDateInput(o.expectedJoiningDate));
    setFActualJoining(toDateInput(o.actualJoiningDate));
    setFBgvStatus(o.bgvStatus || 'NOT_STARTED');
    setFReason(o.declineReason || o.noShowReason || o.dropoutReason || '');
    setFReplacementDays(
      o.replacementPeriodDays !== null && o.replacementPeriodDays !== undefined
        ? String(o.replacementPeriodDays)
        : String(o.client?.replacementPeriodDays ?? 90)
    );
    setFReplacementStatus(o.replacementStatus || '');
    setFReplacementNotes(o.replacementNotes || '');
    setFInvoiceStatus(o.invoiceStatus || 'NOT_APPLICABLE');
    setFInvoiceNumber(o.invoiceNumber || '');
    setFInvoiceAmount(o.invoiceAmount || '');
    setFInvoiceDate(toDateInput(o.invoiceDate));
    setFInvoicePaidDate(toDateInput(o.invoicePaidDate));
    setFNotes(o.notes || '');
    setModalOpen(true);
  };

  const handleSelectApplication = (appIdVal: string) => {
    setFApplicationId(appIdVal);
    const match = applicationsLookup.find((a) => a.id === appIdVal);
    const repDays = match?.job?.clientRecord?.replacementPeriodDays;
    if (repDays !== undefined && repDays !== null) {
      setFReplacementDays(String(repDays));
    }
  };

  const handleSaveOffer = async (e: React.FormEvent) => {
    e.preventDefault();
    const tk = getToken();
    if (!tk || !fApplicationId) return;
    setSaving(true);
    try {
      const payload: Record<string, any> = {
        applicationId: fApplicationId,
        offerStatus: fOfferStatus,
        offeredCtc: fOfferedCtc.trim() || null,
        currency: fCurrency.trim() || 'INR',
        offerDate: fOfferDate || null,
        expectedJoiningDate: fExpectedJoining || null,
        actualJoiningDate: fActualJoining || null,
        bgvStatus: fBgvStatus,
        replacementPeriodDays: fReplacementDays !== '' ? Number(fReplacementDays) : undefined,
        ...(fReplacementStatus ? { replacementStatus: fReplacementStatus } : {}),
        replacementNotes: fReplacementNotes.trim() || null,
        invoiceStatus: fInvoiceStatus,
        invoiceNumber: fInvoiceNumber.trim() || null,
        invoiceAmount: fInvoiceAmount.trim() || null,
        invoiceDate: fInvoiceDate || null,
        invoicePaidDate: fInvoicePaidDate || null,
        notes: fNotes.trim() || null,
      };
      if (fOfferStatus === 'DECLINED' || fOfferStatus === 'WITHDRAWN') {
        payload.declineReason = fReason.trim() || null;
      } else if (fOfferStatus === 'NO_SHOW') {
        payload.noShowReason = fReason.trim() || null;
      } else if (fOfferStatus === 'DROPPED') {
        payload.dropoutReason = fReason.trim() || null;
      }

      const url = editingOffer
        ? `/api/offers/${encodeURIComponent(editingOffer.id)}`
        : '/api/offers';
      await fetchApi(
        url,
        {
          method: editingOffer ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        tk
      );
      setModalOpen(false);
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('tasknera:tasks-updated'));
      showToast(
        fOfferStatus === 'ACCEPTED'
          ? 'Offer Accepted — Joining Confirmation task created!'
          : fOfferStatus === 'JOINED'
          ? 'Candidate Joined — Placement & Replacement tracking started!'
          : 'Offer & Placement saved'
      );
      await loadOffers();
    } catch (err: any) {
      showToast(err?.message || 'Failed to save offer');
    } finally {
      setSaving(false);
    }
  };

  const handleQuickLifecycle = async (o: OfferRecord, nextStatus: OfferStatus) => {
    const tk = getToken();
    if (!tk) return;
    let extra: Record<string, any> = {};
    if (nextStatus === 'JOINED') {
      const dateStr = window.prompt(
        `Enter Actual Joining Date (YYYY-MM-DD) for ${o.candidate?.name || 'Candidate'}:`,
        new Date().toISOString().slice(0, 10)
      );
      if (!dateStr) return;
      extra.actualJoiningDate = dateStr;
    } else if (nextStatus === 'DECLINED' || nextStatus === 'NO_SHOW' || nextStatus === 'DROPPED') {
      const reason = window.prompt(
        `Reason for ${nextStatus.replace(/_/g, ' ')} (${o.candidate?.name || 'Candidate'}):`,
        ''
      );
      if (reason === null) return;
      if (nextStatus === 'DECLINED') extra.declineReason = reason;
      if (nextStatus === 'NO_SHOW') extra.noShowReason = reason;
      if (nextStatus === 'DROPPED') extra.dropoutReason = reason;
    }

    try {
      await fetchApi(
        `/api/offers/${encodeURIComponent(o.id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ offerStatus: nextStatus, ...extra }),
        },
        tk
      );
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('tasknera:tasks-updated'));
      showToast(
        nextStatus === 'ACCEPTED'
          ? 'Offer Accepted — Joining Confirmation task created!'
          : nextStatus === 'JOINED'
          ? 'Placement created & Replacement Period started!'
          : `Offer marked ${nextStatus.replace(/_/g, ' ')}`
      );
      await loadOffers();
    } catch (err: any) {
      showToast(err?.message || 'Could not update offer lifecycle');
    }
  };

  return (
    <div className="min-h-screen bg-[#F5F7FA] flex flex-col font-sans text-slate-900">
      <Header />

      {toast && (
        <div className="fixed bottom-6 right-6 z-[400] px-4 py-3 rounded-2xl bg-slate-900 text-white text-xs font-bold shadow-xl border border-slate-700">
          {toast}
        </div>
      )}

      <main className="flex-1 max-w-[1550px] w-full mx-auto px-4 sm:px-6 lg:px-8 pt-24 pb-16 space-y-6">
        {/* Top Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl sm:text-3xl font-black text-[#101828] tracking-tight">
              Offers &amp; Placements
            </h1>
            <p className="text-xs sm:text-sm text-slate-500 mt-1">
              Track offered CTC, acceptance/rejection, expected &amp; actual joining, no-shows/dropouts, replacement periods, and client invoicing per application.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Link
              href="/tasks"
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700"
            >
              View Joining Tasks →
            </Link>
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-extrabold shadow-xs cursor-pointer"
            >
              + Record Offer / Placement
            </button>
          </div>
        </div>

        {/* KPI Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
          {[
            { label: 'Total Offers', value: kpis.total, cls: 'text-slate-900', onClick: () => setOfferStatusFilter('ALL') },
            { label: 'Extended', value: kpis.extended, cls: 'text-blue-700', onClick: () => setOfferStatusFilter('EXTENDED') },
            { label: 'Accepted', value: kpis.accepted, cls: 'text-indigo-700', onClick: () => setOfferStatusFilter('ACCEPTED') },
            { label: 'Joined / Placed', value: kpis.joined, cls: 'text-emerald-700', onClick: () => setOfferStatusFilter('JOINED') },
            { label: 'Declined', value: kpis.declined, cls: 'text-rose-600', onClick: () => setOfferStatusFilter('DECLINED') },
            { label: 'No-Show / Drop', value: kpis.noShow + kpis.dropped, cls: 'text-amber-700', onClick: () => setOfferStatusFilter('DROPPED') },
            { label: 'Active Replacements', value: kpis.activeReplacements, cls: 'text-purple-700', onClick: () => setReplacementFilter('ACTIVE') },
            { label: 'Invoices Raised/Paid', value: `${kpis.invoicesRaised} / ${kpis.invoicesPaid}`, cls: 'text-slate-900', onClick: () => setInvoiceFilter('RAISED') },
          ].map((k) => (
            <button
              key={k.label}
              type="button"
              onClick={k.onClick}
              className="text-left rounded-2xl bg-white border border-slate-200/90 hover:border-[#3563E9] p-3.5 shadow-2xs transition-all cursor-pointer"
            >
              <div className={`text-xl font-black ${k.cls}`}>{k.value}</div>
              <div className="text-[11px] font-bold text-slate-500 mt-0.5">{k.label}</div>
            </button>
          ))}
        </div>

        {/* Filter Bar */}
        <div className="bg-white border border-slate-200/90 rounded-2xl p-4 shadow-2xs grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search candidate, job, client, PLC code, invoice #..."
            className="lg:col-span-2 px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs outline-none focus:border-[#3563E9]"
          />

          <select
            value={offerStatusFilter}
            onChange={(e) => setOfferStatusFilter(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold"
          >
            <option value="ALL">All Offer Statuses</option>
            <option value="DRAFT">Draft</option>
            <option value="EXTENDED">Extended</option>
            <option value="ACCEPTED">Accepted</option>
            <option value="JOINED">Joined (Placed)</option>
            <option value="DECLINED">Rejected / Declined</option>
            <option value="WITHDRAWN">Withdrawn</option>
            <option value="NO_SHOW">Candidate No-Show</option>
            <option value="DROPPED">Candidate Dropout</option>
          </select>

          <select
            value={replacementFilter}
            onChange={(e) => setReplacementFilter(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold"
          >
            <option value="ALL">All Replacement Statuses</option>
            <option value="ACTIVE">Replacement Active</option>
            <option value="COMPLETED">Replacement Completed</option>
            <option value="REPLACEMENT_REQUESTED">Replacement Requested</option>
            <option value="REPLACED">Replaced</option>
            <option value="WAIVED">Waived</option>
            <option value="NOT_APPLICABLE">Not Applicable</option>
          </select>

          <select
            value={invoiceFilter}
            onChange={(e) => setInvoiceFilter(e.target.value)}
            className="px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold"
          >
            <option value="ALL">All Invoice Statuses</option>
            <option value="PENDING">Pending Invoice</option>
            <option value="RAISED">Invoice Raised</option>
            <option value="PAID">Invoice Paid</option>
            <option value="OVERDUE">Invoice Overdue</option>
            <option value="CANCELLED">Cancelled</option>
            <option value="NOT_APPLICABLE">Not Applicable</option>
          </select>
        </div>

        {/* Records List */}
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center text-xs text-slate-500">
            Loading offers &amp; placements...
          </div>
        ) : offers.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center space-y-3">
            <p className="text-sm font-bold text-slate-800">No offers or placements recorded yet</p>
            <p className="text-xs text-slate-500">
              Record an offer for any active candidate application to track acceptance, joining dates, replacement periods, and invoices.
            </p>
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-bold cursor-pointer"
            >
              + Record Offer / Placement
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {offers.map((o) => (
              <div
                key={o.id}
                className="bg-white border border-slate-200/90 rounded-2xl p-5 shadow-2xs flex flex-col xl:flex-row xl:items-center justify-between gap-4"
              >
                <div className="space-y-2 min-w-0 flex-1">
                  {/* Status Pills */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {o.placementCode && (
                      <span className="font-mono text-[10px] font-black px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200">
                        {o.placementCode}
                      </span>
                    )}
                    <span className={`px-2 py-0.5 rounded-full border text-[10px] font-extrabold ${OFFER_STATUS_BADGE[o.offerStatus]}`}>
                      Offer: {o.offerStatus.replace(/_/g, ' ')}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-slate-700 text-[10px] font-bold">
                      Placement: {o.placementStatus}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full border text-[10px] font-extrabold ${REPLACEMENT_BADGE[o.replacementStatus] || REPLACEMENT_BADGE.NOT_APPLICABLE}`}>
                      Replacement: {o.replacementStatus.replace(/_/g, ' ')}
                      {o.isReplacementActive ? ` (${o.replacementRemainingDays}d left)` : ''}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full border text-[10px] font-extrabold ${INVOICE_BADGE[o.invoiceStatus] || INVOICE_BADGE.NOT_APPLICABLE}`}>
                      Invoice: {o.invoiceStatus.replace(/_/g, ' ')}
                      {o.invoiceNumber ? ` #${o.invoiceNumber}` : ''}
                    </span>
                    {o.isJoiningOverdue && (
                      <span className="px-2 py-0.5 rounded-full bg-rose-600 text-white text-[10px] font-black">
                        JOINING OVERDUE
                      </span>
                    )}
                  </div>

                  {/* Title & Links */}
                  <div className="flex flex-wrap items-center gap-2 text-sm font-extrabold text-slate-900">
                    <Link href={`/candidates/${o.candidateId}`} className="hover:text-[#3563E9] hover:underline">
                      {o.candidate?.name || 'Candidate'}
                    </Link>
                    <span className="text-slate-400">•</span>
                    <Link href={`/jobs/${o.jobId}`} className="hover:text-[#3563E9] hover:underline">
                      {o.job?.position || 'Position'}
                    </Link>
                    {o.client?.name && (
                      <>
                        <span className="text-slate-400">@</span>
                        {o.client.id ? (
                          <Link href={`/clients/${o.client.id}`} className="text-[#3563E9] hover:underline">
                            {o.client.name}
                          </Link>
                        ) : (
                          <span className="text-slate-700">{o.client.name}</span>
                        )}
                      </>
                    )}
                    {o.application && (
                      <Link
                        href={`/applications/${o.application.id}`}
                        className="font-mono text-[10px] px-2 py-0.5 rounded bg-blue-50 text-[#3563E9] border border-blue-200"
                      >
                        {o.application.applicationCode || o.application.id.slice(0, 8)}
                      </Link>
                    )}
                  </div>

                  {/* Key Commercial & Date Grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 pt-1 text-[11px]">
                    <div>
                      <span className="text-slate-400 block">Offered CTC</span>
                      <strong className="text-slate-900">{o.offeredCtc ? `${o.offeredCtc} (${o.currency || 'INR'})` : '—'}</strong>
                    </div>
                    <div>
                      <span className="text-slate-400 block">Offer Date</span>
                      <strong className="text-slate-800">{o.offerDate ? new Date(o.offerDate).toLocaleDateString() : '—'}</strong>
                    </div>
                    <div>
                      <span className="text-slate-400 block">Expected Joining</span>
                      <strong className={o.isJoiningOverdue ? 'text-rose-600' : 'text-slate-800'}>
                        {o.expectedJoiningDate ? new Date(o.expectedJoiningDate).toLocaleDateString() : '—'}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-400 block">Actual Joining</span>
                      <strong className="text-emerald-700">
                        {o.actualJoiningDate ? new Date(o.actualJoiningDate).toLocaleDateString() : '—'}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-400 block">Replacement Period</span>
                      <strong className="text-slate-800">
                        {o.replacementPeriodDays ? `${o.replacementPeriodDays} Days` : '—'}
                        {o.replacementEndDate ? ` (Ends ${new Date(o.replacementEndDate).toLocaleDateString()})` : ''}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-400 block">Invoice Details</span>
                      <strong className="text-slate-800">
                        {o.invoiceAmount || o.invoiceNumber || o.invoiceStatus.replace(/_/g, ' ')}
                      </strong>
                    </div>
                  </div>

                  {(o.declineReason || o.noShowReason || o.dropoutReason) && (
                    <div className="rounded-xl bg-rose-50 border border-rose-200 px-3 py-1.5 text-xs text-rose-800">
                      <strong>Reason:</strong> {o.declineReason || o.noShowReason || o.dropoutReason}
                    </div>
                  )}
                </div>

                {/* Quick Actions */}
                <div className="flex flex-wrap xl:flex-col items-stretch gap-2 shrink-0 xl:w-48">
                  {(o.offerStatus === 'DRAFT' || o.offerStatus === 'EXTENDED') && (
                    <button
                      type="button"
                      onClick={() => handleQuickLifecycle(o, 'ACCEPTED')}
                      className="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold cursor-pointer"
                    >
                      Mark Accepted
                    </button>
                  )}
                  {(o.offerStatus === 'ACCEPTED' || o.offerStatus === 'EXTENDED') && (
                    <button
                      type="button"
                      onClick={() => handleQuickLifecycle(o, 'JOINED')}
                      className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer"
                    >
                      Mark Joined &amp; Place
                    </button>
                  )}
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => openEditModal(o)}
                      className="flex-1 px-3 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-800 cursor-pointer"
                    >
                      Edit / Invoice
                    </button>
                    {o.offerStatus !== 'NO_SHOW' && o.offerStatus !== 'DROPPED' && o.offerStatus !== 'DECLINED' && (
                      <button
                        type="button"
                        onClick={() => handleQuickLifecycle(o, o.offerStatus === 'JOINED' ? 'DROPPED' : 'NO_SHOW')}
                        className="px-2.5 py-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-[11px] font-bold text-rose-700 cursor-pointer"
                      >
                        {o.offerStatus === 'JOINED' ? 'Dropout' : 'No-Show'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </main>

      {/* CREATE / EDIT OFFER & PLACEMENT MODAL */}
      {/* CREATE / UPDATE OFFER & PLACEMENT MODAL */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-[320] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !saving) setModalOpen(false);
          }}
        >
          <div className="bg-white border border-[#EAECF0] rounded-3xl shadow-2xl w-full max-w-3xl max-h-[90vh] overflow-hidden flex flex-col">
            <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/80 px-6 py-4 shrink-0">
              <div>
                <h2 className="text-lg font-black text-[#101828] tracking-tight">
                  {editingOffer
                    ? `Update Offer & Placement ${editingOffer.placementCode ? `(${editingOffer.placementCode})` : ''}`
                    : 'Record Offer & Placement'}
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Structured tracking for offer status, joining timeline, replacement guarantee, and client invoicing.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="w-8 h-8 rounded-full hover:bg-slate-200/70 text-slate-400 hover:text-slate-700 text-xl font-bold flex items-center justify-center cursor-pointer transition"
              >
                ×
              </button>
            </div>

            <form onSubmit={handleSaveOffer} className="overflow-y-auto p-6 space-y-4 text-xs">
              {/* Section 1: Candidate Application & Core Offer Details */}
              <div className="rounded-2xl border border-slate-200/90 bg-white p-4 space-y-3.5 shadow-2xs">
                <div className="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
                  1. Candidate Application &amp; Offer Details
                </div>

                <div>
                  <label className="font-bold text-slate-800 block mb-1">Linked Application *</label>
                  <select
                    required
                    disabled={Boolean(editingOffer)}
                    value={fApplicationId}
                    onChange={(e) => handleSelectApplication(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white font-semibold disabled:opacity-70 outline-none focus:border-[#3563E9]"
                  >
                    <option value="">Select Candidate Application...</option>
                    {applicationsLookup.map((a) => (
                      <option key={a.id} value={a.id}>
                        {(a.applicationCode || a.id.slice(0, 8))} — {a.candidate?.name || 'Candidate'} → {a.job?.position || 'Position'} ({a.job?.client || 'Client'}) [{a.currentStage}]
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Offer Status *</label>
                    <select
                      value={fOfferStatus}
                      onChange={(e) => setFOfferStatus(e.target.value as OfferStatus)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white font-bold outline-none focus:border-[#3563E9]"
                    >
                      <option value="DRAFT">Draft</option>
                      <option value="EXTENDED">Extended</option>
                      <option value="ACCEPTED">Accepted (Triggers Joining Task)</option>
                      <option value="DECLINED">Rejected / Declined</option>
                      <option value="WITHDRAWN">Withdrawn</option>
                      <option value="JOINED">Joined (Creates Placement)</option>
                      <option value="NO_SHOW">Candidate No-Show</option>
                      <option value="DROPPED">Candidate Dropout</option>
                    </select>
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Offered CTC</label>
                    <input
                      type="text"
                      value={fOfferedCtc}
                      onChange={(e) => setFOfferedCtc(e.target.value)}
                      placeholder="e.g. 18 LPA Fixed + 2L Bonus"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Currency</label>
                    <input
                      type="text"
                      value={fCurrency}
                      onChange={(e) => setFCurrency(e.target.value)}
                      placeholder="INR"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white font-semibold outline-none focus:border-[#3563E9]"
                    />
                  </div>

                  <div>
                    <label className="font-bold text-slate-800 block mb-1">BGV Verification Status</label>
                    <select
                      value={fBgvStatus}
                      onChange={(e) => setFBgvStatus(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white font-semibold outline-none focus:border-[#3563E9]"
                    >
                      <option value="NOT_STARTED">BGV Pending</option>
                      <option value="IN_PROGRESS">BGV Active</option>
                      <option value="CLEARED">BGV Cleared</option>
                      <option value="FLAGGED">BGV Flagged</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Offer Date</label>
                    <input
                      type="date"
                      value={fOfferDate}
                      onChange={(e) => setFOfferDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Expected Joining Date</label>
                    <input
                      type="date"
                      value={fExpectedJoining}
                      onChange={(e) => setFExpectedJoining(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Actual Joining Date</label>
                    <input
                      type="date"
                      value={fActualJoining}
                      onChange={(e) => setFActualJoining(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                </div>

                {['DECLINED', 'WITHDRAWN', 'NO_SHOW', 'DROPPED'].includes(fOfferStatus) && (
                  <div>
                    <label className="font-bold text-rose-700 block mb-1">
                      {fOfferStatus === 'NO_SHOW'
                        ? 'No-Show Reason'
                        : fOfferStatus === 'DROPPED'
                        ? 'Dropout Reason'
                        : 'Offer Rejection / Withdrawal Reason'}
                    </label>
                    <input
                      type="text"
                      value={fReason}
                      onChange={(e) => setFReason(e.target.value)}
                      placeholder="Capture reason for audit & replacement tracking..."
                      className="w-full px-3 py-2 rounded-xl border border-rose-200 bg-rose-50/50 outline-none focus:border-rose-400"
                    />
                  </div>
                )}
              </div>

              {/* Section 2: Replacement Period & Status */}
              <div className="rounded-2xl border border-slate-200/90 bg-slate-50/70 p-4 space-y-3">
                <h3 className="font-extrabold text-slate-500 uppercase tracking-wider text-[10px]">
                  2. Replacement Guarantee Tracking
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Replacement Period (Days)</label>
                    <input
                      type="number"
                      min={0}
                      max={730}
                      value={fReplacementDays}
                      onChange={(e) => setFReplacementDays(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Replacement Status</label>
                    <select
                      value={fReplacementStatus}
                      onChange={(e) => setFReplacementStatus(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-semibold outline-none focus:border-[#3563E9]"
                    >
                      <option value="">Auto (Starts on Joined)</option>
                      <option value="NOT_APPLICABLE">Not Applicable</option>
                      <option value="ACTIVE">Active Guarantee</option>
                      <option value="COMPLETED">Completed</option>
                      <option value="REPLACEMENT_REQUESTED">Replacement Requested</option>
                      <option value="REPLACED">Replaced</option>
                      <option value="WAIVED">Waived</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="font-bold text-slate-800 block mb-1">Replacement Notes</label>
                  <input
                    type="text"
                    value={fReplacementNotes}
                    onChange={(e) => setFReplacementNotes(e.target.value)}
                    placeholder="Replacement terms or backfill details..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                  />
                </div>
              </div>

              {/* Section 3: Placement Invoicing */}
              <div className="rounded-2xl border border-slate-200/90 bg-slate-50/70 p-4 space-y-3">
                <h3 className="font-extrabold text-slate-500 uppercase tracking-wider text-[10px]">
                  3. Placement Invoicing
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Invoice Status</label>
                    <select
                      value={fInvoiceStatus}
                      onChange={(e) => setFInvoiceStatus(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white font-semibold outline-none focus:border-[#3563E9]"
                    >
                      <option value="NOT_APPLICABLE">Not Applicable</option>
                      <option value="PENDING">Pending</option>
                      <option value="RAISED">Raised</option>
                      <option value="PAID">Paid</option>
                      <option value="OVERDUE">Overdue</option>
                      <option value="CANCELLED">Cancelled</option>
                    </select>
                  </div>
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Invoice #</label>
                    <input
                      type="text"
                      value={fInvoiceNumber}
                      onChange={(e) => setFInvoiceNumber(e.target.value)}
                      placeholder="INV-2026-001"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Invoice Amount</label>
                    <input
                      type="text"
                      value={fInvoiceAmount}
                      onChange={(e) => setFInvoiceAmount(e.target.value)}
                      placeholder="1,50,000 INR"
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Raised Date</label>
                    <input
                      type="date"
                      value={fInvoiceDate}
                      onChange={(e) => setFInvoiceDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-slate-800 block mb-1">Paid Date</label>
                    <input
                      type="date"
                      value={fInvoicePaidDate}
                      onChange={(e) => setFInvoicePaidDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white outline-none focus:border-[#3563E9]"
                    />
                  </div>
                </div>
              </div>

              {/* Section 4: Notes */}
              <div className="rounded-2xl border border-slate-200/90 bg-white p-4 space-y-2 shadow-2xs">
                <label className="font-bold text-slate-800 block">Offer / Placement Notes</label>
                <textarea
                  rows={2}
                  value={fNotes}
                  onChange={(e) => setFNotes(e.target.value)}
                  placeholder="Compensation breakup, relocation, buyout, or onboarding remarks..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white outline-none focus:border-[#3563E9] resize-none"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 rounded-xl bg-[#3563E9] hover:bg-[#2851D6] text-white text-xs font-extrabold shadow-xs cursor-pointer disabled:opacity-50"
                >
                  {saving ? 'Saving...' : 'Save Offer & Placement'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <Footer />
    </div>
  );
}
