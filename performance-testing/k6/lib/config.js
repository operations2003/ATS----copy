import { check } from 'k6';

export const BASE_URL = (__ENV.K6_BASE_URL || 'http://127.0.0.1:5050/api').replace(/\/+$/, '');
export const TEST_PASSWORD = __ENV.K6_TEST_PASSWORD || 'LoadTest!Stage2026';

export const SEED = JSON.parse(open('../../config/seeded-staging.json'));

export function authHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

export function safeJson(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

export function pickRecruiterEmail(vuId) {
  const list = SEED.recruiters || [];
  if (list.length === 0) return SEED.adminEmail;
  return list[(vuId - 1) % list.length];
}

export function pickJobId(vuId, iter) {
  const jobs = SEED.jobs || [];
  return jobs[(vuId + iter) % jobs.length].id;
}

export function pickCandidateId(vuId, iter) {
  const cands = SEED.candidateIds || [];
  return cands[(vuId * 3 + iter) % cands.length];
}

export function checkNoTenantLeakage(res, forbiddenToken) {
  if (!forbiddenToken || !res || typeof res.body !== 'string') return true;
  return !res.body.includes(forbiddenToken);
}

export function assertStatus(res, allowedCodes, label) {
  const codes = Array.isArray(allowedCodes) ? allowedCodes : [allowedCodes];
  return check(res, {
    [`${label} status OK`]: (r) => codes.includes(r.status),
  });
}
