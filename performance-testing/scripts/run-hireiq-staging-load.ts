import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn, ChildProcess } from 'child_process';
import { createRequire } from 'module';

const cjsRequire = createRequire(process.cwd() + '/package.json');
const rootDir = path.resolve(process.cwd(), '..').endsWith('ATS - Demo')
  ? path.resolve(process.cwd(), '..')
  : process.cwd();
const backendDir = path.join(rootDir, 'backend');
const perfDir = path.join(rootDir, 'performance-testing');
const resultsDir = path.join(perfDir, 'results');
fs.mkdirSync(resultsDir, { recursive: true });

const { MongoMemoryReplSet } = cjsRequire(path.join(perfDir, 'node_modules', 'mongodb-memory-server'));
const { PrismaClient } = cjsRequire(path.join(backendDir, 'node_modules', '@prisma/client'));
const bcrypt = cjsRequire(path.join(backendDir, 'node_modules', 'bcryptjs'));
const { buildTestCvPdf } = cjsRequire(path.join(perfDir, 'fixtures', 'generate-cv.js'));

const PHASE = process.env.PERF_PHASE || 'baseline';
const DB_NAME = 'hireiq_staging';
const MOCK_AI_PORT = Number(process.env.MOCK_AI_PORT || 8055);
const BACKEND_PORT = Number(process.env.STAGING_BACKEND_PORT || 5055);
const BASE_API = `http://127.0.0.1:${BACKEND_PORT}/api`;
const TEST_PASSWORD = 'StageLoad!User2026';

interface MetricSample {
  activity: string;
  endpoint: string;
  status: number;
  ok: boolean;
  ms: number;
  bytes?: number;
  error?: string;
}

function calcStats(samples: number[]) {
  if (!samples.length) return { count: 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  const s = [...samples].sort((a, b) => a - b);
  const pct = (p: number) => Math.round((s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] || 0) * 100) / 100;
  const mean = Math.round((s.reduce((a, b) => a + b, 0) / s.length) * 100) / 100;
  return {
    count: s.length,
    minMs: Math.round(s[0] * 100) / 100,
    meanMs: mean,
    p50Ms: pct(50),
    p95Ms: pct(95),
    p99Ms: pct(99),
    maxMs: Math.round(s[s.length - 1] * 100) / 100,
  };
}

async function timedRequest(
  activity: string,
  url: string,
  init: RequestInit & { token?: string; acceptErrorStatuses?: number[] } = {}
): Promise<{ status: number; json: any; text: string; ms: number; sample: MetricSample }> {
  const { token, acceptErrorStatuses, ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers || {});
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...fetchInit, headers });
    const buf = await res.arrayBuffer();
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    const text = Buffer.from(buf).toString('utf8');
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    const isOk = res.ok || Boolean(acceptErrorStatuses && acceptErrorStatuses.includes(res.status));
    return {
      status: res.status,
      json,
      text,
      ms,
      sample: {
        activity,
        endpoint: url.replace(BASE_API, ''),
        status: res.status,
        ok: isOk,
        ms,
        bytes: buf.byteLength,
        error: isOk ? undefined : json?.error || json?.message || `HTTP ${res.status}`,
      },
    };
  } catch (err: any) {
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    return {
      status: 0,
      json: null,
      text: '',
      ms,
      sample: {
        activity,
        endpoint: url.replace(BASE_API, ''),
        status: 0,
        ok: false,
        ms,
        error: err?.message || String(err),
      },
    };
  }
}

