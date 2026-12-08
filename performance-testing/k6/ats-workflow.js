import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';
import { buildTestCvPdf } from '../fixtures/generate-cv.js';
import {
  BASE_URL,
  TEST_PASSWORD,
  SEED,
  authHeaders,
  safeJson,
  pickRecruiterEmail,
  pickJobId,
  pickCandidateId,
  checkNoTenantLeakage,
} from './lib/config.js';

const TARGET_VUS = Number(__ENV.TARGET_VUS || 10);
const DURATION = __ENV.TEST_DURATION || '30s';

export const dashboardDuration = new Trend('ats_dashboard_duration', true);
export const candidatesDuration = new Trend('ats_candidates_list_duration', true);
export const searchDuration = new Trend('ats_search_duration', true);
export const profileDuration = new Trend('ats_profile_duration', true);
export const uploadDuration = new Trend('ats_cv_upload_duration', true);
export const evalDuration = new Trend('ats_ai_eval_duration', true);
export const statusUpdateDuration = new Trend('ats_status_update_duration', true);

export const tenantLeakDetected = new Rate('ats_tenant_leak_rate');
export const batchCompletedCounter = new Counter('ats_batch_cv_completed');
export const batchFailedCounter = new Counter('ats_batch_cv_failed');

export const options = {
  scenarios: {
    recruiters: {
      executor: 'constant-vus',
      vus: TARGET_VUS,
      duration: DURATION,
      gracefulStop: '10s',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<1000'],
    http_req_failed: ['rate<0.01'],
    ats_dashboard_duration: ['p(95)<3000'],
    ats_tenant_leak_rate: ['rate==0'],
  },
};

export default function () {
  const vu = __VU;
  const iter = __ITER;
  const email = pickRecruiterEmail(vu);
  const jobId = pickJobId(vu, iter);
  const candidateId = pickCandidateId(vu, iter);
  let token = '';

  // 1. Login
  group('01_login', () => {
    const res = http.post(
      `${BASE_URL}/auth/signin`,
      JSON.stringify({ email, password: TEST_PASSWORD }),
      {
        headers: { 'Content-Type': 'application/json' },
        tags: { step: 'login' },
      }
    );
    const body = safeJson(res);
    check(res, {
      'login HTTP 200': (r) => r.status === 200,
      'login token issued': () => Boolean(body && body.token),
    });
    if (body && body.token) {
      token = body.token;
    }
  });

  if (!token) {
    sleep(0.5);
    return;
  }

  const hdrs = authHeaders(token);

  // 2. Open dashboard
  group('02_dashboard', () => {
    const res = http.get(`${BASE_URL}/dashboard/summary`, {
      headers: hdrs,
      tags: { step: 'dashboard' },
    });
    dashboardDuration.add(res.timings.duration);
    const noLeak = checkNoTenantLeakage(res, SEED.otherOrgCandidateId) &&
      checkNoTenantLeakage(res, 'Confidential Org B Role');
    tenantLeakDetected.add(noLeak ? 0 : 1);
    check(res, {
      'dashboard HTTP 200': (r) => r.status === 200,
      'dashboard < 3000ms': (r) => r.timings.duration < 3000,
      'dashboard tenant isolated': () => noLeak,
    });
  });

  // 3. Fetch candidate listings
  group('03_candidate_listings', () => {
    const resPool = http.get(`${BASE_URL}/candidates?limit=25&page=1`, {
      headers: hdrs,
      tags: { step: 'candidates_pool' },
    });
    candidatesDuration.add(resPool.timings.duration);
    const noLeak = checkNoTenantLeakage(resPool, SEED.otherOrgCandidateId);
    tenantLeakDetected.add(noLeak ? 0 : 1);
    check(resPool, {
      'candidates pool HTTP 200': (r) => r.status === 200,
      'candidates pool tenant isolated': () => noLeak,
    });

    const resJobCands = http.get(`${BASE_URL}/jobs/${jobId}/candidates`, {
      headers: hdrs,
      tags: { step: 'job_candidates' },
    });
    candidatesDuration.add(resJobCands.timings.duration);
    check(resJobCands, {
      'job candidates HTTP 200': (r) => r.status === 200,
    });
  });

  // 4. Search and filter candidates
  group('04_search_filter', () => {
    const resSearch = http.get(`${BASE_URL}/candidates?search=Support&limit=20&page=1`, {
      headers: hdrs,
      tags: { step: 'search_candidates' },
    });
    searchDuration.add(resSearch.timings.duration);
    check(resSearch, {
      'search candidates HTTP 200': (r) => r.status === 200,
    });

    const resEvals = http.get(`${BASE_URL}/evaluations`, {
      headers: hdrs,
      tags: { step: 'evaluations_filter' },
    });
    searchDuration.add(resEvals.timings.duration);
    check(resEvals, {
      'evaluations HTTP 200': (r) => r.status === 200,
    });
  });

  // 5. Open candidate profile
  group('05_candidate_profile', () => {
    const resProf = http.get(`${BASE_URL}/candidates/${candidateId}`, {
      headers: hdrs,
      tags: { step: 'candidate_profile' },
    });
    profileDuration.add(resProf.timings.duration);
    check(resProf, {
      'candidate profile HTTP 200': (r) => r.status === 200,
    });

    const resHist = http.get(`${BASE_URL}/candidates/${candidateId}/evaluations`, {
      headers: hdrs,
      tags: { step: 'candidate_eval_history' },
    });
    profileDuration.add(resHist.timings.duration);
    check(resHist, {
      'candidate eval history HTTP 200': (r) => r.status === 200,
    });
  });

  // 6 & 7. Upload test CV + async parsing/scoring + non-blocking API check (step 8 interleaved)
  let batchId = '';
  group('06_upload_cv', () => {
    const batchRes = http.post(
      `${BASE_URL}/jobs/${jobId}/candidates/batch`,
      JSON.stringify({ totalFiles: 1 }),
      { headers: hdrs, tags: { step: 'batch_create' } }
    );
    const batchJson = safeJson(batchRes);
    check(batchRes, {
      'batch create HTTP 201': (r) => r.status === 201,
    });
    batchId = batchJson?.batchId || '';

    if (batchId) {
      const uniqueKey = `vu${vu}_it${iter}_${Date.now()}`;
      const pdfBytes = buildTestCvPdf({
        fullName: `Load Candidate ${vu} ${iter}`,
        email: `load.vu${vu}.it${iter}.${Date.now()}@staging.local`,
        phone: `+91 98${String((vu * 100000 + iter * 7919) % 90000000 + 10000000)}`,
        uniqueTag: uniqueKey,
      });

      const uploadRes = http.post(
        `${BASE_URL}/jobs/${jobId}/candidates/batch/${batchId}/upload`,
        {
          files: http.file(pdfBytes.buffer, `cv_${uniqueKey}.pdf`, 'application/pdf'),
        },
        {
          headers: { Authorization: `Bearer ${token}` },
          tags: { step: 'batch_upload' },
        }
      );
      uploadDuration.add(uploadRes.timings.duration);
      check(uploadRes, {
        'cv upload HTTP 200': (r) => r.status === 200,
      });
    }
  });

  // 8. View job listings while async CV parsing/scoring executes in background
  group('08_view_jobs', () => {
    const resJobs = http.get(`${BASE_URL}/jobs`, {
      headers: hdrs,
      tags: { step: 'jobs_list' },
    });
    const noLeak = checkNoTenantLeakage(resJobs, 'Confidential Org B Role');
    tenantLeakDetected.add(noLeak ? 0 : 1);
    check(resJobs, {
      'jobs list HTTP 200': (r) => r.status === 200,
      'jobs tenant isolated': () => noLeak,
    });

    const resJobDetail = http.get(`${BASE_URL}/jobs/${jobId}`, {
      headers: hdrs,
      tags: { step: 'job_detail' },
    });
    check(resJobDetail, {
      'job detail HTTP 200': (r) => r.status === 200,
    });
  });

  // 7. Poll async batch scoring completion & trigger explicit scoring check
  group('07_ai_parsing_scoring', () => {
    if (batchId) {
      let settled = false;
      for (let attempt = 0; attempt < 15; attempt++) {
        const pollRes = http.get(`${BASE_URL}/jobs/${jobId}/candidates/batch/${batchId}`, {
          headers: hdrs,
          tags: { step: 'batch_poll' },
        });
        const pj = safeJson(pollRes);
        const batch = pj?.metrics ?? pj?.batch?.metrics ?? pj?.batch;
        if (batch && batch.queuedCount === 0 && batch.processingCount === 0) {
          settled = true;
          if ((batch.failedCount || 0) > 0) {
            batchFailedCounter.add(1);
          } else {
            batchCompletedCounter.add(1);
          }
          break;
        }
        sleep(0.35);
      }
      check(settled, {
        'async CV batch settled within timeout': (v) => v === true,
      });
    }

    const resEval = http.post(
      `${BASE_URL}/jobs/${jobId}/candidates/${candidateId}/evaluate`,
      JSON.stringify({}),
      { headers: hdrs, tags: { step: 'trigger_scoring' } }
    );
    evalDuration.add(resEval.timings.duration);
    check(resEval, {
      'trigger AI scoring HTTP 200': (r) => r.status === 200,
    });
  });

  // 9. Update candidate status & inspect pipeline
  group('09_update_status', () => {
    const resDec = http.patch(
      `${BASE_URL}/jobs/${jobId}/candidates/${candidateId}/decision`,
      JSON.stringify({ decision: 'REVIEW' }),
      { headers: hdrs, tags: { step: 'update_decision' } }
    );
    statusUpdateDuration.add(resDec.timings.duration);
    check(resDec, {
      'candidate decision update HTTP 200': (r) => r.status === 200,
    });

    const resPipe = http.get(`${BASE_URL}/pipeline/candidates`, {
      headers: hdrs,
      tags: { step: 'pipeline_list' },
    });
    check(resPipe, {
      'pipeline candidates HTTP 200': (r) => r.status === 200,
    });
  });

  // 10. Logout & validate session revocation / unauthenticated rejection
  group('10_logout', () => {
    token = '';
    const unauthRes = http.get(`${BASE_URL}/auth/me`, {
      headers: { 'Content-Type': 'application/json' },
      tags: { step: 'logout_verify' },
      responseCallback: http.expectedStatuses(401),
    });
    check(unauthRes, {
      'post-logout /auth/me rejected (401)': (r) => r.status === 401,
    });
  });

  sleep(0.2);
}
