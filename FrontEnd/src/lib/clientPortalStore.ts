export interface ClientJdItem {
  id: string;
  jobId?: string;
  title: string;
  department?: string;
  client?: string;
  location?: string;
  workMode?: string;
  mode?: string;
  salary?: string;
  status?: string;
  sourcedCount?: number;
  screenedCount?: number;
  submittedCount?: number;
  createdAt?: string;
  description?: string;
  priority?: string;
  assignedRecruiter?: string;
  uploadedBy?: string;
  fileName?: string;
  mandatoryRequirementsCount?: number;
}

export interface ClientPortalItem {
  id: string;
  clientName: string;
  targetRole?: string;
  contactName?: string;
  clientEmail?: string;
  clientPhone?: string;
  welcomeNote?: string;
  token: string;
  shareUrl: string;
  expiresAt?: string;
  createdAt?: string;
  views?: number;
  assignedMember?: string;
  assignedMemberRole?: string;
  assignedAt?: string;
  organizationId?: string;
  jds: ClientJdItem[];
  candidates?: any[];
}

const SEED_PORTALS: ClientPortalItem[] = [];

// Persistent global store across Next.js serverless functions
declare global {
  var __clientPortalStore: ClientPortalItem[] | undefined;
}

if (!globalThis.__clientPortalStore) {
  globalThis.__clientPortalStore = [];
}

export const getClientPortalsMemory = (): ClientPortalItem[] => {
  if (!globalThis.__clientPortalStore) {
    globalThis.__clientPortalStore = [];
  }
  return globalThis.__clientPortalStore;
};

export const replaceClientPortalsMemory = (portals: ClientPortalItem[]): ClientPortalItem[] => {
  globalThis.__clientPortalStore = Array.isArray(portals) ? [...portals] : [];
  return globalThis.__clientPortalStore;
};

export const saveOrUpdatePortalMemory = (portal: Partial<ClientPortalItem> & { clientName: string }): ClientPortalItem => {
  const store = getClientPortalsMemory();
  const rawToken = (portal.token || portal.id || portal.clientName || '').toLowerCase().trim();
  const idx = store.findIndex(
    p => p.token.toLowerCase() === rawToken ||
      p.id.toLowerCase() === rawToken ||
      p.clientName.toLowerCase().trim() === (portal.clientName || '').toLowerCase().trim()
  );
  if (idx !== -1) {
    const existing = store[idx];
    const incomingJds = Array.isArray(portal.jds) && portal.jds.length > 0 ? portal.jds : existing.jds;
    const updated = {
      ...existing,
      ...portal,
      assignedMember: portal.assignedMember || existing.assignedMember,
      assignedMemberRole: portal.assignedMemberRole || existing.assignedMemberRole,
      jds: incomingJds
    };
    store[idx] = updated;
    return updated;
  } else {
    const newPortal: ClientPortalItem = {
      id: portal.id || `cli-${Math.random().toString(36).substr(2, 5)}`,
      clientName: portal.clientName,
      targetRole: portal.targetRole,
      contactName: portal.contactName,
      clientEmail: portal.clientEmail,
      clientPhone: portal.clientPhone,
      welcomeNote: portal.welcomeNote,
      token: portal.token || `cli-${Math.random().toString(36).substr(2, 5)}`,
      shareUrl: portal.shareUrl || `/share/${portal.token || portal.id}?client=${encodeURIComponent(portal.clientName)}`,
      expiresAt: portal.expiresAt || 'Dec 5, 2026',
      createdAt: portal.createdAt || 'Active',
      views: portal.views || 1,
      assignedMember: portal.assignedMember,
      assignedMemberRole: portal.assignedMemberRole,
      assignedAt: portal.assignedAt,
      organizationId: portal.organizationId,
      jds: portal.jds || []
    };
    store.push(newPortal);
    return newPortal;
  }
};

export const addJdsToPortalMemory = (tokenOrName: string, incomingJds: any[]): ClientPortalItem | null => {
  const store = getClientPortalsMemory();
  const raw = String(tokenOrName || '').toLowerCase().trim();
  const portal = store.find(
    p => p.token.toLowerCase() === raw ||
      p.id.toLowerCase() === raw ||
      p.clientName.toLowerCase().trim() === raw ||
      (raw.startsWith('cli-') && p.token.toLowerCase().includes(raw)) ||
      (raw && p.shareUrl && p.shareUrl.toLowerCase().includes(raw))
  );
  if (!portal) return null;
  if (!portal.jds) portal.jds = [];

  for (const newJd of incomingJds) {
    if (!newJd || !newJd.title) continue;
    const existingIdx = portal.jds.findIndex(
      j => (newJd.id && j.id === newJd.id) || j.title.toLowerCase().trim() === newJd.title.toLowerCase().trim()
    );
    if (existingIdx !== -1) {
      portal.jds[existingIdx] = { ...portal.jds[existingIdx], ...newJd };
    } else {
      const jdId = newJd.id || `jd-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`;
      portal.jds.unshift({
        id: jdId,
        jobId: newJd.jobId || jdId,
        title: newJd.title,
        description: newJd.description || '',
        location: newJd.location || 'Remote / Hybrid',
        workMode: newJd.workMode || newJd.mode || 'Hybrid',
        mode: newJd.workMode || newJd.mode || 'Hybrid',
        salary: newJd.salary || 'Competitive Market Rate',
        status: newJd.status || 'Agency Sourcing Candidates',
        assignedRecruiter: newJd.assignedRecruiter || portal.assignedMember || 'Technical Recruiter',
        createdAt: newJd.createdAt || 'Recently',
        mandatoryRequirementsCount: newJd.mandatoryRequirementsCount || 3,
        uploadedBy: 'CLIENT',
        fileName: newJd.fileName
      });
    }
  }
  return portal;
};