async function waitForHttp(url: string, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function seedStagingDatabase(prisma: any) {
  const hash = await bcrypt.hash(TEST_PASSWORD, 10);
  const orgId = 'org-stage-perf';
  const isoOrgId = 'org-stage-isolated';

  await prisma.organization.createMany({
    data: [
      {
        id: orgId,
        name: 'HireIQ Staging Org A',
        status: 'ACTIVE',
        subscriptionPlan: 'ENTERPRISE',
        maxUsers: 100,
        maxRecruiters: 100,
        maxActiveJobs: 500,
        maxResumesPerMonth: 50000,
        allowJdUpload: true,
      },
      {
        id: isoOrgId,
        name: 'HireIQ Staging Isolated Org B',
        status: 'ACTIVE',
        subscriptionPlan: 'ENTERPRISE',
        maxUsers: 50,
        maxRecruiters: 50,
        maxActiveJobs: 200,
        maxResumesPerMonth: 10000,
        allowJdUpload: true,
      },
    ],
  });

  // Seed 4-tier RBAC definitions
  const tiers = [
    {
      code: 'ADMIN',
      name: 'Admin',
      description: 'Full org admin',
      permissions: [
        'CANDIDATES.READ', 'CANDIDATES.CREATE', 'CANDIDATES.EDIT', 'CANDIDATES.DELETE', 'CANDIDATES.EXPORT', 'CANDIDATES.VIEW_SENSITIVE_PII', 'CANDIDATES.DOWNLOAD_CV',
        'JOBS.READ', 'JOBS.CREATE', 'JOBS.EDIT', 'JOBS.DELETE', 'JOBS.EXPORT', 'JOBS.ASSIGN_RECRUITERS',
        'APPLICATIONS.READ', 'APPLICATIONS.CREATE', 'APPLICATIONS.EDIT', 'APPLICATIONS.DELETE',
        'PIPELINE.READ', 'PIPELINE.MOVE_EARLY_STAGE', 'PIPELINE.APPROVE_SHORTLIST', 'PIPELINE.APPROVE_FINAL_STAGE', 'PIPELINE.BULK_ACTION',
        'CLIENTS.READ', 'CLIENTS.CREATE', 'CLIENTS.EDIT', 'CLIENTS.DELETE', 'CLIENTS.VIEW_COMMERCIALS',
        'TASKS.READ_OWN', 'TASKS.READ_TEAM', 'TASKS.CREATE', 'TASKS.ASSIGN_OTHERS', 'TASKS.EDIT', 'TASKS.DELETE',
        'OFFERS.READ', 'OFFERS.CREATE', 'OFFERS.EDIT', 'OFFERS.DELETE', 'OFFERS.MANAGE_INVOICE',
        'REPORTS.VIEW', 'REPORTS.EXPORT_MIS', 'AUDIT.VIEW', 'AUDIT.RESTORE_DELETED', 'ADMIN.MANAGE_USERS', 'ADMIN.MANAGE_ROLES',
      ],
    },
    {
      code: 'MANAGER',
      name: 'Manager',
      description: 'Delivery Manager',
      permissions: [
        'CANDIDATES.READ', 'CANDIDATES.CREATE', 'CANDIDATES.EDIT', 'CANDIDATES.EXPORT', 'CANDIDATES.VIEW_SENSITIVE_PII', 'CANDIDATES.DOWNLOAD_CV',
        'JOBS.READ', 'JOBS.CREATE', 'JOBS.EDIT', 'JOBS.EXPORT', 'JOBS.ASSIGN_RECRUITERS',
        'APPLICATIONS.READ', 'APPLICATIONS.CREATE', 'APPLICATIONS.EDIT',
        'PIPELINE.READ', 'PIPELINE.MOVE_EARLY_STAGE', 'PIPELINE.APPROVE_SHORTLIST', 'PIPELINE.APPROVE_FINAL_STAGE', 'PIPELINE.BULK_ACTION',
        'CLIENTS.READ', 'CLIENTS.CREATE', 'CLIENTS.EDIT', 'CLIENTS.VIEW_COMMERCIALS',
        'TASKS.READ_OWN', 'TASKS.READ_TEAM', 'TASKS.CREATE', 'TASKS.ASSIGN_OTHERS', 'TASKS.EDIT',
        'OFFERS.READ', 'OFFERS.CREATE', 'OFFERS.EDIT', 'OFFERS.MANAGE_INVOICE',
        'REPORTS.VIEW', 'REPORTS.EXPORT_MIS', 'AUDIT.VIEW',
      ],
    },
    {
      code: 'TEAM_LEADER',
      name: 'Team Lead',
      description: 'Team Lead',
      permissions: [
        'CANDIDATES.READ', 'CANDIDATES.CREATE', 'CANDIDATES.EDIT', 'CANDIDATES.DOWNLOAD_CV',
        'JOBS.READ', 'JOBS.CREATE', 'JOBS.EDIT', 'JOBS.ASSIGN_RECRUITERS',
        'APPLICATIONS.READ', 'APPLICATIONS.CREATE', 'APPLICATIONS.EDIT',
        'PIPELINE.READ', 'PIPELINE.MOVE_EARLY_STAGE', 'PIPELINE.APPROVE_SHORTLIST',
        'CLIENTS.READ',
        'TASKS.READ_OWN', 'TASKS.READ_TEAM', 'TASKS.CREATE', 'TASKS.ASSIGN_OTHERS', 'TASKS.EDIT',
        'OFFERS.READ',
        'REPORTS.VIEW',
      ],
    },
    {
      code: 'RECRUITER',
      name: 'Recruiter',
      description: 'Recruiter',
      permissions: [
        'CANDIDATES.READ', 'CANDIDATES.CREATE', 'CANDIDATES.EDIT', 'CANDIDATES.DOWNLOAD_CV',
        'JOBS.READ',
        'APPLICATIONS.READ', 'APPLICATIONS.CREATE',
        'PIPELINE.READ', 'PIPELINE.MOVE_EARLY_STAGE',
        'CLIENTS.READ',
        'TASKS.READ_OWN', 'TASKS.CREATE', 'TASKS.EDIT',
        'REPORTS.VIEW',
      ],
    },
  ];
  for (const r of tiers) {
    await prisma.roleDefinition.create({
      data: { id: crypto.randomUUID(), organizationId: orgId, code: r.code, name: r.name, description: r.description, permissions: r.permissions },
    });
  }

  // 10 test accounts: 2 ADMIN, 2 MANAGER, 2 TEAM_LEADER, 4 RECRUITER
  const usersSpec: Array<{ email: string; name: string; role: string; team: string }> = [
    { email: 'perf.admin1@staging.local', name: 'Perf Admin 1', role: 'ADMIN', team: 'Leadership' },
    { email: 'perf.admin2@staging.local', name: 'Perf Admin 2', role: 'ADMIN', team: 'Leadership' },
    { email: 'perf.mgr1@staging.local', name: 'Perf Manager 1', role: 'MANAGER', team: 'PodAlpha' },
    { email: 'perf.mgr2@staging.local', name: 'Perf Manager 2', role: 'MANAGER', team: 'PodBeta' },
    { email: 'perf.tl1@staging.local', name: 'Perf TL 1', role: 'TEAM_LEADER', team: 'PodAlpha' },
    { email: 'perf.tl2@staging.local', name: 'Perf TL 2', role: 'TEAM_LEADER', team: 'PodBeta' },
    { email: 'perf.rec1@staging.local', name: 'Perf Recruiter 1', role: 'RECRUITER', team: 'PodAlpha' },
    { email: 'perf.rec2@staging.local', name: 'Perf Recruiter 2', role: 'RECRUITER', team: 'PodAlpha' },
    { email: 'perf.rec3@staging.local', name: 'Perf Recruiter 3', role: 'RECRUITER', team: 'PodBeta' },
    { email: 'perf.rec4@staging.local', name: 'Perf Recruiter 4', role: 'RECRUITER', team: 'PodBeta' },
  ];

  const userIds: string[] = [];
  for (let i = 0; i < usersSpec.length; i++) {
    const u = usersSpec[i];
    const id = crypto.randomUUID();
    userIds.push(id);
    await prisma.user.create({
      data: {
        id,
        email: u.email,
        name: u.name,
        password: hash,
        role: u.role,
        team: u.team,
        assignedTeams: u.role === 'MANAGER' ? ['PodAlpha', 'PodBeta'] : [],
        organizationId: orgId,
        isActive: true,
        allowJdUpload: true,
      },
    });
  }

  // 5 Clients
  const clients: any[] = [];
  const clientNames = ['Apex Fintech', 'Veloce Cloud', 'Nova HealthTech', 'Zenith Retail', 'Orbit Systems'];
  for (let i = 0; i < clientNames.length; i++) {
    const cid = crypto.randomUUID();
    clients.push({ id: cid, name: clientNames[i] });
    await prisma.client.create({
      data: {
        id: cid,
        clientCode: `CLT-${1001 + i}`,
        organizationId: orgId,
        name: clientNames[i],
        normalizedName: clientNames[i].toLowerCase(),
        contactName: `Contact ${i + 1}`,
        email: `client${i + 1}@staging.local`,
        status: 'ACTIVE',
        replacementPeriodDays: 90,
      },
    });
  }

  // 10 Active Jobs with requirements & recruiter assignments
  const jobIds: string[] = [];
  for (let i = 0; i < 10; i++) {
    const jid = crypto.randomUUID();
    jobIds.push(jid);
    const cl = clients[i % clients.length];
    const owner = userIds[i % 2];
    const recA = userIds[6 + (i % 4)];
    const recB = userIds[6 + ((i + 1) % 4)];
    await prisma.job.create({
      data: {
        id: jid,
        jobCode: `JOB-${1001 + i}`,
        clientId: cl.id,
        client: cl.name,
        position: `Customer Support & Operations Lead ${i + 1}`,
        location: i % 2 === 0 ? 'Bengaluru' : 'Pune',
        work_mode: 'Hybrid',
        salary: '12-18 LPA',
        jd_text: 'Mandatory: 3+ years Customer Support, CRM, English Communication, SQL, Escalation Management. Preferred: Excel, Voice Process.',
        skillsRequired: ['Customer Support', 'CRM', 'SQL', 'Excel', 'Communication'],
        mandatorySkills: ['Customer Support', 'CRM', 'SQL'],
        preferredSkills: ['Excel', 'Communication'],
        openingsCount: 3,
        status: 'active',
        created_by: owner,
        ownerId: owner,
        organizationId: orgId,
        requirements: {
          create: [
            { requirement: 'Customer Support experience 3+ years', category: 'Experience', weight: 2.0, is_mandatory: true, recruiter_confirmed: true },
            { requirement: 'CRM workflow & ticketing tools', category: 'Tool', weight: 1.5, is_mandatory: true, recruiter_confirmed: true },
            { requirement: 'SQL & Excel reporting', category: 'Technical Skill', weight: 1.0, is_mandatory: false, recruiter_confirmed: true },
          ],
        },
        recruiters: {
          create: [
            { organizationId: orgId, userId: recA, assignmentRole: 'LEAD_RECRUITER', isActive: true },
            ...(recB !== recA ? [{ organizationId: orgId, userId: recB, assignmentRole: 'RECRUITER', isActive: true }] : []),
          ],
        },
      },
    });
  }

  // 100 Permanent Candidates + 100 Applications + 40 Evaluations + 20 Submissions + 10 Tasks + 5 Offers
  const candidateIds: string[] = [];
  const applicationIds: string[] = [];
  const skillsPool = ['React', 'TypeScript', 'Customer Support', 'CRM', 'SQL', 'Python', 'Java', 'Excel', 'AWS'];
  for (let i = 0; i < 100; i++) {
    const cid = crypto.randomUUID();
    candidateIds.push(cid);
    const jid = jobIds[i % jobIds.length];
    const creator = userIds[i % userIds.length];
    const sk1 = skillsPool[i % skillsPool.length];
    const sk2 = skillsPool[(i + 2) % skillsPool.length];
    await prisma.candidate.create({
      data: {
        id: cid,
        candidateCode: `CAND-${1001 + i}`,
        organizationId: orgId,
        job_id: jid,
        name: `Stage Candidate ${String(i + 1).padStart(3, '0')}`,
        email: `cand.seed.${i + 1}@staging.local`,
        phone: `98000${String(10000 + i)}`,
        location: i % 3 === 0 ? 'Bengaluru' : i % 3 === 1 ? 'Pune' : 'Mumbai',
        total_experience: `${2 + (i % 6)} Years`,
        current_title: 'Senior Support Specialist',
        current_company: 'TechFlow Ops',
        parsing_status: 'PARSED',
        processing_stage: 'completed',
        raw_text: `Stage Candidate ${i + 1} Email: cand.seed.${i + 1}@staging.local Phone: 98000${String(10000 + i)} Experience: ${2 + (i % 6)} Years Skills: Customer Support, CRM, SQL, ${sk1}, ${sk2}, English Communication`,
        created_by: creator,
        skills: { create: [{ skill: 'Customer Support' }, { skill: sk1 }, { skill: sk2 }] },
      },
    });

    const appId = crypto.randomUUID();
    applicationIds.push(appId);
    const stages = ['NEW_CV', 'AI_SCREENING', 'RECRUITER_REVIEW', 'SHORTLISTED', 'SUBMITTED_TO_CLIENT', 'JOINED'];
    const st = i < 30 ? 'NEW_CV' : stages[i % stages.length];
    await prisma.candidateApplication.create({
      data: {
        id: appId,
        applicationCode: `APP-${1001 + i}`,
        organizationId: orgId,
        job_id: jid,
        candidate_id: cid,
        assignedRecruiterId: userIds[6 + (i % 4)],
        stage: st,
        currentStage: st,
        match_score: 60 + (i % 35),
        status: 'active',
      },
    });

    if (i < 40) {
      await prisma.evaluation.create({
        data: {
          id: crypto.randomUUID(),
          organizationId: orgId,
          candidateId: cid,
          jobId: jid,
          applicationId: appId,
          createdByUserId: creator,
          evaluatedBy: creator,
          score: 68 + (i % 28),
          atsScore: 68 + (i % 28),
          decision: i % 3 === 0 ? 'SUBMIT' : 'REVIEW',
          status: 'COMPLETED',
        },
      });
    }

    if (i < 15) {
      const cl = clients[i % clients.length];
      await prisma.submission.create({
        data: {
          id: crypto.randomUUID(),
          organizationId: orgId,
          clientId: cl.id,
          applicationId: appId,
          candidateId: cid,
          jobId: jid,
          submittedById: creator,
          submissionKey: `${cid}:::${jid}`,
          clientName: cl.name,
          jobTitle: `Customer Support & Operations Lead ${(i % 10) + 1}`,
          candidateName: `Stage Candidate ${String(i + 1).padStart(3, '0')}`,
          status: 'SUBMITTED',
        },
      });
    }
  }

  return { orgId, isoOrgId, usersSpec, userIds, clients, jobIds, candidateIds, applicationIds };
}

async function main() {
  console.log(`\n=== HireIQ Staging Performance & Concurrency Suite [PHASE=${PHASE}] ===`);
  const replset = await MongoMemoryReplSet.create({
    replSet: { name: 'rs0', count: 1, dbName: DB_NAME, storageEngine: 'wiredTiger' },
  });
  const STAGING_DB_URL = replset.getUri(DB_NAME);

  let mockAiProc: ChildProcess | null = null;
  let backendProc: ChildProcess | null = null;
  const prisma = new PrismaClient({ datasources: { db: { url: STAGING_DB_URL } } });

  try {
    console.log(`[1/5] Pushing Prisma schema to staging MongoMemoryReplSet URI: ${STAGING_DB_URL}`);
    await new Promise<void>((resolve, reject) => {
      const pushProc = spawn(
        process.execPath,
        [path.join(backendDir, 'node_modules', 'prisma', 'build', 'index.js'), 'db', 'push', '--skip-generate', '--accept-data-loss'],
        {
          cwd: backendDir,
          env: {
            ...process.env,
            DATABASE_URL: STAGING_DB_URL,
            PRISMA_HIDE_UPDATE_MESSAGE: '1',
            CHECKPOINT_DISABLE: '1',
          },
          stdio: ['ignore', 'inherit', 'inherit'],
        }
      );
      const timer = setTimeout(() => {
        pushProc.kill('SIGTERM');
        reject(new Error('prisma db push timed out after 90s'));
      }, 90000);
      pushProc.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`prisma db push exited with code ${code}`));
      });
      pushProc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    console.log('[2/5] Seeding isolated staging organization (zero production impact)...');
    const seeded = await seedStagingDatabase(prisma);

    console.log(`[3/5] Starting Mock AI Server (:${MOCK_AI_PORT}) & Instrumented Staging Backend (:${BACKEND_PORT})...`);
    mockAiProc = spawn('node', [path.join(perfDir, 'scripts', 'mock-ai-server.mjs')], {
      env: { ...process.env, MOCK_AI_PORT: String(MOCK_AI_PORT), MOCK_PARSE_DELAY_MS: '60', MOCK_EVAL_DELAY_MS: '90' },
      stdio: 'ignore',
    });
    await waitForHttp(`http://127.0.0.1:${MOCK_AI_PORT}/health`);

    backendProc = spawn(
      process.execPath,
      [
        path.join(backendDir, 'node_modules', 'ts-node', 'dist', 'bin.js'),
        '-P',
        path.join(backendDir, 'tsconfig.json'),
        '--transpile-only',
        path.join(perfDir, 'scripts', 'staging-backend-process.ts'),
      ],
      {
        cwd: backendDir,
        shell: false,
        env: {
          ...process.env,
          NODE_PATH: path.join(backendDir, 'node_modules'),
          DATABASE_URL: STAGING_DB_URL,
          PORT: String(BACKEND_PORT),
          NODE_ENV: 'development',
          JWT_SECRET: 'hireiq-staging-loadtest-secret-key-2026',
          DOCUMENT_PROCESSOR_URL: `http://127.0.0.1:${MOCK_AI_PORT}`,
          GEMINI_API_KEY: '',
          STAGING_DISABLE_EXTERNAL_AI: 'true',
          ALLOW_DETERMINISTIC_FALLBACK_ON_AI_ERROR: 'true',
          ENABLE_DB_QUERY_TELEMETRY: 'true',
          DB_MAX_POOL_SIZE: '50',
          DB_MIN_POOL_SIZE: '5',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    backendProc.stderr?.on('data', (d) => process.stderr.write(`[Backend ERR] ${d}`));
    backendProc.on('exit', (code) => {
      if (code && code !== 0) console.error(`[Backend Exited Early] code=${code}`);
    });
    await waitForHttp(`http://127.0.0.1:${BACKEND_PORT}/api/health`);
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/__staging_telemetry/reset`, { method: 'POST' });

    console.log('[4/5] Running 10 Concurrent Users Mixed ATS Load Test (3 cycles each = 30 workflows)...');
    const samples: MetricSample[] = [];
    const loadStart = performance.now();

    const runVirtualUser = async (vuIdx: number) => {
      const user = seeded.usersSpec[vuIdx];
      let token = '';

      for (let round = 0; round < 3; round++) {
        // 1. Login
        const loginRes = await timedRequest('01_login', `${BASE_API}/auth/signin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: user.email, password: TEST_PASSWORD }),
        });
        samples.push(loginRes.sample);
        if (loginRes.json?.token) token = loginRes.json.token;
        if (!token) continue;

        // 2. Dashboard Loading
        const [dashSum, dashAna] = await Promise.all([
          timedRequest('02_dashboard_summary', `${BASE_API}/dashboard/summary`, { token }),
          timedRequest('02_dashboard_analytics', `${BASE_API}/dashboard/analytics?datePreset=30d`, { token }),
        ]);
        samples.push(dashSum.sample, dashAna.sample);

        // 3. Candidate Search
        const searchTerms = ['Customer Support', 'React', 'Bengaluru', 'cand.seed'];
        const q = encodeURIComponent(searchTerms[(vuIdx + round) % searchTerms.length]);
        const searchRes = await timedRequest('03_candidate_search', `${BASE_API}/candidates?search=${q}&skills=CRM&limit=50`, { token });
        samples.push(searchRes.sample);

        // 4. CV Upload (multipart PDF)
        const targetJobId = seeded.jobIds[(vuIdx + round) % seeded.jobIds.length];
        const pdfBytes = buildTestCvPdf({
          fullName: `LoadUser VU${vuIdx} R${round}`,
          email: `vu${vuIdx}.r${round}.${Date.now()}@staging.local`,
          phone: `987${String(vuIdx)}${String(round)}${String(Math.floor(10000 + Math.random() * 89999))}`,
          uniqueTag: `vu-${vuIdx}-r-${round}`,
        });
        const fd = new FormData();
        fd.append('files', new Blob([pdfBytes], { type: 'application/pdf' }), `cv_vu${vuIdx}_r${round}.pdf`);
        const upRes = await timedRequest('04_cv_upload', `${BASE_API}/jobs/${targetJobId}/candidates/upload`, {
          method: 'POST',
          token,
          body: fd,
        });
        samples.push(upRes.sample);

        // 5. AI Evaluation
        const targetCandId = seeded.candidateIds[(vuIdx * 3 + round + 40) % seeded.candidateIds.length];
        const evalRes = await timedRequest(
          '05_ai_evaluation',
          `${BASE_API}/candidates/${targetCandId}/jobs/${targetJobId}/evaluate`,
          {
            method: 'POST',
            token,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reevaluate: true }),
          }
        );
        samples.push(evalRes.sample);

        // 6. Job Creation (Admin/Mgr/TL run /jobs; Recruiter queries /jobs if restricted by JOBS.CREATE)
        const canCreateJob = ['ADMIN', 'MANAGER', 'TEAM_LEADER'].includes(user.role);
        if (canCreateJob) {
          const jobRes = await timedRequest('06_job_creation', `${BASE_API}/jobs`, {
            method: 'POST',
            token,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              client: seeded.clients[(vuIdx + round) % seeded.clients.length].name,
              position: `LoadTest Role VU${vuIdx} R${round}`,
              location: 'Bengaluru',
              work_mode: 'Hybrid',
              mandatorySkills: ['CRM', 'SQL'],
              preferredSkills: ['Excel'],
              openingsCount: 2,
            }),
          });
          samples.push(jobRes.sample);
        }

        // 7. Pipeline Updates (early stage NEW_CV -> AI_SCREENING -> RECRUITER_REVIEW; non-admin uses their assigned or new apps cleanly)
        const pipeAppId = seeded.applicationIds[(vuIdx * 3 + round) % 30];
        const nextSt = round % 2 === 0 ? 'AI_SCREENING' : 'RECRUITER_REVIEW';
        const pipeRes = await timedRequest(
          '07_pipeline_update',
          `${BASE_API}/pipeline/applications/${pipeAppId}/stage`,
          {
            method: 'POST',
            token,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stage: nextSt, note: `Load VU${vuIdx} round ${round}` }),
            acceptErrorStatuses: [403], // scoped recruiters only mutate their assigned apps unless authorized
          }
        );
        samples.push(pipeRes.sample);

        // 8. Candidate Submissions (Submission Details + Client Share Link)
        const subDetRes = await timedRequest(
          '08_candidate_submission',
          `${BASE_API}/candidates/submission-details`,
          {
            method: 'POST',
            token,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              candidateId: seeded.candidateIds[vuIdx * 5 + round],
              jobId: targetJobId,
              name: `Stage Candidate ${vuIdx}-${round}`,
              contactNumber: `9876500${vuIdx}${round}`,
              email: `sub.vu${vuIdx}.r${round}@staging.local`,
              currentLocation: 'Bengaluru',
            }),
          }
        );
        samples.push(subDetRes.sample);

        // 9. Report Generation
        const repRes = await timedRequest('09_report_summary', `${BASE_API}/reports/summary`, { token });
        samples.push(repRes.sample);
        if (['ADMIN', 'MANAGER'].includes(user.role)) {
          const misRes = await timedRequest('09_report_mis_export', `${BASE_API}/dashboard/mis/export?misPeriod=monthly`, { token });
          samples.push(misRes.sample);
        }
      }
    };

    await Promise.all(Array.from({ length: 10 }, (_, idx) => runVirtualUser(idx)));
    const loadWallMs = Math.round((performance.now() - loadStart) * 100) / 100;

    const telemetryRes = await fetch(`http://127.0.0.1:${BACKEND_PORT}/__staging_telemetry`);
    const telemetry: any = await telemetryRes.json();

    console.log('[5/5] Running 10-Way Concurrency & Duplicate Prevention Integrity Checks...');
    // Sign in Admin1 + Admin2 for concurrency checks
    const adm1Login = await timedRequest('auth', `${BASE_API}/auth/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: seeded.usersSpec[0].email, password: TEST_PASSWORD }),
    });
    const adm2Login = await timedRequest('auth', `${BASE_API}/auth/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: seeded.usersSpec[1].email, password: TEST_PASSWORD }),
    });
    const tok1 = adm1Login.json.token;
    const tok2 = adm2Login.json.token;

    // C1: 10 simultaneous IDENTICAL CV uploads -> must create ONLY 1 Candidate
    const dupTag = `dup-burst-${Date.now()}`;
    const dupEmail = `${dupTag}@staging.local`;
    const identicalPdf = buildTestCvPdf({
      fullName: `Identical Burst Candidate`,
      email: dupEmail,
      phone: `9899${String(Date.now()).slice(-6)}`,
      uniqueTag: dupTag,
    });
    const uploadBurstResults = await Promise.all(
      Array.from({ length: 10 }, (_, k) => {
        const fd = new FormData();
        fd.append('files', new Blob([identicalPdf], { type: 'application/pdf' }), `identical_cv.pdf`);
        return timedRequest('burst_cv_dup', `${BASE_API}/jobs/${seeded.jobIds[0]}/candidates/upload`, {
          method: 'POST',
          token: k % 2 === 0 ? tok1 : tok2,
          body: fd,
        });
      })
    );
    const matchingCandsCount = await prisma.candidate.count({
      where: { organizationId: seeded.orgId, normalizedEmail: dupEmail },
    });

    // C2: 10 simultaneous Job Creations -> must create 10 jobs with 10 unique jobCodes
    const jobBurstResults = await Promise.all(
      Array.from({ length: 10 }, (_, k) =>
        timedRequest('burst_job', `${BASE_API}/jobs`, {
          method: 'POST',
          token: k % 2 === 0 ? tok1 : tok2,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client: seeded.clients[0].name,
            position: `Concurrent Burst Job ${k + 1}`,
            location: 'Remote',
          }),
        })
      )
    );
    const createdBurstJobs = jobBurstResults.map((r) => r.json?.job).filter(Boolean);
    const uniqueBurstJobCodes = new Set(createdBurstJobs.map((j: any) => j.jobCode).filter(Boolean));

    // C3: 10 simultaneous Client Submissions for same (candidateId, jobId) -> must yield 1 Submission + 1 SubmissionDetails AuditLog
    const subCandId = seeded.candidateIds[95];
    const subJobId = seeded.jobIds[5];
    const subClientId = seeded.clients[0].id;
    const subDetBurst = await Promise.all(
      Array.from({ length: 10 }, (_, k) =>
        timedRequest('burst_sub_details', `${BASE_API}/candidates/submission-details`, {
          method: 'POST',
          token: k % 2 === 0 ? tok1 : tok2,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            candidateId: subCandId,
            jobId: subJobId,
            name: 'Concurrent Sub Cand',
            email: 'conc.sub@staging.local',
            contactNumber: '9876540000',
          }),
        })
      )
    );
    const auditDetCount = await prisma.auditLog.count({
      where: {
        targetType: 'CANDIDATE_SUBMISSION_DETAILS',
        targetId: `${subCandId}:::${subJobId}`,
      },
    });
    const clientSubBurst = await Promise.all(
      Array.from({ length: 10 }, (_, k) =>
        timedRequest('burst_client_sub', `${BASE_API}/clients/${subClientId}/submissions`, {
          method: 'POST',
          token: k % 2 === 0 ? tok1 : tok2,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            candidateId: subCandId,
            jobId: subJobId,
            recruiterNotes: `Concurrent sub ${k}`,
          }),
          acceptErrorStatuses: [409],
        })
      )
    );
    const dbSubmissionCount = await prisma.submission.count({
      where: { organizationId: seeded.orgId, candidateId: subCandId, jobId: subJobId },
    });

    // C4: Conflicting concurrent Pipeline Updates on same application using expectedStage guard
    const raceAppId = seeded.applicationIds[98];
    const initialRaceApp = await prisma.candidateApplication.findUnique({ where: { id: raceAppId } });
    const raceInitialStage = String(initialRaceApp.currentStage || initialRaceApp.stage || 'NEW_CV');
    const targetA = raceInitialStage === 'AI_SCREENING' ? 'RECRUITER_REVIEW' : 'AI_SCREENING';
    const targetB = targetA === 'AI_SCREENING' ? 'RECRUITER_REVIEW' : 'SHORTLISTED';
    const pipeRaceResults = await Promise.all([
      timedRequest('race_pipe', `${BASE_API}/pipeline/applications/${raceAppId}/stage`, {
        method: 'POST',
        token: tok1,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage: targetA, expectedStage: raceInitialStage, note: 'User 1 concurrent update' }),
        acceptErrorStatuses: [409],
      }),
      timedRequest('race_pipe', `${BASE_API}/pipeline/applications/${raceAppId}/stage`, {
        method: 'POST',
        token: tok2,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage: targetB, expectedStage: raceInitialStage, note: 'User 2 conflicting concurrent update' }),
        acceptErrorStatuses: [409],
      }),
    ]);

    // Aggregate per-activity metrics
    const byActivity: Record<string, any> = {};
    const activityNames = Array.from(new Set(samples.map((s) => s.activity)));
    for (const act of activityNames) {
      const actSamples = samples.filter((s) => s.activity === act);
      const errCount = actSamples.filter((s) => !s.ok).length;
      const uploadBytes = actSamples.reduce((a, b) => a + (b.bytes || 0), 0);
      byActivity[act] = {
        ...calcStats(actSamples.map((s) => s.ms)),
        errors: errCount,
        errorRatePct: Math.round((errCount / Math.max(1, actSamples.length)) * 10000) / 100,
        sampleErrors: actSamples.filter((s) => !s.ok).slice(0, 3).map((s) => `${s.status}: ${s.error}`),
        totalBytes: uploadBytes,
      };
    }

    const totalErrs = samples.filter((s) => !s.ok).length;
    const summaryReport = {
      phase: PHASE,
      timestamp: new Date().toISOString(),
      concurrentUsers: 10,
      wallTimeMs: loadWallMs,
      totalRequests: samples.length,
      errorCount: totalErrs,
      errorRatePct: Math.round((totalErrs / Math.max(1, samples.length)) * 10000) / 100,
      throughputRps: Math.round((samples.length / (loadWallMs / 1000)) * 100) / 100,
      overallLatency: calcStats(samples.map((s) => s.ms)),
      byActivity,
      serverTelemetry: telemetry,
      concurrencyIntegrity: {
        duplicateCvBurst: {
          requests: uploadBurstResults.length,
          http2xx: uploadBurstResults.filter((r) => r.status >= 200 && r.status < 300).length,
          candidatesInDbForEmail: matchingCandsCount,
          passed: matchingCandsCount === 1,
        },
        concurrentJobBurst: {
          requests: jobBurstResults.length,
          createdCount: createdBurstJobs.length,
          uniqueJobCodesCount: uniqueBurstJobCodes.size,
          passed: createdBurstJobs.length === 10 && uniqueBurstJobCodes.size === 10,
        },
        concurrentSubmissionDetails: {
          requests: subDetBurst.length,
          http2xx: subDetBurst.filter((r) => r.status >= 200 && r.status < 300).length,
          auditDetailRowsInDb: auditDetCount,
          passed: auditDetCount === 1,
        },
        concurrentClientSubmissions: {
          requests: clientSubBurst.length,
          httpStatuses: clientSubBurst.map((r) => r.status),
          submissionsInDbForPair: dbSubmissionCount,
          passed: dbSubmissionCount === 1,
        },
        conflictingPipelineRace: {
          statuses: pipeRaceResults.map((r) => r.status),
          hasOneWinnerAndOneConflict:
            pipeRaceResults.filter((r) => r.status === 200).length === 1 &&
            pipeRaceResults.filter((r) => r.status === 409).length === 1,
        },
      },
    };

    const outPath = path.join(resultsDir, `hireiq_10vu_${PHASE}.json`);
    fs.writeFileSync(outPath, JSON.stringify(summaryReport, null, 2));

    console.log('\n--- SUMMARY ---');
    console.log(`Requests: ${summaryReport.totalRequests} | Errors: ${summaryReport.errorCount} (${summaryReport.errorRatePct}%) | RPS: ${summaryReport.throughputRps}`);
    console.log(`Overall Latency: p50=${summaryReport.overallLatency.p50Ms}ms p95=${summaryReport.overallLatency.p95Ms}ms max=${summaryReport.overallLatency.maxMs}ms`);
    console.log(`DB Queries: total=${telemetry.database.totalQueries} p50=${telemetry.database.p50Ms}ms p95=${telemetry.database.p95Ms}ms max=${telemetry.database.maxMs}ms`);
    console.log(`Server CPU avg=${telemetry.cpu.avgSingleCorePct}% peak=${telemetry.cpu.peakIntervalPct}% | Mem peakRSS=${telemetry.memory.peakRssMb}MB peakHeap=${telemetry.memory.peakHeapUsedMb}MB | LoopLag p95=${telemetry.eventLoopLagMs.p95}ms`);
    console.log('Activities:');
    for (const [act, st] of Object.entries(byActivity)) {
      console.log(`  ${act.padEnd(26)} count=${String(st.count).padEnd(3)} p50=${String(st.p50Ms).padEnd(7)} p95=${String(st.p95Ms).padEnd(7)} max=${String(st.maxMs).padEnd(7)} err=${st.errors}`);
    }
    console.log('Top DB Operations:');
    for (const op of telemetry.database.topOperations.slice(0, 6)) {
      console.log(`  ${op.operation.padEnd(36)} count=${String(op.count).padEnd(5)} total=${op.totalMs}ms avg=${op.avgMs}ms max=${op.maxMs}ms`);
    }
    console.log('Concurrency Integrity:', JSON.stringify(summaryReport.concurrencyIntegrity));
    console.log(`Saved report to ${outPath}`);
  } finally {
    if (backendProc && !backendProc.killed) backendProc.kill('SIGTERM');
    if (mockAiProc && !mockAiProc.killed) mockAiProc.kill('SIGTERM');
    await prisma.$disconnect().catch(() => null);
    await replset.stop().catch(() => null);
  }
}

main().catch((err) => {
  console.error('LOAD_SUITE_FAILED:', err);
  process.exit(1);
});
