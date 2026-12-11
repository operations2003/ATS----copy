import dotenv from 'dotenv';
dotenv.config();

import http from 'http';
import assert from 'assert';
import app from './src/server';
import prisma from './src/config/prisma';
import { signJwtToken } from './src/utils/jwtUtils';
import { normalizeJdPipelineConfig } from './src/controllers/clientPortalController';

async function main() {
  // 1. Unit assertions on normalizeJdPipelineConfig
  const defCfg = normalizeJdPipelineConfig(undefined);
  assert.deepStrictEqual(defCfg.enabledRounds, ['Round 1', 'Round 2', 'Round 3']);
  assert.deepStrictEqual(defCfg.pipelineStages, [
    'Screened',
    'Shortlisted',
    'Round 1',
    'Round 2',
    'Round 3',
    'Selected',
    'Joined',
  ]);
  assert.strictEqual(defCfg.isCustom, false);

  const r1r3 = normalizeJdPipelineConfig({ enabledRounds: ['Round 3', 'Round 1'] });
  assert.deepStrictEqual(r1r3.enabledRounds, ['Round 1', 'Round 3']);
  assert.deepStrictEqual(r1r3.pipelineStages, [
    'Screened',
    'Shortlisted',
    'Round 1',
    'Round 3',
    'Selected',
    'Joined',
  ]);
  assert.strictEqual(r1r3.isCustom, true);

  const noRounds = normalizeJdPipelineConfig({ enabledRounds: [] });
  assert.deepStrictEqual(noRounds.enabledRounds, []);
  assert.deepStrictEqual(noRounds.pipelineStages, ['Screened', 'Shortlisted', 'Selected', 'Joined']);
  assert.strictEqual(noRounds.isCustom, true);

  // 2. End-to-end Express HTTP verification against DB
  const adminUser = await prisma.user.findFirst({
    where: { role: { in: ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN'] } },
    orderBy: { id: 'asc' },
  });
  if (!adminUser) {
    throw new Error('No admin user available in DB to sign test JWT.');
  }

  const token = signJwtToken({
    userId: adminUser.id,
    email: adminUser.email,
    role: adminUser.role,
    organizationId: adminUser.organizationId || 'org-tasknera',
    allowJdUpload: true,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;

  const testPortalId = `share-test-${Date.now()}`;
  const reqJson = async (method: string, urlPath: string, body?: any) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  try {
    // A. Create temporary client portal
    const createRes = await reqJson('POST', '/client-portals', {
      id: testPortalId,
      clientName: `__TestRoundsClient_${Date.now()}`,
      targetRole: 'QA Verification Engineer',
      token: `tok-${Date.now()}`,
    });
    assert.ok(createRes.status === 200 || createRes.status === 201, `Create portal failed: ${JSON.stringify(createRes.data)}`);

    // B. Upload JD with custom enabledRounds: ['Round 1', 'Round 3'] (Round 2 OFF)
    const addJdRes = await reqJson('POST', `/client-portals/${encodeURIComponent(testPortalId)}/jds`, {
      jd: {
        title: 'Custom Pipeline Role',
        location: 'Remote',
        workMode: 'Remote',
        salary: '12 LPA',
        description: 'End-to-end test JD description with custom pipeline rounds configuration.',
        enabledRounds: ['Round 1', 'Round 3'],
      },
    });
    assert.strictEqual(addJdRes.status, 200, `Add JD failed: ${JSON.stringify(addJdRes.data)}`);
    const savedJd = (addJdRes.data.jds || [])[0];
    assert.ok(savedJd, 'Saved JD missing from response');
    assert.deepStrictEqual(savedJd.enabledRounds, ['Round 1', 'Round 3']);
    assert.deepStrictEqual(savedJd.pipelineStages, [
      'Screened',
      'Shortlisted',
      'Round 1',
      'Round 3',
      'Selected',
      'Joined',
    ]);

    // C. Verify GET /api/client-portals returns persisted config
    const getPortalsRes = await reqJson('GET', '/client-portals');
    assert.strictEqual(getPortalsRes.status, 200);
    const fetchedPortal = (getPortalsRes.data.clientPortals || []).find((p: any) => p.id === testPortalId);
    const fetchedJd = fetchedPortal?.jds?.find((j: any) => j.id === savedJd.id);
    assert.deepStrictEqual(fetchedJd?.enabledRounds, ['Round 1', 'Round 3']);
    assert.deepStrictEqual(fetchedJd?.pipelineStages, [
      'Screened',
      'Shortlisted',
      'Round 1',
      'Round 3',
      'Selected',
      'Joined',
    ]);

    // D. Verify GET /api/jobs exposes enabledRounds & pipelineStages
    const getJobsRes = await reqJson('GET', '/jobs');
    assert.strictEqual(getJobsRes.status, 200);
    const fetchedJob = (getJobsRes.data.jobs || []).find(
      (j: any) => j.id === savedJd.jobId || j.id === savedJd.id
    );
    assert.ok(fetchedJob, 'Created job missing from GET /api/jobs');
    assert.deepStrictEqual(fetchedJob.enabledRounds, ['Round 1', 'Round 3']);

    // E. Verify PATCH /api/client-portals/:id/jds/:jdId/pipeline-stages updates rounds (e.g. Round 2 only)
    const patchRes = await reqJson(
      'PATCH',
      `/client-portals/${encodeURIComponent(testPortalId)}/jds/${encodeURIComponent(savedJd.id)}/pipeline-stages`,
      { enabledRounds: ['Round 2'] }
    );
    assert.strictEqual(patchRes.status, 200, `PATCH pipeline stages failed: ${JSON.stringify(patchRes.data)}`);
    assert.deepStrictEqual(patchRes.data.enabledRounds, ['Round 2']);
    assert.deepStrictEqual(patchRes.data.pipelineStages, [
      'Screened',
      'Shortlisted',
      'Round 2',
      'Selected',
      'Joined',
    ]);

    const getPortalsAfterPatch = await reqJson('GET', '/client-portals');
    const updatedPortal = (getPortalsAfterPatch.data.clientPortals || []).find((p: any) => p.id === testPortalId);
    const updatedJd = updatedPortal?.jds?.find((j: any) => j.id === savedJd.id);
    assert.deepStrictEqual(updatedJd?.enabledRounds, ['Round 2']);
    assert.deepStrictEqual(updatedJd?.pipelineStages, [
      'Screened',
      'Shortlisted',
      'Round 2',
      'Selected',
      'Joined',
    ]);

    console.log('VERIFICATION_PASSED: Unit + E2E HTTP custom per-JD ON/OFF rounds checks succeeded');
  } finally {
    // Cleanup temporary test client portal + cascaded job cleanly
    await reqJson('DELETE', `/client-portals/${encodeURIComponent(testPortalId)}`).catch(() => null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('VERIFICATION_FAILED:', err);
  process.exit(1);
});
