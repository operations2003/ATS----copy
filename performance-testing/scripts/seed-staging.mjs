import fs from 'fs';
import path from 'path';

import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const backendNodeModules = path.resolve(__dirname, '../../backend/node_modules');
const { PrismaClient } = require(path.join(backendNodeModules, '@prisma/client'));
const bcrypt = require(path.join(backendNodeModules, 'bcryptjs'));

const dbUrl = process.env.DATABASE_URL || '';

// Hard safety guard: never seed against production DB
if (
  !dbUrl ||
  (dbUrl.includes('mongodb.net') && !dbUrl.includes('staging') && !dbUrl.includes('loadtest'))
) {
  console.error(
    'ABORTED: Refusing to seed non-staging DATABASE_URL. Must target localhost/127.0.0.1 or a staging/loadtest DB.'
  );
  process.exit(1);
}

const prisma = new PrismaClient();
const TEST_PASSWORD = process.env.K6_TEST_PASSWORD || 'LoadTest!Stage2026';

const ORG_A_ID = 'org-loadtest-a';
const ORG_B_ID = 'org-loadtest-b';

async function main() {
  const passwordHash = await bcrypt.hash(TEST_PASSWORD, 10);

  // Clear prior staging test records cleanly
  await prisma.auditLog.deleteMany({});
  await prisma.candidateHiringActivity.deleteMany({});
  await prisma.clientCandidateShareItem.deleteMany({});
  await prisma.clientCandidateShare.deleteMany({});
  await prisma.bulkCvItem.deleteMany({});
  await prisma.bulkUploadBatch.deleteMany({});
  await prisma.evaluation.deleteMany({});
  await prisma.candidateApplication.deleteMany({});
  await prisma.candidateSkill.deleteMany({});
  await prisma.candidateExperience.deleteMany({});
  await prisma.candidateEducation.deleteMany({});
  await prisma.candidate.deleteMany({});
  await prisma.requirement.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.user.deleteMany({});
  await prisma.organization.deleteMany({});

  await prisma.organization.createMany({
    data: [
      {
        id: ORG_A_ID,
        name: 'TaskNera LoadTest Org A',
        companyEmail: 'admin.loadtest@staging.local',
        status: 'ACTIVE',
        subscriptionPlan: 'ENTERPRISE',
        maxUsers: 100,
        maxRecruiters: 100,
        maxActiveJobs: 200,
        maxResumesPerMonth: 50000,
        allowJdUpload: true,
      },
      {
        id: ORG_B_ID,
        name: 'TaskNera Isolated Org B',
        companyEmail: 'admin.orgb@staging.local',
        status: 'ACTIVE',
        subscriptionPlan: 'ENTERPRISE',
        maxUsers: 50,
        maxRecruiters: 50,
        maxActiveJobs: 100,
        maxResumesPerMonth: 25000,
        allowJdUpload: true,
      },
    ],
  });

  const adminA = await prisma.user.create({
    data: {
      email: 'admin.loadtest@staging.local',
      password: passwordHash,
      name: 'Staging Admin A',
      role: 'ADMIN',
      organizationId: ORG_A_ID,
      allowJdUpload: true,
      isActive: true,
    },
  });

  const recruitersA = [];
  for (let i = 1; i <= 30; i++) {
    const num = String(i).padStart(2, '0');
    const u = await prisma.user.create({
      data: {
        email: `recruiter${num}@staging.local`,
        password: passwordHash,
        name: `Staging Recruiter ${num}`,
        role: 'MEMBER',
        team: i <= 15 ? 'Alpha Team' : 'Beta Team',
        organizationId: ORG_A_ID,
        allowJdUpload: true,
        isActive: true,
      },
    });
    recruitersA.push({ id: u.id, email: u.email, role: u.role });
  }

  const orgBUser = await prisma.user.create({
    data: {
      email: 'otherorg01@staging.local',
      password: passwordHash,
      name: 'Org B Recruiter',
      role: 'ADMIN',
      organizationId: ORG_B_ID,
      allowJdUpload: true,
      isActive: true,
    },
  });

  const jobTitlesA = [
    'Senior Customer Support Executive',
    'Enterprise Technical Support Engineer',
    'SaaS Product Specialist',
    'Inside Sales Representative',
    'Operations Quality Analyst',
  ];

  const jobsA = [];
  for (let i = 0; i < jobTitlesA.length; i++) {
    const job = await prisma.job.create({
      data: {
        client: 'Acme Staging Corp',
        position: jobTitlesA[i],
        location: 'Bengaluru / Remote',
        work_mode: 'Hybrid',
        salary: '6-10 LPA',
        status: 'active',
        jd_text: `${jobTitlesA[i]} responsible for customer support, CRM ticketing, SLA compliance, communication, SQL troubleshooting, and escalation management with 2+ years experience.`,
        original_jd: `${jobTitlesA[i]} full job description for staging performance benchmark.`,
        normalized_jd: {
          title: jobTitlesA[i],
          skills: ['Customer Support', 'CRM', 'Communication', 'SQL', 'Excel'],
          minExperience: 2,
        },
        ai_processing_status: 'COMPLETED',
        created_by: adminA.id,
        organizationId: ORG_A_ID,
      },
    });

    await prisma.requirement.createMany({
      data: [
        {
          job_id: job.id,
          requirement: '2+ years customer support or voice process experience',
          category: 'experience',
          weight: 1.5,
          is_mandatory: true,
          recruiter_confirmed: true,
        },
        {
          job_id: job.id,
          requirement: 'Strong English communication and escalation handling',
          category: 'communication',
          weight: 1.2,
          is_mandatory: true,
          recruiter_confirmed: true,
        },
        {
          job_id: job.id,
          requirement: 'CRM, SQL, and Excel troubleshooting skills',
          category: 'skills',
          weight: 1.0,
          is_mandatory: false,
          recruiter_confirmed: true,
        },
      ],
    });
    jobsA.push({ id: job.id, position: job.position });
  }

  const jobB = await prisma.job.create({
    data: {
      client: 'Secret Tenant B',
      position: 'Confidential Org B Role',
      status: 'active',
      jd_text: 'Confidential job belonging strictly to Org B',
      created_by: orgBUser.id,
      organizationId: ORG_B_ID,
    },
  });

  const candidateIdsA = [];
  for (let i = 1; i <= 80; i++) {
    const owner = recruitersA[(i - 1) % recruitersA.length];
    const targetJob = jobsA[(i - 1) % jobsA.length];
    const score = 55 + (i % 40);
    const cand = await prisma.candidate.create({
      data: {
        job_id: targetJob.id,
        organizationId: ORG_A_ID,
        name: `Seeded Candidate ${String(i).padStart(3, '0')}`,
        email: `seeded.cand.${i}@staging.local`,
        phone: `+91 97000${String(10000 + i).slice(-5)}`,
        location: i % 2 === 0 ? 'Bengaluru' : 'Noida',
        total_experience: `${2 + (i % 6)} Years`,
        current_title: 'Customer Support Specialist',
        current_company: 'CloudServe India',
        summary: 'Experienced customer support executive handling CRM workflows, SLAs, and escalations.',
        resume_file_url: `seeded_cand_${i}.pdf`,
        raw_text: `Seeded Candidate ${i}\nEmail: seeded.cand.${i}@staging.local\nSkills: Customer Support, CRM, Voice Process, Communication, SQL, Excel\nExperience: ${2 + (i % 6)} Years`,
        file_hash: `seed_sha256_${i}_${Date.now()}`,
        parsing_status: 'PARSED',
        processing_stage: 'completed',
        created_by: owner.id,
      },
    });

    await prisma.candidateSkill.createMany({
      data: [
        { candidate_id: cand.id, skill: 'Customer Support' },
        { candidate_id: cand.id, skill: 'CRM' },
        { candidate_id: cand.id, skill: 'Communication' },
        { candidate_id: cand.id, skill: 'SQL' },
      ],
    });

    await prisma.candidateApplication.create({
      data: {
        job_id: targetJob.id,
        candidate_id: cand.id,
        stage: 'SCREENING',
        match_score: score,
        status: 'active',
      },
    });

    await prisma.evaluation.create({
      data: {
        organizationId: ORG_A_ID,
        jobId: targetJob.id,
        candidateId: cand.id,
        createdByUserId: owner.id,
        evaluatedBy: owner.id,
        score,
        atsScore: score,
        matchLevel: score >= 75 ? 'STRONG MATCH' : 'GOOD MATCH',
        decision: i % 3 === 0 ? 'SUBMIT' : 'REVIEW',
        mandatoryCompliance: 'PASSED',
        status: 'COMPLETED',
        auditData: {
          candidateName: cand.name,
          jobTitle: targetJob.position,
          score,
          overallScore: score,
          evidence: ['Customer Support', 'CRM', 'Communication'],
        },
      },
    });

    await prisma.auditLog.create({
      data: {
        organizationId: ORG_A_ID,
        userId: owner.id,
        action: i % 3 === 0 ? 'CANDIDATE_SUBMITTED_TO_PIPELINE' : 'CANDIDATE_PIPELINE_SYNCED',
        targetType: 'PIPELINE_CANDIDATE_STATE',
        targetId: cand.id,
        details: {
          candidateId: cand.id,
          name: cand.name,
          requisitionId: targetJob.id,
          requisitionTitle: targetJob.position,
          stage: 'Screened',
          movedByAdmin: false,
          score,
          logicalOrgId: ORG_A_ID,
        },
      },
    });

    candidateIdsA.push(cand.id);
  }

  const candB = await prisma.candidate.create({
    data: {
      job_id: jobB.id,
      organizationId: ORG_B_ID,
      name: 'Confidential Tenant B Candidate',
      email: 'secret.tenantb@staging.local',
      phone: '+91 9999988888',
      parsing_status: 'PARSED',
      processing_stage: 'completed',
      raw_text: 'Confidential Org B candidate resume text',
      created_by: orgBUser.id,
    },
  });

  const manifestPath = path.resolve(__dirname, '../config/seeded-staging.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        seededAt: new Date().toISOString(),
        orgAId: ORG_A_ID,
        orgBId: ORG_B_ID,
        adminEmail: adminA.email,
        recruiters: recruitersA.map((r) => r.email),
        otherOrgEmail: orgBUser.email,
        jobs: jobsA,
        candidateIds: candidateIdsA,
        otherOrgJobId: jobB.id,
        otherOrgCandidateId: candB.id,
      },
      null,
      2
    )
  );

  console.log(
    `SEED_STAGING_OK: admin=${adminA.email}, recruiters=${recruitersA.length}, jobsA=${jobsA.length}, candidatesA=${candidateIdsA.length}`
  );
}

main()
  .catch((err) => {
    console.error('SEED_STAGING_FAILED:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
