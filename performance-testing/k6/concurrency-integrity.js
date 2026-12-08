import http from 'k6/http';
import { check, group } from 'k6';
import { Counter } from 'k6/metrics';
import { buildTestCvPdf } from '../fixtures/generate-cv.js';
import {
  BASE_URL,
  TEST_PASSWORD,
  SEED,
  authHeaders,
  safeJson,
  pickRecruiterEmail,
} from './lib/config.js';

export const duplicatePreventedCount = new Counter('ats_duplicate_prevented');

export const options = {
  scenarios: {
    concurrent_reads_and_updates: {
      executor: 'shared-iterations',
      vus: 10,
      iterations: 20,
      exec: 'concurrentCandidateContention',
      maxDuration: '30s',
    },
    simultaneous_duplicate_uploads: {
      executor: 'per-vu-iterations',
      vus: 5,
      iterations: 1,
      exec: 'simultaneousDuplicateCvUpload',
      startTime: '2s',
      maxDuration: '30s',
    },
    concurrent_job_creation: {
      executor: 'per-vu-iterations',
      vus: 5,
      iterations: 1,
      exec: 'concurrentJobCreate',
      startTime: '4s',
      maxDuration: '30s',
    },
    security_and_rbac: {
      executor: 'per-vu-iterations',
      vus: 2,
      iterations: 1,
      exec: 'securityAndTenantIsolation',
      startTime: '6s',
      maxDuration: '20s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
  },
};

export function setup() {
  const tokens = {};
  for (let i = 1; i <= 10; i++) {
    const email = pickRecruiterEmail(i);
    const r = http.post(`${BASE_URL}/auth/signin`, JSON.stringify({ email, password: TEST_PASSWORD }), {
      headers: { 'Content-Type': 'application/json' },
    });
    const j = safeJson(r);
    if (j?.token) tokens[email] = j.token;
  }
  const adminRes = http.post(
    `${BASE_URL}/auth/signin`,
    JSON.stringify({ email: SEED.adminEmail, password: TEST_PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } }
  );
  const adminToken = safeJson(adminRes)?.token || '';
  return { tokens, adminToken };
}

export function concurrentCandidateContention(data) {
  const email = pickRecruiterEmail(__VU);
  const token = data.tokens[email] || data.adminToken;
  const hdrs = authHeaders(token);
  const jobId = SEED.jobs[0].id;
  const candidateId = SEED.candidateIds[0];

  group('same_candidate_concurrent_read_write', () => {
    const readRes = http.get(`${BASE_URL}/candidates/${candidateId}`, { headers: hdrs });
    check(readRes, { 'concurrent read 200': (r) => r.status === 200 });

    const dec = __VU % 2 === 0 ? 'SUBMIT' : 'REVIEW';
    const updRes = http.patch(
      `${BASE_URL}/jobs/${jobId}/candidates/${candidateId}/decision`,
      JSON.stringify({ decision: dec }),
      { headers: hdrs }
    );
    check(updRes, { 'concurrent decision update 200': (r) => r.status === 200 });

    const overrideRes = http.post(
      `${BASE_URL}/evaluations/recruiter-override`,
      JSON.stringify({
        candidateId,
        jobId,
        requirementId: `req-contention-${__VU}`,
        requirementName: `Contention Check ${__VU}`,
        status: 'MATCHED',
        reason: `Verified by VU ${__VU}`,
      }),
      { headers: hdrs }
    );
    check(overrideRes, {
      'override update non-500': (r) => r.status < 500,
    });
  });
}

export function simultaneousDuplicateCvUpload(data) {
  const token = data.adminToken || data.tokens[pickRecruiterEmail(__VU)];
  const hdrs = authHeaders(token);
  const jobId = SEED.jobs[1].id;

  // All 5 VUs simultaneously upload the EXACT same PDF bytes & email to test deduplication
  const samePdf = buildTestCvPdf({
    fullName: 'Duplicate Dedup Candidate',
    email: 'dedup.identical.candidate@staging.local',
    phone: '+91 9811122233',
    uniqueTag: 'EXACT_SAME_RESUME_BYTES',
  });

  const res = http.post(
    `${BASE_URL}/jobs/${jobId}/candidates/upload`,
    {
      files: http.file(samePdf.buffer, 'duplicate_resume.pdf', 'application/pdf'),
    },
    { headers: { Authorization: `Bearer ${token}` } }
  );

  const body = safeJson(res);
  check(res, {
    'simultaneous upload non-500': (r) => r.status === 200 || r.status === 201,
  });
  if (body && (body.duplicatesSkipped > 0 || body.skippedCount > 0)) {
    duplicatePreventedCount.add(1);
  }
}

export function concurrentJobCreate(data) {
  const hdrs = authHeaders(data.adminToken);
  const res = http.post(
    `${BASE_URL}/jobs`,
    JSON.stringify({
      client: 'Concurrent Load Client',
      position: `Concurrent QA Role ${__VU}_${Date.now()}`,
      location: 'Remote',
      jdText: 'Need customer support specialist with 3 years experience, CRM, SQL, and communication.',
    }),
    { headers: hdrs }
  );
  check(res, {
    'concurrent job create 201': (r) => r.status === 201,
  });
}

export function securityAndTenantIsolation(data) {
  const tokenList = Object.values(data.tokens || {});
  const recruiterToken = tokenList.length > 0 ? tokenList[(__VU - 1) % tokenList.length] : '';
  const recruiterHdrs = authHeaders(recruiterToken);

  // 1. Expired/invalid token -> 401
  const badTokenRes = http.get(`${BASE_URL}/auth/me`, {
    headers: { Authorization: 'Bearer invalid.jwt.token' },
    responseCallback: http.expectedStatuses(401),
  });
  check(badTokenRes, {
    'invalid token returns 401': (r) => r.status === 401,
  });

  // 2. RBAC: MEMBER cannot access Super Admin or Admin-only stage transition
  const superAdminRes = http.get(`${BASE_URL}/super-admin/stats`, {
    headers: recruiterHdrs,
    responseCallback: http.expectedStatuses(403),
  });
  check(superAdminRes, {
    'MEMBER blocked from super-admin (403)': (r) => r.status === 403,
  });

  const memberStageMove = http.post(
    `${BASE_URL}/pipeline/stage`,
    JSON.stringify({
      candidateId: SEED.candidateIds[0],
      requisitionId: SEED.jobs[0].id,
      stage: 'Shortlisted',
    }),
    {
      headers: recruiterHdrs,
      responseCallback: http.expectedStatuses(403),
    }
  );
  check(memberStageMove, {
    'MEMBER blocked from pipeline stage move (403)': (r) => r.status === 403,
  });

  // 3. Cross-tenant leakage: Org A recruiter accessing Org B job/candidate -> 403/404
  const crossJobRes = http.get(`${BASE_URL}/jobs/${SEED.otherOrgJobId}`, {
    headers: recruiterHdrs,
    responseCallback: http.expectedStatuses(403, 404),
  });
  check(crossJobRes, {
    'cross-org job denied (403/404)': (r) => r.status === 403 || r.status === 404,
  });

  const crossCandRes = http.get(`${BASE_URL}/candidates/${SEED.otherOrgCandidateId}`, {
    headers: recruiterHdrs,
    responseCallback: http.expectedStatuses(403, 404),
  });
  check(crossCandRes, {
    'cross-org candidate denied (403/404)': (r) => r.status === 403 || r.status === 404,
  });
}
