import 'dotenv/config';
import assert from 'assert';
import crypto from 'crypto';
import PDFDocument from 'pdfkit';
import { Document, Packer, Paragraph, TextRun } from 'docx';
import prisma from '../src/config/prisma';
import { extractDocumentTextLocally } from '../src/services/pythonDocumentClient';
import {
  extractStructuredCandidateFromText,
  validateCvTextQuality,
} from '../src/services/cvParsingService';
import {
  calculateCentralizedATSScore,
  ATS_WEIGHTS,
} from '../src/services/centralizedATSScoringService';
import {
  evaluateCandidateAgainstRequirements,
  AiScoringFailedError,
} from '../src/services/evaluationService';
import { getConfigurableScoringWeights } from '../src/services/geminiEvaluationService';
import {
  withIdentityLock,
  resolveOrCreateCandidateInDb,
  syncCandidateChildRelations,
  persistResumeBinary,
  loadResumeBinary,
  updateCandidateProcessingStage,
  getIdempotentUploadResult,
  saveIdempotentUploadResult,
  scanAndCleanupDuplicateCandidates,
  normalizeEmail,
  normalizePhone,
} from '../src/services/candidateLifecycleService';
import { CandidateRecord } from '../src/controllers/candidateController';

async function createSamplePdfBuffer(lines: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.fontSize(12);
    for (const line of lines) {
      doc.text(line);
      doc.moveDown(0.3);
    }
    doc.end();
  });
}

async function createSampleDocxBuffer(lines: string[]): Promise<Buffer> {
  const doc = new Document({
    sections: [
      {
        children: lines.map(
          (line) =>
            new Paragraph({
              children: [new TextRun({ text: line })],
            })
        ),
      },
    ],
  });
  return Packer.toBuffer(doc);
}

interface TestResult {
  id: string;
  name: string;
  passed: boolean;
  details: string;
}

const results: TestResult[] = [];

async function runCase(id: string, name: string, fn: () => Promise<string>) {
  try {
    const details = await fn();
    results.push({ id, name, passed: true, details });
    console.log(`[PASS] ${id}: ${name} -> ${details}`);
  } catch (err: any) {
    results.push({ id, name, passed: false, details: err?.message || String(err) });
    console.error(`[FAIL] ${id}: ${name} -> ${err?.stack || err}`);
  }
}

