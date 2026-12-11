process.env.VERCEL = '1';

import crypto from 'crypto';
import http from 'http';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import prisma from './src/config/prisma';
import app from './src/server';
import { invalidateRolePermissionCache } from './src/services/rbacService';

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret_for_dev_only';

function makeToken(user: { id: string; email: string; role: string; organizationId: string }) {
  return jwt.sign(
    {
      userId: user.id,
      email: user.email,
      role: user.role,
      organizationId: user.organizationId,
    },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
}

function assert(cond: unknown, msg: string) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function apiReq(
  baseUrl: string,
  method: string,
  path: string,
  token: string,
  body?: unknown
): Promise<{ status: number; data: any; rawText: string }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const rawText = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = rawText;
  }
  return { status: res.status, data, rawText };
}

async function run() {
  const testOrgId = crypto.randomUUID();
  const createdIds = {
    orgId: testOrgId,
    userIds: [] as string[],
    clientIds: [] as string[],
    jobIds: [] as string[],
    candidateIds: [] as string[],
    applicationIds: [] as string[],
  };

  let server: http.Server | null = null;

  try {
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}/api`;
    console.log(`[E2E RBAC] Mounted Express test server at ${baseUrl}`);

    const pwdHash = await bcrypt.hash('TestPass123!', 6);

    await prisma.organization.create({
      data: {
        id: testOrgId,
        name: `RBAC Test Org ${testOrgId.slice(0, 6)}`,
        subscriptionPlan: 'ENTERPRISE',
        status: 'ACTIVE',
      },
    });

    const mkUser = async (
      name: string,
      role: 'ADMIN' | 'MANAGER' | 'TEAM_LEADER' | 'RECRUITER',
      team: string,
      assignedTeams: string[] = [],
      managerId?: string
    ) => {
      const id = crypto.randomUUID();
      const email = `rbac_${role.toLowerCase()}_${id.slice(0, 6)}@test-rbac.local`;
      await prisma.user.create({
        data: {
          id,
          name,
          email,
          password: pwdHash,
          role: role as any,
          team,
          assignedTeams,
          managerId: managerId || null,
          organizationId: testOrgId,
          isActive: true,
        },
      });
      createdIds.userIds.push(id);
      return { id, email, role, organizationId: testOrgId, token: makeToken({ id, email, role, organizationId: testOrgId }) };
    };

    const admin = await mkUser('Admin User', 'ADMIN', 'Executive');
    const manager = await mkUser('Manager Alpha', 'MANAGER', 'Executive', ['AlphaPod']);
    const teamLead = await mkUser('Team Lead Alpha', 'TEAM_LEADER', 'AlphaPod', [], manager.id);
    const recruiterA = await mkUser('Recruiter Alpha', 'RECRUITER', 'AlphaPod', [], manager.id);
    const recruiterB = await mkUser('Recruiter Beta', 'RECRUITER', 'BetaPod');

    // 1. Check /api/audit/my-permissions across all 4 roles
    for (const [label, u, expectedTier] of [
      ['Admin', admin, 'ADMIN'],
      ['Manager', manager, 'MANAGER'],
      ['Team Lead', teamLead, 'TEAM_LEAD'],
      ['Recruiter', recruiterA, 'RECRUITER'],
    ] as const) {
      const r = await apiReq(baseUrl, 'GET', '/audit/my-permissions', u.token);
      assert(r.status === 200 && r.data.roleTier === expectedTier, `${label} /my-permissions failed: ${r.status}`);
    }
    console.log('✓ Test 1 passed: /audit/my-permissions resolved all 4 canonical role tiers');

    // 2. Clients RBAC & Commercial masking
    const recClientCreate = await apiReq(baseUrl, 'POST', '/clients', recruiterA.token, { name: 'Blocked Client Co' });
    assert(recClientCreate.status === 403, `Recruiter create client should be 403, got ${recClientCreate.status}`);

    const admClientCreate = await apiReq(baseUrl, 'POST', '/clients', admin.token, {
      name: 'Acme Commercial Client',
      paymentTerms: 'Net 45 VIP',
      commercialTerms: '12% annual CTC fee',
      gstNumber: '27AAACR5055K1Z7',
    });
    assert(admClientCreate.status === 201 && admClientCreate.data.client?.id, `Admin create client failed: ${admClientCreate.rawText}`);
    const clientId = admClientCreate.data.client.id;
    createdIds.clientIds.push(clientId);

    const recClientView = await apiReq(baseUrl, 'GET', `/clients/${clientId}`, recruiterA.token);
    assert(recClientView.status === 200, `Recruiter view client failed: ${recClientView.status}`);
    assert(
      recClientView.data.overview?.paymentTerms === 'Restricted (RBAC)' &&
        recClientView.data.overview?.commercialTerms === 'Restricted (RBAC)',
      `Recruiter should see commercial terms masked: ${JSON.stringify(recClientView.data.overview)}`
    );

    const mgrClientView = await apiReq(baseUrl, 'GET', `/clients/${clientId}`, manager.token);
    assert(
      mgrClientView.status === 200 && mgrClientView.data.overview?.paymentTerms === 'Net 45 VIP',
      'Manager should see unmasked commercial terms'
    );
    console.log('✓ Test 2 passed: Client create/commercial masking RBAC enforced');

    // 3. Jobs RBAC & Team/Recruiter Isolation
    const recJobCreate = await apiReq(baseUrl, 'POST', '/jobs', recruiterA.token, {
      client: 'Acme Commercial Client',
      position: 'Unauthorized Job',
      jd_text: 'Sample JD',
    });
    assert(recJobCreate.status === 403, `Recruiter create job should be 403, got ${recJobCreate.status}`);

    const jobAlphaId = crypto.randomUUID();
    const jobBetaId = crypto.randomUUID();
    await prisma.job.create({
      data: {
        id: jobAlphaId,
        jobCode: 'JOB-ALPHA-1',
        clientId,
        client: 'Acme Commercial Client',
        position: 'Alpha Cloud Engineer',
        organizationId: testOrgId,
        created_by: teamLead.id,
        ownerId: recruiterA.id,
        status: 'active',
        recruiters: {
          create: [{ organizationId: testOrgId, userId: recruiterA.id, assignmentRole: 'RECRUITER', isActive: true }],
        },
      },
    });
    await prisma.job.create({
      data: {
        id: jobBetaId,
        jobCode: 'JOB-BETA-1',
        clientId,
        client: 'Acme Commercial Client',
        position: 'Beta Security Analyst',
        organizationId: testOrgId,
        created_by: recruiterB.id,
        ownerId: recruiterB.id,
        status: 'active',
        recruiters: {
          create: [{ organizationId: testOrgId, userId: recruiterB.id, assignmentRole: 'RECRUITER', isActive: true }],
        },
      },
    });
    createdIds.jobIds.push(jobAlphaId, jobBetaId);

    const recJobs = await apiReq(baseUrl, 'GET', '/jobs', recruiterA.token);
    const recJobIds = (recJobs.data?.jobs || []).map((j: any) => j.id);
    assert(
      recJobIds.includes(jobAlphaId) && !recJobIds.includes(jobBetaId),
      `Recruiter A job scope mismatch (alpha=${jobAlphaId}, beta=${jobBetaId}, rec=${recruiterA.id}): ${JSON.stringify(
        (recJobs.data?.jobs || []).map((j: any) => ({
          id: j.id,
          pos: j.position,
          source: j.source,
          org: j.organizationId,
          created_by: j.created_by,
          ownerId: j.ownerId,
        }))
      )}`
    );

    const mgrJobs = await apiReq(baseUrl, 'GET', '/jobs', manager.token);
    const mgrJobIds = (mgrJobs.data?.jobs || []).map((j: any) => j.id);
    assert(mgrJobIds.includes(jobAlphaId) && !mgrJobIds.includes(jobBetaId), `Manager AlphaPod scope mismatch: ${mgrJobIds}`);

    const admJobs = await apiReq(baseUrl, 'GET', '/jobs', admin.token);
    const admJobIds = (admJobs.data?.jobs || []).map((j: any) => j.id);
    assert(admJobIds.includes(jobAlphaId) && admJobIds.includes(jobBetaId), `Admin should see all org jobs: ${admJobIds}`);
    console.log('✓ Test 3 passed: Jobs RBAC & team/recruiter isolation enforced');

    // 4. Candidates Creation, Scope, Sensitive PII Masking & Export RBAC
    const candAlphaRes = await apiReq(baseUrl, 'POST', '/candidates', recruiterA.token, {
      name: 'Rahul Alpha',
      email: 'rahul.alpha@example.com',
      phone: '9876543210',
      currentCtc: '18 LPA',
      expectedCtc: '24 LPA',
      location: 'Bengaluru',
      skills: ['TypeScript', 'Node.js'],
      jobId: jobAlphaId,
    });
    assert(candAlphaRes.status === 201 && candAlphaRes.data.candidate?.id, `Recruiter A create candidate failed: ${candAlphaRes.rawText}`);
    const candAlphaId = candAlphaRes.data.candidate.id;
    createdIds.candidateIds.push(candAlphaId);

    const candBetaRes = await apiReq(baseUrl, 'POST', '/candidates', recruiterB.token, {
      name: 'Priya Beta',
      email: 'priya.beta@example.com',
      phone: '9123456789',
      currentCtc: '20 LPA',
      expectedCtc: '28 LPA',
      jobId: jobBetaId,
    });
    assert(candBetaRes.status === 201 && candBetaRes.data.candidate?.id, `Recruiter B create candidate failed: ${candBetaRes.rawText}`);
    const candBetaId = candBetaRes.data.candidate.id;
    createdIds.candidateIds.push(candBetaId);

    const recList = await apiReq(baseUrl, 'GET', '/candidates', recruiterA.token);
    const recCandList = recList.data?.candidates || [];
    const recCandAlpha = recCandList.find((c: any) => c.id === candAlphaId);
    assert(Boolean(recCandAlpha), 'Recruiter A must see Candidate Alpha');
    assert(!recCandList.some((c: any) => c.id === candBetaId), 'Recruiter A must NOT see Candidate Beta');
    assert(
      recCandAlpha.sensitiveDataMasked === true &&
        recCandAlpha.email !== 'rahul.alpha@example.com' &&
        recCandAlpha.phone !== '9876543210' &&
        recCandAlpha.currentCtc === 'Restricted (RBAC)',
      `Recruiter A must receive masked PII/CTC, got: ${JSON.stringify(recCandAlpha)}`
    );

    const recCandBetaDirect = await apiReq(baseUrl, 'GET', `/candidates/${candBetaId}/profile`, recruiterA.token);
    assert(recCandBetaDirect.status === 403, `Recruiter A direct access to Beta candidate should be 403, got ${recCandBetaDirect.status}`);

    const tlProfileAlpha = await apiReq(baseUrl, 'GET', `/candidates/${candAlphaId}/profile`, teamLead.token);
    assert(
      tlProfileAlpha.status === 200 &&
        tlProfileAlpha.data.candidate?.email === 'rahul.alpha@example.com' &&
        tlProfileAlpha.data.candidate?.currentCtc === '18 LPA',
      `Team Lead should see unmasked PII for AlphaPod candidate: ${JSON.stringify(tlProfileAlpha.data.candidate)}`
    );

    const recExport = await apiReq(baseUrl, 'GET', '/candidates/export', recruiterA.token);
    assert(recExport.status === 403, `Recruiter CSV export should be 403, got ${recExport.status}`);
    const tlExport = await apiReq(baseUrl, 'GET', '/candidates/export', teamLead.token);
    assert(tlExport.status === 200 && tlExport.rawText.includes('Rahul Alpha'), 'Team Lead CSV export should succeed');
    console.log('✓ Test 4 passed: Candidate scope, sensitive PII masking & export RBAC enforced');

    // 5. Pipeline Stage Approvals & Bulk RBAC
    const appAlpha = await prisma.candidateApplication.findFirst({
      where: { candidate_id: candAlphaId, job_id: jobAlphaId },
    });
    assert(Boolean(appAlpha?.id), 'Application Alpha must exist');
    const appAlphaId = appAlpha!.id;
    createdIds.applicationIds.push(appAlphaId);

    const recEarlyStage = await apiReq(baseUrl, 'POST', `/pipeline/applications/${appAlphaId}/stage`, recruiterA.token, {
      targetStage: 'RECRUITER_REVIEW',
      note: 'Reviewed resume by recruiter',
    });
    assert(recEarlyStage.status === 200, `Recruiter early stage move failed: ${recEarlyStage.rawText}`);

    const recShortlistAttempt = await apiReq(baseUrl, 'POST', `/pipeline/applications/${appAlphaId}/stage`, recruiterA.token, {
      targetStage: 'SHORTLISTED',
    });
    assert(
      recShortlistAttempt.status === 403 && recShortlistAttempt.data?.code === 'STAGE_APPROVAL_REQUIRED',
      `Recruiter shortlist attempt should be 403 STAGE_APPROVAL_REQUIRED, got ${recShortlistAttempt.status}: ${recShortlistAttempt.rawText}`
    );

    const recBulkAttempt = await apiReq(baseUrl, 'POST', '/pipeline/bulk-stage', recruiterA.token, {
      applicationIds: [appAlphaId],
      targetStage: 'RECRUITER_REVIEW',
    });
    assert(recBulkAttempt.status === 403, `Recruiter bulk stage action should be 403, got ${recBulkAttempt.status}`);

    const tlShortlist = await apiReq(baseUrl, 'POST', `/pipeline/applications/${appAlphaId}/stage`, teamLead.token, {
      targetStage: 'SHORTLISTED',
      note: 'TL approved shortlist',
    });
    assert(tlShortlist.status === 200, `Team Lead shortlist failed: ${tlShortlist.rawText}`);

    const tlSelectAttempt = await apiReq(baseUrl, 'POST', `/pipeline/applications/${appAlphaId}/stage`, teamLead.token, {
      targetStage: 'SELECTED',
    });
    assert(
      tlSelectAttempt.status === 403 && tlSelectAttempt.data?.code === 'STAGE_APPROVAL_REQUIRED',
      `Team Lead final stage SELECTED should be 403 STAGE_APPROVAL_REQUIRED, got ${tlSelectAttempt.status}`
    );

    const mgrSelect = await apiReq(baseUrl, 'POST', `/pipeline/applications/${appAlphaId}/stage`, manager.token, {
      targetStage: 'SELECTED',
      note: 'Manager finalized selection',
    });
    assert(mgrSelect.status === 200, `Manager final stage SELECTED failed: ${mgrSelect.rawText}`);
    console.log('✓ Test 5 passed: Stage transition approval gates & bulk action RBAC enforced across all 4 roles');

    // 6. Offers & MIS Export RBAC
    const recOffer = await apiReq(baseUrl, 'POST', '/offers', recruiterA.token, {
      applicationId: appAlphaId,
      offeredCtc: '23 LPA',
      offerStatus: 'EXTENDED',
    });
    assert(recOffer.status === 403, `Recruiter offer creation should be 403, got ${recOffer.status}`);

    const mgrOffer = await apiReq(baseUrl, 'POST', '/offers', manager.token, {
      applicationId: appAlphaId,
      offeredCtc: '23 LPA',
      offerStatus: 'EXTENDED',
    });
    assert(mgrOffer.status === 200 || mgrOffer.status === 201, `Manager offer create failed: ${mgrOffer.rawText}`);

    const recMis = await apiReq(baseUrl, 'GET', '/reports/mis/export?period=daily', recruiterA.token);
    assert(recMis.status === 403, `Recruiter MIS export should be 403, got ${recMis.status}`);
    const mgrMis = await apiReq(baseUrl, 'GET', '/reports/mis/export?period=daily', manager.token);
    assert(mgrMis.status === 200, `Manager MIS export failed: ${mgrMis.status}`);
    console.log('✓ Test 6 passed: Offers & MIS Export RBAC verified');

    // 7. Audit Logs (userId, action, recordAffected, previousValue, newValue, timestamp)
    const recAudit = await apiReq(baseUrl, 'GET', '/audit/logs', recruiterA.token);
    assert(recAudit.status === 403, `Recruiter audit log view should be 403, got ${recAudit.status}`);

    const admAudit = await apiReq(baseUrl, 'GET', '/audit/logs?limit=50', admin.token);
    assert(admAudit.status === 200 && Array.isArray(admAudit.data.logs), `Admin audit logs fetch failed: ${admAudit.rawText}`);
    const stageAudit = admAudit.data.logs.find(
      (l: any) => l.action === 'PIPELINE_STAGE_CHANGE' && l.targetId === appAlphaId && l.previousValue?.currentStage === 'SHORTLISTED'
    );
    assert(
      Boolean(stageAudit && stageAudit.userId === manager.id && stageAudit.newValue?.currentStage === 'SELECTED' && stageAudit.timestamp),
      `Audit log must record userId, action, recordAffected, previousValue, newValue & timestamp. Logs: ${JSON.stringify(admAudit.data.logs.slice(0, 5))}`
    );
    console.log('✓ Test 7 passed: Audit logs capture userId, action, recordAffected, previousValue, newValue & timestamp');

    // 8. Soft Deletion & Admin Restore Recovery
    const recDel = await apiReq(baseUrl, 'DELETE', `/candidates/${candAlphaId}`, recruiterA.token);
    assert(recDel.status === 403, `Recruiter delete candidate should be 403, got ${recDel.status}`);

    const admDel = await apiReq(baseUrl, 'DELETE', `/candidates/${candAlphaId}`, admin.token);
    assert(admDel.status === 200 && admDel.data.softDeleted === true, `Admin soft delete candidate failed: ${admDel.rawText}`);

    const afterDelProfile = await apiReq(baseUrl, 'GET', `/candidates/${candAlphaId}/profile`, admin.token);
    assert(afterDelProfile.status === 404, `Soft-deleted candidate should return 404 on active profile, got ${afterDelProfile.status}`);

    const deletedBin = await apiReq(baseUrl, 'GET', '/audit/deleted', admin.token);
    assert(
      deletedBin.status === 200 && (deletedBin.data.records || []).some((r: any) => r.id === candAlphaId && r.entityType === 'Candidate'),
      `Soft-deleted candidate must appear in Admin recovery bin: ${deletedBin.rawText}`
    );

    const restoreRes = await apiReq(baseUrl, 'POST', '/audit/restore', admin.token, {
      entityType: 'Candidate',
      id: candAlphaId,
    });
    assert(restoreRes.status === 200 && restoreRes.data.success === true, `Admin restore candidate failed: ${restoreRes.rawText}`);

    const afterRestoreProfile = await apiReq(baseUrl, 'GET', `/candidates/${candAlphaId}/profile`, admin.token);
    assert(afterRestoreProfile.status === 200, `Restored candidate should be active again, got ${afterRestoreProfile.status}`);
    console.log('✓ Test 8 passed: Soft deletion hides active records & Admin restore recovers cleanly with audit log');

    // 9. Admin Dynamic Role Policy Editing
    invalidateRolePermissionCache(testOrgId);
    const recRoleEdit = await apiReq(baseUrl, 'PUT', '/audit/roles/TEAM_LEAD', recruiterA.token, {
      permissions: ['CANDIDATES.READ'],
    });
    assert(recRoleEdit.status === 403, `Recruiter role edit should be 403, got ${recRoleEdit.status}`);

    const admRoleEdit = await apiReq(baseUrl, 'PUT', '/audit/roles/TEAM_LEAD', admin.token, {
      permissions: ['CANDIDATES.READ', 'CANDIDATES.EXPORT', 'JOBS.READ', 'AUDIT.VIEW'],
    });
    assert(admRoleEdit.status === 200 && admRoleEdit.data.success, `Admin role edit failed: ${admRoleEdit.rawText}`);
    console.log('✓ Test 9 passed: Dynamic RBAC role policy management verified');

    console.log('\nALL 9/9 RBAC & AUDIT E2E SCENARIOS PASSED SUCCESSFULLY!');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    // Clean up test organization & all scoped test records safely
    await prisma.activityLog.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.auditLog.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.roleDefinition.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.task.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.offerPlacement.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.applicationEvent.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.candidateApplication.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.candidateSkill.deleteMany({ where: { candidate_id: { in: createdIds.candidateIds } } }).catch(() => null);
    await prisma.candidate.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.jobRecruiter.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.job.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.client.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.user.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
    await prisma.organization.deleteMany({ where: { id: testOrgId } }).catch(() => null);
    await prisma.$disconnect();
  }
}

run().catch((err) => {
  console.error('[E2E RBAC FAILED]:', err);
  process.exit(1);
});
