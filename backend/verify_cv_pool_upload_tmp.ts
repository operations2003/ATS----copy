import http from 'http';
import app from './src/server';
import prisma from './src/config/prisma';
import { signJwtToken } from './src/utils/jwtUtils';

async function main() {
  const memberUser = await prisma.user.findFirst({
    where: { email: 'aakanksha@tasknera.com', isActive: true },
  });
  if (!memberUser) throw new Error('Test user not found');

  const token = signJwtToken({
    userId: memberUser.id,
    email: memberUser.email,
    role: memberUser.role,
    organizationId: memberUser.organizationId,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to bind port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let createdCandId: string | null = null;
  let createdFileHash: string | null = null;

  try {
    const resumeText = [
      'Rohan Kulkarni',
      'Senior Full Stack Developer',
      'Email: rohan.cvpool.tmp@example.com | Phone: +91 9822334455',
      'Location: Pune, Maharashtra',
      'Total Experience: 5.5 years',
      '',
      'PROFESSIONAL SUMMARY',
      'Full Stack Engineer with 5.5 years experience building scalable web applications using React, TypeScript, Node.js, PostgreSQL, and AWS.',
      '',
      'WORK EXPERIENCE',
      'Senior Full Stack Developer - FinTech Solutions Pvt Ltd (Jan 2022 - Present)',
      '- Built customer dashboards in React, TypeScript, and Next.js.',
      '- Designed Node.js REST APIs backed by PostgreSQL and Redis.',
      '',
      'Software Engineer - CloudCraft Systems (Jun 2020 - Dec 2021)',
      '- Implemented JavaScript and Docker microservices on AWS.',
      '',
      'SKILLS',
      'React, TypeScript, Node.js, PostgreSQL, Next.js, AWS, Docker',
    ].join('\n');

    const form = new FormData();
    form.append('jobId', 'pool');
    form.append('source', 'resume_upload');
    form.append('files', new Blob([resumeText], { type: 'text/plain' }), 'Rohan_Kulkarni_Tmp_CV.txt');

    const res = await fetch(`${baseUrl}/api/candidates/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const data: any = await res.json();
    const cand = data?.candidate || data?.candidates?.[0];
    createdCandId = cand?.id || null;
    createdFileHash = cand?.fileHash || null;

    console.log(
      'POOL_CV_UPLOAD:',
      res.status,
      JSON.stringify({
        success: data.success,
        id: cand?.id,
        candidateCode: cand?.candidateCode,
        name: cand?.name,
        email: cand?.email,
        phone: cand?.phone,
        location: cand?.location,
        currentTitle: cand?.currentTitle,
        totalExperience: cand?.totalExperience,
        skillsCount: cand?.skills?.length,
        parsingStatus: cand?.parsingStatus,
      })
    );

    if (
      !res.ok ||
      !cand?.id ||
      cand.parsingStatus === 'FAILED' ||
      cand.email !== 'rohan.cvpool.tmp@example.com'
    ) {
      throw new Error(`Pool CV upload assertion failed: ${JSON.stringify(data)}`);
    }

    const dbCand = await prisma.candidate.findUnique({ where: { id: cand.id } });
    if (!dbCand) {
      throw new Error('Uploaded CV candidate was not persisted in Candidate Database');
    }

    console.log('ALL_CV_POOL_UPLOAD_ASSERTIONS_PASSED');
  } finally {
    if (createdCandId) {
      await prisma.candidateSkill.deleteMany({ where: { candidate_id: createdCandId } }).catch(() => null);
      await prisma.candidateExperience.deleteMany({ where: { candidate_id: createdCandId } }).catch(() => null);
      await prisma.candidateEducation.deleteMany({ where: { candidate_id: createdCandId } }).catch(() => null);
      await prisma.auditLog.deleteMany({ where: { targetId: createdCandId } }).catch(() => null);
      await prisma.candidate.deleteMany({ where: { id: createdCandId } }).catch(() => null);
    }
    if (createdFileHash) {
      await prisma.auditLog.deleteMany({ where: { targetType: 'CANDIDATE_RESUME', targetId: createdFileHash } }).catch(() => null);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
