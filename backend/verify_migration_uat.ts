import http from 'http';
import crypto from 'crypto';
import express from 'express';
import * as XLSX from 'xlsx';
import 'dotenv/config';
import prisma from './src/config/prisma';
import migrationRoutes from './src/routes/migrationRoutes';
import { ACTIVE_RECORD_FILTER } from './src/services/rbacService';
import { signJwtToken } from './src/utils/jwtUtils';

async function main() {
  const runId = Date.now();
  const baseOrg = 'org-tasknera';

  // Ensure an active Admin identity exists for JWT auth middleware
  let adminUser = await prisma.user.findFirst({
    where: { organizationId: baseOrg, isActive: true, role: { in: ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN'] as any } },
    select: { id: true, email: true, role: true, organizationId: true, name: true },
  });
  let createdTempAdmin = false;
  if (!adminUser) {
    const uid = crypto.randomUUID();
    await prisma.user.create({
      data: {
        id: uid,
        email: `mig.admin.${runId}@tasknera.local`,
        name: 'Migration Verification Admin',
        password: 'hashed-temp-password',
        role: 'ADMIN' as any,
        organizationId: baseOrg,
        isActive: true,
      },
    });
    createdTempAdmin = true;
    adminUser = {
      id: uid,
      email: `mig.admin.${runId}@tasknera.local`,
      role: 'ADMIN' as any,
      organizationId: baseOrg,
      name: 'Migration Verification Admin',
    };
  }

  const token = signJwtToken({
    userId: adminUser.id,
    email: adminUser.email,
    role: adminUser.role,
    organizationId: baseOrg,
  });

  // Record production baseline before migration
  const baselineProd = {
    candidates: await prisma.candidate.count({ where: { organizationId: baseOrg, AND: [ACTIVE_RECORD_FILTER] } }),
    jobs: await prisma.job.count({ where: { organizationId: baseOrg, AND: [ACTIVE_RECORD_FILTER] } }),
    apps: await prisma.candidateApplication.count({ where: { organizationId: baseOrg, AND: [ACTIVE_RECORD_FILTER] } }),
  };

  const app = express();
  app.use(express.json());
  app.use('/api/migration', migrationRoutes);

  const server = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api/migration`;
  const authHeaders = { Authorization: `Bearer ${token}` };

  let batchId = '';
  let testOrgId = '';

  try {
    // 1. Download real .xlsx template
    const tplRes = await fetch(`${baseUrl}/template?format=xlsx`, { headers: authHeaders });
    if (tplRes.status !== 200) throw new Error(`Template download failed: ${tplRes.status}`);
    const tplBuf = Buffer.from(await tplRes.arrayBuffer());
    const parsedTpl = XLSX.read(tplBuf, { type: 'buffer' });
    if (parsedTpl.SheetNames.length === 0) throw new Error('Template XLSX had no sheets');

    // 2. Build messy Google Sheets XLSX payload
    const headers = [
      'Candidate Name',
      'Email',
      'Phone',
      'Location',
      'Experience',
      'Skills',
      'Current CTC',
      'Expected CTC',
      'Notice Period',
      'Source',
      'Job Code',
      'Client Name',
      'Job Title',
      'Stage',
      'Offered CTC',
    ];
    const rows = [
      [
        'Aarav MigOne',
        `AARAV.MIG.${runId}@Example.COM`,
        '+91 98765-43210',
        'Bengaluru',
        '5',
        'Java, Spring Boot, SQL',
        '14 LPA',
        '18 LPA',
        '30 Days',
        'Google Sheets Tracker',
        `JOB-MIG-${runId}-1`,
        'Apex Client',
        'Java Backend Lead',
        'Submitted to Client',
        '',
      ],
      [
        'Neha MigTwo',
        `neha.mig.${runId}@example.com`,
        '98111-22334',
        'Pune',
        '4',
        'React, TypeScript, Next.js',
        '11 LPA',
        '15 LPA',
        '15 Days',
        'Naukri',
        `JOB-MIG-${runId}-2`,
        'Apex Client',
        'Frontend Architect',
        'Joined',
        '15 LPA',
      ],
      // Row 3: Intra-sheet duplicate of Row 1 applying to Job 2 (different job)
      [
        'Aarav MigOne (2nd App)',
        `aarav.mig.${runId}@example.com`,
        '9876543210',
        'Bengaluru',
        '5',
        'Java, Microservices',
        '14 LPA',
        '19 LPA',
        '30 Days',
        'Google Sheets Tracker',
        `JOB-MIG-${runId}-2`,
        'Apex Client',
        'Frontend Architect',
        'Shortlisted',
        '',
      ],
      // Row 4: Intra-sheet duplicate with no unique value -> SKIP
      [
        'Aarav MigOne Duplicate Skip',
        `aarav.mig.${runId}@example.com`,
        '9876543210',
        'Bengaluru',
        '5',
        'Java',
        '14 LPA',
        '18 LPA',
        '30 Days',
        'Google Sheets Tracker',
        `JOB-MIG-${runId}-1`,
        'Apex Client',
        'Java Backend Lead',
        'New CV',
        '',
      ],
      // Row 5: Invalid row (missing name + invalid email) -> ERROR
      [
        '',
        'not-an-email',
        '123',
        'Delhi',
        '2',
        'Python',
        '',
        '',
        '',
        'Sheet',
        `JOB-MIG-${runId}-1`,
        'Apex Client',
        'Java Backend Lead',
        'New CV',
        '',
      ],
    ];

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    XLSX.utils.book_append_sheet(wb, ws, 'MasterTracker');
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const fd = new FormData();
    fd.append(
      'file',
      new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `sheets_export_${runId}.xlsx`
    );
    fd.append('environmentMode', 'PARALLEL_TEST');
    fd.append('sourceName', `Verification Tracker ${runId}`);

    const upRes = await fetch(`${baseUrl}/upload`, {
      method: 'POST',
      headers: authHeaders,
      body: fd,
    });
    const upJson: any = await upRes.json();
    if (!upRes.ok) throw new Error(`Upload failed: ${JSON.stringify(upJson)}`);
    batchId = upJson.batch.id;
    if (!upJson.batch.parallelSheetsActive) throw new Error('parallelSheetsActive should start true');
    if (upJson.batch.sourceRowCount !== 5) throw new Error(`Expected 5 rows, got ${upJson.batch.sourceRowCount}`);

    // 3. Preview
    const prevRes = await fetch(`${baseUrl}/${batchId}/preview`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ columnMapping: upJson.batch.columnMapping }),
    });
    const prevJson: any = await prevRes.json();
    if (!prevRes.ok || !Array.isArray(prevJson.previewRows) || prevJson.previewRows.length !== 5) {
      throw new Error(`Preview failed: ${JSON.stringify(prevJson)}`);
    }

    // 4. Validate with createMissingJobs=true
    const valRes = await fetch(`${baseUrl}/${batchId}/validate`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ columnMapping: upJson.batch.columnMapping, createMissingJobs: true }),
    });
    const valJson: any = await valRes.json();
    if (!valRes.ok) throw new Error(`Validate failed: ${JSON.stringify(valJson)}`);
    const vr = valJson.batch.validationReport;
    if (vr.validCount !== 2 || vr.duplicateCount !== 2 || vr.errorCount !== 1) {
      throw new Error(`Unexpected validation breakdown: ${JSON.stringify({ valid: vr.validCount, dup: vr.duplicateCount, err: vr.errorCount })}`);
    }

    // 5. Save duplicate resolutions (Row 3 -> CREATE_APPLICATION_ONLY, Row 4 -> SKIP)
    const resRes = await fetch(`${baseUrl}/${batchId}/resolve-duplicates`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolutions: {
          '3': 'CREATE_APPLICATION_ONLY',
          '4': 'SKIP',
        },
      }),
    });
    if (!resRes.ok) throw new Error(`Resolve duplicates failed: ${await resRes.text()}`);

    // 6. Import into isolated test workspace
    const impRes = await fetch(`${baseUrl}/${batchId}/import`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ createMissingJobs: true }),
    });
    const impJson: any = await impRes.json();
    if (!impRes.ok) throw new Error(`Import failed: ${JSON.stringify(impJson)}`);
    const imp = impJson.batch.importSummary;
    testOrgId = imp.targetOrganizationId;
    if (testOrgId === baseOrg) throw new Error('Expected PARALLEL_TEST to isolate into separate test org');
    if (
      imp.candidatesCreated !== 2 ||
      imp.existingCandidatesMergedOrLinked !== 1 ||
      imp.duplicatesSkipped !== 1 ||
      imp.errorRowsSkipped !== 1
    ) {
      throw new Error(`Unexpected importSummary counts: ${JSON.stringify(imp)}`);
    }

    // 7. Reconcile (must pass with discrepancy = 0)
    const recRes = await fetch(`${baseUrl}/${batchId}/reconcile`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const recJson: any = await recRes.json();
    if (!recRes.ok) throw new Error(`Reconcile failed: ${JSON.stringify(recJson)}`);
    const rec = recJson.batch.reconciliationReport;
    if (!rec.passed || rec.discrepancy !== 0) {
      throw new Error(`Reconciliation did not pass cleanly: ${JSON.stringify(rec)}`);
    }

    // 8. Export CSV report & JSON Backup
    const csvRes = await fetch(`${baseUrl}/${batchId}/report/export`, { headers: authHeaders });
    const csvText = await csvRes.text();
    if (csvRes.status !== 200 || !csvText.includes('RowNumber,Name,NormalizedEmail')) {
      throw new Error(`CSV export failed: status=${csvRes.status}`);
    }
    const bakRes = await fetch(`${baseUrl}/${batchId}/backup`, { headers: authHeaders });
    const bakJson: any = await bakRes.json();
    if (bakRes.status !== 200 || !bakJson.reconciliationReport || !Array.isArray(bakJson.rawRows)) {
      throw new Error(`Backup export failed: status=${bakRes.status}`);
    }

    // 9. Execute complete 13-point UAT suite
    const uatRes = await fetch(`${baseUrl}/${batchId}/run-uat`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const uatJson: any = await uatRes.json();
    if (!uatRes.ok) throw new Error(`UAT HTTP failed: ${JSON.stringify(uatJson)}`);
    const uat = uatJson.batch.uatResults;
    console.log(`UAT_RESULT: ${uat.passedCount}/${uat.totalChecks} (${uat.overallStatus})`);
    for (const c of uat.checks) {
      console.log(`  [${c.status}] #${c.id} ${c.name}: ${c.detail}`);
    }
    if (uat.overallStatus !== 'PASSED' || uat.passedCount !== 13) {
      throw new Error(`UAT had failures: ${JSON.stringify(uat.checks.filter((x: any) => x.status !== 'PASSED'))}`);
    }

    // 10. Test Rollback of test-imported records
    const rbRes = await fetch(`${baseUrl}/${batchId}/rollback`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const rbJson: any = await rbRes.json();
    if (!rbRes.ok || rbJson.batch.status !== 'ROLLED_BACK') {
      throw new Error(`Rollback failed: ${JSON.stringify(rbJson)}`);
    }

    // 11. Confirm Production org was 100% untouched
    const afterProd = {
      candidates: await prisma.candidate.count({ where: { organizationId: baseOrg, AND: [ACTIVE_RECORD_FILTER] } }),
      jobs: await prisma.job.count({ where: { organizationId: baseOrg, AND: [ACTIVE_RECORD_FILTER] } }),
      apps: await prisma.candidateApplication.count({ where: { organizationId: baseOrg, AND: [ACTIVE_RECORD_FILTER] } }),
    };
    if (
      afterProd.candidates !== baselineProd.candidates ||
      afterProd.jobs !== baselineProd.jobs ||
      afterProd.apps !== baselineProd.apps
    ) {
      throw new Error(`Production counts changed! before=${JSON.stringify(baselineProd)} after=${JSON.stringify(afterProd)}`);
    }

    console.log('VERIFICATION_PASSED_ALL_CHECKS');
  } finally {
    server.close();
    // Clean up only synthetic test artifacts created by this verification script
    if (batchId) {
      await prisma.migrationBatch.delete({ where: { id: batchId } }).catch(() => null);
      await prisma.activityLog.deleteMany({ where: { entityId: batchId } }).catch(() => null);
    }
    if (testOrgId && testOrgId.startsWith('test-mig-')) {
      await prisma.offerPlacement.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
      await prisma.applicationEvent.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
      await prisma.candidateApplication.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
      await prisma.candidate.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
      await prisma.job.deleteMany({ where: { organizationId: testOrgId } }).catch(() => null);
      await prisma.organization.delete({ where: { id: testOrgId } }).catch(() => null);
    }
    if (createdTempAdmin && adminUser) {
      await prisma.user.delete({ where: { id: adminUser.id } }).catch(() => null);
    }
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('VERIFICATION_FAILED:', err);
  process.exit(1);
});