async function main() {
  const testOrgId = `audit-verify-org-${Date.now()}`;
  let testUserId: string | null = null;
  let testJobId: string | null = null;
  const createdCandidateIds: string[] = [];

  await prisma.$connect();
  console.log('[Verify] Connected to MongoDB via Prisma.');

  try {
    const testUser = await prisma.user.create({
      data: {
        email: `audit-verify-${Date.now()}@example.test`,
        password: 'not-used-in-test-hash',
        name: 'Audit Verifier',
        role: 'RECRUITER',
        organizationId: testOrgId,
      },
    });
    testUserId = testUser.id;

    const testJob = await prisma.job.create({
      data: {
        organizationId: testOrgId,
        created_by: testUserId,
        client: 'Audit Verification Corp',
        position: 'Senior Full Stack Engineer',
        jd_text:
          'We need a Senior Full Stack Engineer with 5+ years of experience in Node.js, TypeScript, React, MongoDB, and Docker. Bachelor degree in Computer Science preferred.',
        status: 'active',
        requirements: {
          create: [
            { requirement: 'Node.js', category: 'Technical Skill', weight: 2.0, is_mandatory: true },
            { requirement: 'TypeScript', category: 'Technical Skill', weight: 2.0, is_mandatory: true },
            { requirement: 'React', category: 'Technical Skill', weight: 1.5, is_mandatory: true },
            { requirement: 'MongoDB', category: 'Technical Skill', weight: 1.5, is_mandatory: false },
            { requirement: 'Docker', category: 'Technical Skill', weight: 1.0, is_mandatory: false },
            { requirement: '5+ years software engineering experience', category: 'Experience', weight: 2.0, is_mandatory: true },
            { requirement: 'Bachelor degree in Computer Science or Engineering', category: 'Education', weight: 1.0, is_mandatory: false },
          ],
        },
      },
      include: { requirements: true },
    });
    testJobId = testJob.id;

    const jobInput = {
      id: testJob.id,
      position: testJob.position,
      title: testJob.position,
      client: testJob.client,
      company: testJob.client,
      jd_text: testJob.jd_text || '',
    };
    const jobReqs = testJob.requirements.map((r) => ({
      id: r.id,
      requirement: r.requirement,
      category: r.category,
      weight: r.weight,
      is_mandatory: r.is_mandatory,
    }));

    // Real CV lines for TC1
    const tc1Lines = [
      'Aarav Mehta',
      'Email: aarav.mehta.audit@example.com | Phone: +91 98765 43210 | Bengaluru, India',
      'SUMMARY',
      'Senior Full Stack Engineer with 6 years of experience building scalable APIs and web apps in Node.js, TypeScript, React, and MongoDB.',
      'TECHNICAL SKILLS',
      'Node.js, TypeScript, React, MongoDB, Express, REST APIs, Git, AWS',
      'PROFESSIONAL EXPERIENCE',
      'Senior Software Engineer | FinGrid Technologies | Jan 2021 - Dec 2025 (5 years)',
      'Designed Node.js and TypeScript microservices backed by MongoDB and React dashboards.',
      'Software Engineer | CloudScale Labs | Jan 2019 - Dec 2020 (2 years)',
      'Built frontend React modules and REST services in Node.js.',
      'EDUCATION',
      'B.Tech in Computer Science & Engineering, NIT Karnataka (2018)',
      'CERTIFICATIONS',
      'AWS Certified Developer - Associate',
    ];
    const pdfBuf = await createSamplePdfBuffer(tc1Lines);
    const pdfHash = crypto.createHash('sha256').update(pdfBuf).digest('hex');

    // Mock globalThis.fetch for Gemini endpoint during automated tests so test never depends on external quota
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalAllowFallback = process.env.ALLOW_DETERMINISTIC_FALLBACK_ON_AI_ERROR;
    process.env.ALLOW_DETERMINISTIC_FALLBACK_ON_AI_ERROR = 'false';

    let simulateAiFailure = false;
    let simulateHallucinatedSkill = true;

    const installGeminiFetchMock = () => {
      globalThis.fetch = (async (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : String(input?.url || '');
        if (url.includes('generativelanguage.googleapis.com')) {
          if (simulateAiFailure) {
            return new Response(JSON.stringify({ error: { message: 'Simulated API Key / Model Failure', status: 'INVALID_ARGUMENT' } }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          // Discovery endpoint check
          if (!url.includes(':generateContent')) {
            return new Response(
              JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          const mockJson = {
            skillsMatch: 86,
            experienceMatch: 92,
            jobDescriptionMatch: 85,
            workExperienceMatch: 88,
            educationMatch: 95,
            profileRelevance: 88,
            parameterExplanations: {
              skillsMatch: 'Matches Node.js, TypeScript, React, and MongoDB from CV experience.',
              experienceMatch: '6+ years verified engineering tenure exceeds 5+ year requirement.',
              jobDescriptionMatch: 'Core full-stack microservice and React UI responsibilities directly match JD.',
              workExperienceMatch: 'Progressive roles at FinGrid Technologies and CloudScale Labs.',
              educationMatch: 'B.Tech Computer Science and AWS certification verified.',
              profileRelevance: 'Strong alignment with Senior Full Stack Engineer role.',
            },
            // Intentionally include Docker when testing anti-hallucination filter if not in CV!
            matchedSkills: simulateHallucinatedSkill
              ? ['Node.js', 'TypeScript', 'React', 'MongoDB', 'Docker', 'Kubernetes']
              : ['Node.js', 'TypeScript', 'React', 'MongoDB'],
            missingSkills: ['Docker'],
            relevantExperienceSummary: '6+ years building Node.js/TypeScript and React systems.',
            experienceGaps: [],
            summary: 'Aarav Mehta brings 6+ years of Node.js, TypeScript, React, and MongoDB experience matching core requirements.',
            mandatoryRequirementFailed: false,
            requirementAssessments: [
              { requirement: 'Node.js', category: 'Technical Skill', mandatory: true, status: 'MATCHED', evidence: 'Node.js in FinGrid & CloudScale' },
              { requirement: 'TypeScript', category: 'Technical Skill', mandatory: true, status: 'MATCHED', evidence: 'TypeScript microservices at FinGrid' },
              { requirement: 'React', category: 'Technical Skill', mandatory: true, status: 'MATCHED', evidence: 'React dashboards and frontend modules' },
              { requirement: 'MongoDB', category: 'Technical Skill', mandatory: false, status: 'MATCHED', evidence: 'MongoDB backend at FinGrid' },
              { requirement: 'Docker', category: 'Technical Skill', mandatory: false, status: 'NOT_MATCHED', evidence: 'Not found in CV', failureReason: 'No Docker evidence in CV' },
            ],
          };
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: JSON.stringify(mockJson) }] } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return originalFetch(input, init);
      }) as any;
    };

    installGeminiFetchMock();
    if (!process.env.GEMINI_API_KEY) {
      process.env.GEMINI_API_KEY = 'audit-test-mock-key';
    }

    let tc1CandidateId = '';

    // ── TC1: Valid PDF Upload, Parsing, 6-Parameter AI Scoring & Evidence Verification ──
    await runCase('TC1', 'Valid PDF Upload & Accurate 6-Parameter Evidence Scoring', async () => {
      const weights = getConfigurableScoringWeights();
      const weightSum = Object.values(weights).reduce((a, b) => a + b, 0);
      assert.strictEqual(weightSum, 100, `Expected weights sum = 100, got ${weightSum}`);
      assert.strictEqual(ATS_WEIGHTS.CORE_SKILLS, 0.3);
      assert.strictEqual(ATS_WEIGHTS.RELEVANT_EXPERIENCE, 0.25);

      const extracted = await extractDocumentTextLocally(pdfBuf, 'Aarav_Mehta_CV.pdf', 'application/pdf');
      const quality = validateCvTextQuality(extracted.normalizedText || extracted.text);
      assert.strictEqual(quality.isValid, true, `PDF text quality failed: ${quality.reason}`);

      const profile = extractStructuredCandidateFromText(extracted.normalizedText || extracted.text, 'Aarav_Mehta_CV.pdf');
      assert.ok(profile.name.includes('Aarav Mehta'), `Expected Aarav Mehta, got ${profile.name}`);
      assert.strictEqual(normalizeEmail(profile.email), 'aarav.mehta.audit@example.com');
      assert.strictEqual(normalizePhone(profile.phone), '9876543210');

      const tempCand: CandidateRecord = {
        id: 'temp-tc1',
        jobId: testJob.id,
        organizationId: testOrgId,
        ...profile,
        rawText: extracted.normalizedText || extracted.text,
        fileName: 'Aarav_Mehta_CV.pdf',
        fileSize: pdfBuf.length,
        fileHash: pdfHash,
        uploadedAt: new Date().toISOString(),
      };

      const evalPayload = await evaluateCandidateAgainstRequirements(tempCand, jobInput, jobReqs);
      assert.strictEqual(evalPayload.status, 'completed');
      assert.ok(evalPayload.overallScore >= 0 && evalPayload.overallScore <= 100, 'overallScore out of 0-100');
      assert.ok(typeof evalPayload.skillsMatch === 'number', 'skillsMatch missing');
      assert.ok(typeof evalPayload.experienceMatch === 'number', 'experienceMatch missing');
      assert.ok(typeof evalPayload.jobDescriptionMatch === 'number', 'jobDescriptionMatch missing');
      assert.ok(typeof evalPayload.workExperienceMatch === 'number', 'workExperienceMatch missing');
      assert.ok(typeof evalPayload.educationMatch === 'number', 'educationMatch missing');
      assert.ok(typeof evalPayload.profileRelevance === 'number', 'profileRelevance missing');
      // Verify anti-hallucination filter stripped unsupported "Docker" and "Kubernetes"
      assert.ok(!(evalPayload.matchedSkills || []).includes('Kubernetes'), 'Unsupported hallucinated skill Kubernetes was not stripped!');
      assert.ok(!(evalPayload.matchedSkills || []).includes('Docker'), 'Unsupported hallucinated skill Docker was not stripped!');
      assert.ok((evalPayload.matchedSkills || []).includes('Node.js'), 'Supported skill Node.js missing from matchedSkills');

      const res = await resolveOrCreateCandidateInDb({
        jobId: testJob.id,
        organizationId: testOrgId,
        createdBy: testUser.id,
        fileHash: pdfHash,
        fileName: 'Aarav_Mehta_CV.pdf',
        rawText: tempCand.rawText,
        profile,
        processingStage: 'completed',
      });
      assert.strictEqual(res.outcome, 'CREATED');
      tc1CandidateId = res.candidate.id;
      createdCandidateIds.push(tc1CandidateId);

      await persistResumeBinary({
        buffer: pdfBuf,
        fileName: 'Aarav_Mehta_CV.pdf',
        mimeType: 'application/pdf',
        candidateId: tc1CandidateId,
        fileHash: pdfHash,
        orgId: testOrgId,
        userId: testUser.id,
      });
      await syncCandidateChildRelations(tc1CandidateId, profile);
      await prisma.evaluation.create({
        data: {
          candidateId: tc1CandidateId,
          jobId: testJob.id,
          organizationId: testOrgId,
          createdByUserId: testUser.id,
          score: evalPayload.overallScore,
          atsScore: evalPayload.atsScore,
          matchLevel: evalPayload.matchLevel,
          decision: evalPayload.recommendation,
          status: 'COMPLETED',
          auditData: evalPayload as any,
        },
      });
      await updateCandidateProcessingStage(tc1CandidateId, 'completed', {
        preserveParsingStatusIfParsed: true,
        evaluatedAt: new Date(),
      });

      return `score=${evalPayload.overallScore}%, matched=[${(evalPayload.matchedSkills || []).join(', ')}], hallucinated Docker/Kubernetes stripped=true`;
    });

    // ── TC2: DOCX Upload Extraction & Scoring ──
    await runCase('TC2', 'DOCX Upload Extraction & Scoring', async () => {
      const docxBuf = await createSampleDocxBuffer([
        'Priya Nair',
        'priya.nair.audit@example.com | +91 99887 76655 | Pune, India',
        'Senior Backend Engineer with 5 years of Node.js, TypeScript, React, and Docker experience.',
        'SKILLS: Node.js, TypeScript, React, Docker, MongoDB',
        'EXPERIENCE',
        'Backend Lead at ByteWave India (Jan 2021 - Jan 2026)',
        'EDUCATION',
        'B.E. Computer Engineering, Pune University',
      ]);
      const docxHash = crypto.createHash('sha256').update(docxBuf).digest('hex');
      const extracted = await extractDocumentTextLocally(
        docxBuf,
        'Priya_Nair_CV.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      );
      const q = validateCvTextQuality(extracted.normalizedText || extracted.text);
      assert.strictEqual(q.isValid, true, `DOCX quality check failed: ${q.reason}`);
      const profile = extractStructuredCandidateFromText(extracted.normalizedText || extracted.text, 'Priya_Nair_CV.docx');
      assert.ok(profile.name.includes('Priya Nair'), `Unexpected parsed name: ${profile.name}`);
      const candRec: CandidateRecord = {
        id: 'temp-tc2',
        jobId: testJob.id,
        organizationId: testOrgId,
        ...profile,
        rawText: extracted.normalizedText || extracted.text,
        fileName: 'Priya_Nair_CV.docx',
        fileSize: docxBuf.length,
        fileHash: docxHash,
        uploadedAt: new Date().toISOString(),
      };
      simulateHallucinatedSkill = false;
      const evalRes = await evaluateCandidateAgainstRequirements(candRec, jobInput, jobReqs);
      assert.ok(evalRes.overallScore > 0, 'DOCX candidate score should be > 0');

      const dbRes = await resolveOrCreateCandidateInDb({
        jobId: testJob.id,
        organizationId: testOrgId,
        createdBy: testUser.id,
        fileHash: docxHash,
        fileName: 'Priya_Nair_CV.docx',
        rawText: candRec.rawText,
        profile,
        processingStage: 'completed',
      });
      createdCandidateIds.push(dbRes.candidate.id);
      return `DOCX method=${extracted.extractionMethod}, score=${evalRes.overallScore}%, name=${profile.name}`;
    });

    // ── TC3: Duplicate CV Upload Prevention (Same file_hash on same Job) ──
    await runCase('TC3', 'Duplicate CV Upload Prevention', async () => {
      const profile = extractStructuredCandidateFromText(tc1Lines.join('\n'), 'Aarav_Mehta_CV.pdf');
      const dupRes = await resolveOrCreateCandidateInDb({
        jobId: testJob.id,
        organizationId: testOrgId,
        createdBy: testUser.id,
        fileHash: pdfHash,
        fileName: 'Aarav_Mehta_CV.pdf',
        rawText: tc1Lines.join('\n'),
        profile,
        processingStage: 'extracted',
      });
      assert.strictEqual(dupRes.outcome, 'REUSED_EXISTING_IN_JOB');
      assert.strictEqual(dupRes.isDuplicateInTargetJob, true);
      assert.strictEqual(dupRes.candidate.id, tc1CandidateId);

      const countInDb = await prisma.candidate.count({
        where: { organizationId: testOrgId, file_hash: pdfHash },
      });
      assert.strictEqual(countInDb, 1, `Expected exactly 1 candidate row for hash, found ${countInDb}`);
      return `isDuplicateInTargetJob=true, total DB rows for hash=${countInDb}`;
    });

    // ── TC4: Double-Click / Concurrent Simultaneous Upload Race & Idempotency Replay ──
    await runCase('TC4', 'Concurrent Simultaneous Upload Race + Idempotency Key Replay', async () => {
      const raceLines = [
        'Vikram Rao',
        'vikram.rao.race@example.com | +91 91234 56789',
        'Full Stack Developer skilled in Node.js, React, TypeScript for 4 years.',
      ];
      const raceText = raceLines.join('\n');
      const raceHash = crypto.createHash('sha256').update(raceText).digest('hex');
      const raceProfile = extractStructuredCandidateFromText(raceText, 'Vikram_Rao.pdf');

      // Fire 3 concurrent uploads under Promise.all
      const outcomes = await Promise.all(
        [1, 2, 3].map(() =>
          withIdentityLock([raceHash, normalizeEmail(raceProfile.email), normalizePhone(raceProfile.phone)], async () =>
            resolveOrCreateCandidateInDb({
              jobId: testJob.id,
              organizationId: testOrgId,
              createdBy: testUser.id,
              fileHash: raceHash,
              fileName: 'Vikram_Rao.pdf',
              rawText: raceText,
              profile: raceProfile,
              processingStage: 'extracted',
            })
          )
        )
      );

      const uniqueIds = new Set(outcomes.map((o) => o.candidate.id));
      assert.strictEqual(uniqueIds.size, 1, `Concurrent calls returned multiple IDs: ${Array.from(uniqueIds).join(',')}`);
      createdCandidateIds.push(outcomes[0].candidate.id);
      assert.strictEqual(outcomes[0].outcome, 'CREATED');
      assert.strictEqual(outcomes.filter((o) => o.isDuplicateInTargetJob).length, 2);

      // Verify idempotency key store
      const idemKey = `${testJob.id}:race-key-${Date.now()}`;
      await saveIdempotentUploadResult(idemKey, testOrgId, { status: 201, body: { success: true, id: outcomes[0].candidate.id } }, testUser.id);
      const cachedReplay = await getIdempotentUploadResult(idemKey, testOrgId);
      assert.ok(cachedReplay && cachedReplay.body?.id === outcomes[0].candidate.id, 'Idempotency key lookup failed');

      const dbCount = await prisma.candidate.count({
        where: { organizationId: testOrgId, file_hash: raceHash },
      });
      assert.strictEqual(dbCount, 1);
      return `3 concurrent uploads resolved to 1 DB row (1 CREATED, 2 REUSED), idempotency replay verified`;
    });

    // ── TC5: CV with Missing Contact Information (No Fabricated Placeholder Data) ──
    await runCase('TC5', 'CV with Missing Contact Details (No Fabricated Contact/Experience)', async () => {
      const noContactCv = [
        'Sanya Kapoor',
        'Cloud & DevOps Specialist',
        'TECHNICAL SKILLS',
        'AWS, Docker, Kubernetes, Linux, Python, Terraform',
        'EDUCATION',
        'B.Sc Information Technology, Delhi University',
      ].join('\n');
      const parsed = extractStructuredCandidateFromText(noContactCv, 'Sanya_Kapoor_CV.pdf');
      assert.strictEqual(parsed.name, 'Sanya Kapoor');
      assert.ok(!parsed.email, `Expected null/empty email, got ${parsed.email}`);
      assert.ok(!parsed.phone, `Expected null/empty phone, got ${parsed.phone}`);
      return `name="${parsed.name}", email=empty, phone=empty, skills=${parsed.skills.length} (no placeholder data injected)`;
    });

    // ── TC6: AI API Failure Handling & Retry Without Re-Uploading ──
    await runCase('TC6', 'AI API Failure Handling & Serverless Retry Without Re-Uploading', async () => {
      const failLines = [
        'Rohan Kulkarni',
        'rohan.kulkarni.retry@example.com | +91 90001 12233',
        'Full Stack Developer with 4 years in Node.js, TypeScript, React, MongoDB.',
        'SKILLS: Node.js, TypeScript, React, MongoDB',
      ];
      const failBuf = await createSamplePdfBuffer(failLines);
      const failHash = crypto.createHash('sha256').update(failBuf).digest('hex');
      const profile = extractStructuredCandidateFromText(failLines.join('\n'), 'Rohan_Kulkarni.pdf');

      const resolved = await resolveOrCreateCandidateInDb({
        jobId: testJob.id,
        organizationId: testOrgId,
        createdBy: testUser.id,
        fileHash: failHash,
        fileName: 'Rohan_Kulkarni.pdf',
        rawText: failLines.join('\n'),
        profile,
        processingStage: 'extracted',
      });
      createdCandidateIds.push(resolved.candidate.id);
      await persistResumeBinary({
        buffer: failBuf,
        fileName: 'Rohan_Kulkarni.pdf',
        mimeType: 'application/pdf',
        candidateId: resolved.candidate.id,
        fileHash: failHash,
        orgId: testOrgId,
        userId: testUser.id,
      });

      const candRec: CandidateRecord = {
        id: resolved.candidate.id,
        jobId: testJob.id,
        organizationId: testOrgId,
        ...profile,
        rawText: failLines.join('\n'),
        fileName: 'Rohan_Kulkarni.pdf',
        fileSize: failBuf.length,
        fileHash: failHash,
        uploadedAt: new Date().toISOString(),
      };

      // Step 1: Simulate Gemini API failure
      simulateAiFailure = true;
      let caughtAiErr = false;
      try {
        await evaluateCandidateAgainstRequirements(candRec, jobInput, jobReqs);
      } catch (err) {
        if (err instanceof AiScoringFailedError) {
          caughtAiErr = true;
          await updateCandidateProcessingStage(resolved.candidate.id, 'failed', {
            errorMessage: err.message,
            preserveParsingStatusIfParsed: true,
          });
        }
      }
      assert.strictEqual(caughtAiErr, true, 'Expected AiScoringFailedError when AI fails');

      const failedRow: any = await prisma.candidate.findUnique({ where: { id: resolved.candidate.id } });
      assert.strictEqual(failedRow.parsing_status, 'PARSED', 'Extracted CV status must remain PARSED when scoring fails');
      assert.strictEqual(failedRow.processing_stage, 'failed');

      // Step 2: Retry without re-uploading using persisted binary / DB text
      const reloaded = await loadResumeBinary(resolved.candidate.id, failHash, 'Rohan_Kulkarni.pdf');
      assert.ok(reloaded && reloaded.buffer.length === failBuf.length, 'Failed to recover persisted CV binary without re-upload');

      simulateAiFailure = false;
      const recoveredEval = await evaluateCandidateAgainstRequirements(candRec, jobInput, jobReqs);
      assert.strictEqual(recoveredEval.status, 'completed');
      await updateCandidateProcessingStage(resolved.candidate.id, 'completed', {
        errorMessage: null,
        preserveParsingStatusIfParsed: true,
        evaluatedAt: new Date(),
      });
      return `AiScoringFailedError caught & persisted stage=failed (PARSED preserved), binary reloaded (${reloaded.buffer.length}B), retry score=${recoveredEval.overallScore}%`;
    });

    // ── TC7: Two Different Candidates Sharing the Exact Same Name ──
    await runCase('TC7', 'Multiple Distinct Candidates with Identical Names Stay Separate', async () => {
      const candA = extractStructuredCandidateFromText(
        'Rahul Sharma\nrahul.sharma.one@example.com | +91 98111 11111\nNode.js React Developer 4 years.',
        'Rahul_Sharma_1.pdf'
      );
      const candB = extractStructuredCandidateFromText(
        'Rahul Sharma\nrahul.sharma.two@example.com | +91 98222 22222\nJava Spring Developer 6 years.',
        'Rahul_Sharma_2.pdf'
      );
      const hashA = crypto.createHash('sha256').update('rahul-one-cv').digest('hex');
      const hashB = crypto.createHash('sha256').update('rahul-two-cv').digest('hex');

      const resA = await resolveOrCreateCandidateInDb({
        jobId: testJob.id,
        organizationId: testOrgId,
        createdBy: testUser.id,
        fileHash: hashA,
        fileName: 'Rahul_Sharma_1.pdf',
        rawText: 'Rahul Sharma one Node.js React',
        profile: candA,
        processingStage: 'extracted',
      });
      const resB = await resolveOrCreateCandidateInDb({
        jobId: testJob.id,
        organizationId: testOrgId,
        createdBy: testUser.id,
        fileHash: hashB,
        fileName: 'Rahul_Sharma_2.pdf',
        rawText: 'Rahul Sharma two Java Spring',
        profile: candB,
        processingStage: 'extracted',
      });
      createdCandidateIds.push(resA.candidate.id, resB.candidate.id);

      assert.notStrictEqual(resA.candidate.id, resB.candidate.id, 'Different candidates with same name were wrongly merged!');
      const rahulRows = await prisma.candidate.count({
        where: { organizationId: testOrgId, name: 'Rahul Sharma' },
      });
      assert.strictEqual(rahulRows, 2, `Expected 2 distinct Rahul Sharma records, got ${rahulRows}`);
      return `Created 2 separate Candidate records (${resA.candidate.id}, ${resB.candidate.id}) for distinct emails`;
    });

    // ── TC8: Database Persistence & Reload Accuracy ──
    await runCase('TC8', 'Database Persistence & Dashboard Reload Accuracy', async () => {
      const reloadedCand: any = await prisma.candidate.findUnique({
        where: { id: tc1CandidateId },
        include: {
          skills: true,
          experiences: true,
          education: true,
          evaluations: { where: { jobId: testJob.id } },
        },
      });
      assert.ok(reloadedCand, 'Candidate not found on DB reload');
      assert.strictEqual(reloadedCand.processing_stage, 'completed');
      assert.ok(reloadedCand.last_evaluated_at, 'last_evaluated_at not persisted');
      assert.ok(reloadedCand.skills.length >= 4, 'Candidate skills not persisted');
      assert.strictEqual(reloadedCand.evaluations.length, 1, 'Expected 1 Evaluation record');
      const audit: any = reloadedCand.evaluations[0].auditData;
      assert.strictEqual(typeof audit.skillsMatch, 'number');
      assert.strictEqual(typeof audit.experienceMatch, 'number');
      assert.ok(Array.isArray(audit.matchedSkills));
      assert.ok(Array.isArray(audit.missingSkills));
      return `Reloaded candidate=${reloadedCand.name}, stage=${reloadedCand.processing_stage}, score=${reloadedCand.evaluations[0].atsScore}%, skills=${reloadedCand.skills.length}`;
    });

    // ── TC9: Updated CV Upload (Matching Email/Phone, New Hash) + Duplicate Scan/Cleanup ──
    await runCase('TC9', 'Updated CV In-Place Version Update & Safe Duplicate Scan/Cleanup', async () => {
      const updatedText = tc1Lines.join('\n') + '\nDocker & Kubernetes container orchestration added in 2026.';
      const updatedHash = crypto.createHash('sha256').update(updatedText).digest('hex');
      const updatedProfile = extractStructuredCandidateFromText(updatedText, 'Aarav_Mehta_CV_v2.pdf');

      const updateRes = await resolveOrCreateCandidateInDb({
        jobId: testJob.id,
        organizationId: testOrgId,
        createdBy: testUser.id,
        fileHash: updatedHash,
        fileName: 'Aarav_Mehta_CV_v2.pdf',
        rawText: updatedText,
        profile: updatedProfile,
        processingStage: 'extracted',
      });
      assert.strictEqual(updateRes.outcome, 'UPDATED_CV_VERSION');
      assert.strictEqual(updateRes.candidate.id, tc1CandidateId, 'Updated CV created a second candidate row instead of updating in place!');

      // Also verify safe dryRun & cleanup scan only targets true identity collisions (NOT Rahul Sharma twins!)
      const dryRunReport = await scanAndCleanupDuplicateCandidates({
        organizationId: testOrgId,
        isSuperAdmin: false,
        dryRun: true,
      });
      // Notice we have 0 duplicate collisions after all fixes, AND Rahul Sharma twins are untouched
      assert.strictEqual(dryRunReport.duplicateGroups.length, 0, 'False positive duplicate group flagged (e.g., same-name twins)!');

      // Insert an intentional legacy identity duplicate to prove cleanup merges/deletes safely
      const legacyDup = await prisma.candidate.create({
        data: {
          organizationId: testOrgId,
          created_by: testUser.id,
          job_id: testJob.id,
          name: 'Aarav Mehta Duplicate',
          email: 'aarav.mehta.audit@example.com',
          file_hash: updatedHash,
          parsing_status: 'PARSED',
        },
      });
      createdCandidateIds.push(legacyDup.id);

      const cleanupReport = await scanAndCleanupDuplicateCandidates({
        organizationId: testOrgId,
        isSuperAdmin: false,
        dryRun: false,
      });
      assert.strictEqual(cleanupReport.duplicateGroups.length, 1);
      assert.strictEqual(cleanupReport.removedCandidateCount, 1);

      return `UPDATED_CV_VERSION preserved id=${tc1CandidateId}; same-name twins untouched; intentional legacy duplicate removed (${cleanupReport.removedCandidateCount})`;
    });

    // Restore globals
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
    if (originalAllowFallback === undefined) delete process.env.ALLOW_DETERMINISTIC_FALLBACK_ON_AI_ERROR;
    else process.env.ALLOW_DETERMINISTIC_FALLBACK_ON_AI_ERROR = originalAllowFallback;
  } finally {
    // Cleanup temporary test data cleanly
    try {
      const oldCands = await prisma.candidate.findMany({
        where: { organizationId: { startsWith: 'audit-verify-org-' } },
        select: { id: true },
      });
      const allCleanupCandIds = Array.from(new Set([...createdCandidateIds, ...oldCands.map((c) => c.id)]));
      const oldJobs = await prisma.job.findMany({
        where: { organizationId: { startsWith: 'audit-verify-org-' } },
        select: { id: true },
      });
      const allCleanupJobIds = Array.from(new Set([...(testJobId ? [testJobId] : []), ...oldJobs.map((j) => j.id)]));

      await prisma.auditLog.deleteMany({ where: { organizationId: { startsWith: 'audit-verify-org-' } } });
      await prisma.evaluation.deleteMany({ where: { organizationId: { startsWith: 'audit-verify-org-' } } });
      if (allCleanupCandIds.length > 0) {
        await prisma.candidateSkill.deleteMany({ where: { candidate_id: { in: allCleanupCandIds } } });
        await prisma.candidateExperience.deleteMany({ where: { candidate_id: { in: allCleanupCandIds } } });
        await prisma.candidateEducation.deleteMany({ where: { candidate_id: { in: allCleanupCandIds } } });
        await prisma.candidateApplication.deleteMany({ where: { candidate_id: { in: allCleanupCandIds } } });
      }
      await prisma.candidate.deleteMany({ where: { organizationId: { startsWith: 'audit-verify-org-' } } });
      if (allCleanupJobIds.length > 0) {
        await prisma.requirement.deleteMany({ where: { job_id: { in: allCleanupJobIds } } });
        await prisma.job.deleteMany({ where: { id: { in: allCleanupJobIds } } });
      }
      await prisma.user.deleteMany({ where: { organizationId: { startsWith: 'audit-verify-org-' } } });
      console.log('[Verify] Temporary test DB records cleaned up cleanly.');
    } catch (cleanupErr) {
      console.warn('[Verify] Cleanup warning:', cleanupErr);
    }
    await prisma.$disconnect();
  }

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\n=== VERIFICATION SUMMARY: ${passedCount}/${results.length} PASSED ===`);
  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('Fatal verification runner error:', e);
  process.exit(1);
});
