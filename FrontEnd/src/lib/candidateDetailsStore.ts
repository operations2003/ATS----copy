export interface StoredCandidateDetail {
  id: string;
  candidateId: string;
  jobId?: string;
  jobTitle?: string;
  clientName?: string;
  atsScore?: number | null;
  name: string;
  fatherName: string;
  contactNumber: string;
  email: string;
  dob: string;
  qualification: string;
  currentLocation: string;
  currentCtc: string;
  experience: string;
  process: string;
  languagesKnown: string;
  aadhaarNumber: string;
  panNumber: string;
  maritalStatus: string;
  altMobileNumber: string;
  organizationId?: string;
  submittedByUserId?: string;
  submittedByName?: string;
  submittedByEmail?: string;
  submittedAt?: string;
  updatedAt?: string;
}

declare global {
  var __candidateDetailsStore: StoredCandidateDetail[] | undefined;
}

export const getCandidateDetailsMemory = (): StoredCandidateDetail[] => {
  if (!globalThis.__candidateDetailsStore) {
    globalThis.__candidateDetailsStore = [];
  }
  return globalThis.__candidateDetailsStore;
};

export const replaceCandidateDetailsMemory = (list: StoredCandidateDetail[]): StoredCandidateDetail[] => {
  globalThis.__candidateDetailsStore = Array.isArray(list) ? [...list] : [];
  return globalThis.__candidateDetailsStore;
};

export const upsertCandidateDetailMemory = (input: Partial<StoredCandidateDetail>): StoredCandidateDetail => {
  const store = getCandidateDetailsMemory();
  const candidateId = String(input.candidateId || `cand-${Date.now()}`).trim();
  const jobId = input.jobId ? String(input.jobId).trim() : '';
  const id = String(input.id || (jobId ? `${candidateId}:::${jobId}` : candidateId));
  const now = new Date().toISOString();

  const idx = store.findIndex(
    (d) => d.id === id || (d.candidateId === candidateId && (!jobId || d.jobId === jobId))
  );
  const existing = idx >= 0 ? store[idx] : undefined;

  const saved: StoredCandidateDetail = {
    id,
    candidateId,
    jobId: jobId || existing?.jobId,
    jobTitle: input.jobTitle ?? existing?.jobTitle,
    clientName: input.clientName ?? existing?.clientName,
    atsScore: typeof input.atsScore === 'number' ? input.atsScore : (existing?.atsScore ?? null),
    name: String(input.name ?? existing?.name ?? '').trim(),
    fatherName: String(input.fatherName ?? existing?.fatherName ?? '').trim(),
    contactNumber: String(input.contactNumber ?? existing?.contactNumber ?? '').trim(),
    email: String(input.email ?? existing?.email ?? '').trim(),
    dob: String(input.dob ?? existing?.dob ?? '').trim(),
    qualification: String(input.qualification ?? existing?.qualification ?? '').trim(),
    currentLocation: String(input.currentLocation ?? existing?.currentLocation ?? '').trim(),
    currentCtc: String(input.currentCtc ?? existing?.currentCtc ?? '').trim(),
    experience: String(input.experience ?? existing?.experience ?? '').trim(),
    process: String(input.process ?? existing?.process ?? '').trim(),
    languagesKnown: String(input.languagesKnown ?? existing?.languagesKnown ?? '').trim(),
    aadhaarNumber: String(input.aadhaarNumber ?? existing?.aadhaarNumber ?? '').trim(),
    panNumber: String(input.panNumber ?? existing?.panNumber ?? '').trim().toUpperCase(),
    maritalStatus: String(input.maritalStatus ?? existing?.maritalStatus ?? '').trim(),
    altMobileNumber: String(input.altMobileNumber ?? existing?.altMobileNumber ?? '').trim(),
    organizationId: input.organizationId ?? existing?.organizationId ?? 'org-tasknera',
    submittedByUserId: input.submittedByUserId ?? existing?.submittedByUserId,
    submittedByName: input.submittedByName ?? existing?.submittedByName ?? 'Recruiter',
    submittedByEmail: input.submittedByEmail ?? existing?.submittedByEmail ?? '',
    submittedAt: existing?.submittedAt || input.submittedAt || now,
    updatedAt: now,
  };

  if (idx >= 0) {
    store[idx] = saved;
  } else {
    store.unshift(saved);
  }
  return saved;
};

export const findCandidateDetailMemory = (candidateId: string, jobId?: string): StoredCandidateDetail | null => {
  const store = getCandidateDetailsMemory();
  const targetKey = jobId ? `${candidateId}:::${jobId}` : candidateId;
  return (
    store.find((d) => d.id === targetKey) ||
    store.find((d) => d.candidateId === candidateId) ||
    null
  );
};

export const deleteCandidateDetailMemory = (idOrCandId: string): void => {
  const store = getCandidateDetailsMemory();
  globalThis.__candidateDetailsStore = store.filter(
    (d) => d.id !== idOrCandId && d.candidateId !== idOrCandId
  );
};