export const findPortalMemory = (tokenOrName: string, clientQuery?: string): ClientPortalItem | null => {
  const store = getClientPortalsMemory();
  const raw = String(tokenOrName || '').toLowerCase().trim();
  const query = String(clientQuery || '').toLowerCase().trim();

  const portal = store.find(
    p => p.token.toLowerCase() === raw ||
      p.id.toLowerCase() === raw ||
      p.clientName.toLowerCase().trim() === raw ||
      (query && p.clientName.toLowerCase().trim() === query) ||
      (raw.startsWith('cli-') && p.token.toLowerCase().includes(raw)) ||
      (raw && p.shareUrl && p.shareUrl.toLowerCase().includes(raw))
  );

  if (!portal) return null;

  return portal;
};

export const deletePortalMemory = (idOrToken: string): boolean => {
  const store = getClientPortalsMemory();
  const raw = String(idOrToken || '').toLowerCase().trim();
  const idx = store.findIndex(
    p => p.id.toLowerCase() === raw || p.token.toLowerCase() === raw || p.clientName.toLowerCase().trim() === raw
  );
  if (idx !== -1) {
    store.splice(idx, 1);
    return true;
  }
  return false;
};

export const deleteJdFromPortalMemory = (idOrToken: string, jdId: string): boolean => {
  const portal = findPortalMemory(idOrToken);
  if (!portal || !Array.isArray(portal.jds)) return false;
  const before = portal.jds.length;
  portal.jds = portal.jds.filter(j => j.id !== jdId && (j as any).jobId !== jdId);
  return portal.jds.length < before;
};

declare global {
  var __clientJdCandidatesStore: Record<string, any[]> | undefined;
}

const getCandidatesMemoryMap = (): Record<string, any[]> => {
  if (!globalThis.__clientJdCandidatesStore) {
    globalThis.__clientJdCandidatesStore = {};
  }
  return globalThis.__clientJdCandidatesStore;
};

export const getJdCandidatesMemory = (jdId: string): any[] => {
  const map = getCandidatesMemoryMap();
  return map[jdId] || [];
};

export const computeJdStatsMemory = (list: any[]) => {
  const stats = {
    total: list.length,
    pendingReview: 0,
    sentForInterview: 0,
    notSent: 0,
    selected: 0,
    rejected: 0,
  };
  for (const item of list) {
    switch (item.workflowStatus) {
      case 'SENT_FOR_INTERVIEW':
        stats.sentForInterview += 1;
        break;
      case 'NOT_SENT':
        stats.notSent += 1;
        break;
      case 'SELECTED':
        stats.selected += 1;
        break;
      case 'REJECTED':
        stats.rejected += 1;
        break;
      default:
        stats.pendingReview += 1;
        break;
    }
  }
  return stats;
};

export const addJdCandidatesMemory = (jdId: string, incoming: any[]): any[] => {
  const map = getCandidatesMemoryMap();
  if (!map[jdId]) map[jdId] = [];
  const existing = map[jdId];
  const results: any[] = [];

  for (const raw of incoming) {
    const fileKey = String(raw.fileName || '').toLowerCase().trim();
    const dup = fileKey && existing.some((c) => String(c.fileName || '').toLowerCase().trim() === fileKey);
    if (dup) {
      results.push({ ...raw, isDuplicate: true, parsingStatus: 'DUPLICATE' });
      continue;
    }
    const created = {
      workflowStatus: 'PENDING_REVIEW',
      hiringHistory: [],
      ...raw,
      jobId: raw.jobId || jdId,
    };
    existing.unshift(created);
    results.push(created);
  }
  return results;
};

export const updateJdCandidateDecisionMemory = (
  jdId: string,
  candidateId: string,
  decisionPayload: Record<string, any>
): any => {
  const map = getCandidatesMemoryMap();
  const list = map[jdId] || [];
  const historyEntry = {
    id: `hist-${Date.now()}`,
    status: decisionPayload.status,
    interviewRound: decisionPayload.interviewRound || null,
    interviewDate: decisionPayload.interviewDate || null,
    interviewerName: decisionPayload.interviewerName || null,
    feedback: decisionPayload.feedback || null,
    rejectionReason: decisionPayload.rejectionReason || null,
    updatedBy: 'Admin',
    updatedByRole: 'ADMIN',
    createdAt: new Date().toISOString(),
  };

  const cand = list.find(c => c.id === candidateId);
  if (!cand) {
    return {
      candidateId,
      workflowStatus: decisionPayload.status,
      ...historyEntry,
    };
  }
  cand.workflowStatus = decisionPayload.status;
  cand.interviewRound = decisionPayload.interviewRound || cand.interviewRound;
  cand.interviewDate = decisionPayload.interviewDate || cand.interviewDate;
  cand.interviewerName = decisionPayload.interviewerName || cand.interviewerName;
  cand.feedback = decisionPayload.feedback || cand.feedback;
  cand.rejectionReason = decisionPayload.rejectionReason || cand.rejectionReason;
  cand.decisionUpdatedAt = new Date().toISOString();
  cand.hiringHistory = [
    historyEntry,
    ...(Array.isArray(cand.hiringHistory) ? cand.hiringHistory : []),
  ];
  return cand;
};


