import "dotenv/config";
import assert from "node:assert/strict";
import prisma from "./src/config/prisma";
import {
  getRecommendedJobsForCandidateController,
  getRecommendedCandidatesForJobController,
} from "./src/controllers/evaluationController";

function makeMockRes() {
  let statusCode = 200;
  let body: any = null;
  return {
    res: {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: any) {
        body = payload;
        return this;
      },
    } as any,
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

async function run() {
  const adminUser = {
    userId: "verify-admin",
    role: "SUPER_ADMIN",
    email: "operations@tasknera.com",
    organizationId: "org-tasknera",
  };

  // Pick Tanishka / CAND-1788 if present, else any active candidate with skills/title
  const cand =
    (await prisma.candidate.findFirst({
      where: { candidateCode: "CAND-1788", deletedAt: null },
      select: { id: true, candidateCode: true, name: true },
    })) ||
    (await prisma.candidate.findFirst({
      where: { deletedAt: null },
      orderBy: { created_at: "desc" },
      select: { id: true, candidateCode: true, name: true },
    }));

  assert.ok(cand, "Expected at least one candidate in DB");

  const rJobs = makeMockRes();
  await getRecommendedJobsForCandidateController(
    { params: { candidateId: cand.id }, query: { limit: "20" }, user: adminUser } as any,
    rJobs.res
  );
  assert.equal(rJobs.getStatus(), 200, `Expected 200 but got ${rJobs.getStatus()}: ${JSON.stringify(rJobs.getBody())}`);
  const body = rJobs.getBody();
  assert.equal(body?.success, true);
  assert.ok(Array.isArray(body?.recommendedJobs), "recommendedJobs must be an array");
  // Ensure sorted descending by matchScore
  for (let i = 1; i < body.recommendedJobs.length; i++) {
    assert.ok(
      body.recommendedJobs[i - 1].matchScore >= body.recommendedJobs[i].matchScore,
      "recommendedJobs must be sorted descending by matchScore"
    );
  }
  console.log("TEST_RECOMMENDED_JOBS_OK", {
    candidate: cand.candidateCode || cand.name,
    totalJobsEvaluated: body.totalJobsEvaluated,
    top3: body.recommendedJobs.slice(0, 3).map((j: any) => ({
      jobCode: j.jobCode,
      position: j.position,
      matchScore: j.matchScore,
      tier: j.recommendationTier,
      matchedSkills: j.matchedSkills,
    })),
  });

  // Also regression-check getRecommendedCandidatesForJobController using shared helper
  const anyJob = await prisma.job.findFirst({
    where: { deletedAt: null, status: { in: ["active", "published"] } },
    select: { id: true, jobCode: true, position: true },
  });
  if (anyJob) {
    const rCands = makeMockRes();
    await getRecommendedCandidatesForJobController(
      { params: { jobId: anyJob.id }, query: { limit: "10", minScore: "10" }, user: adminUser } as any,
      rCands.res
    );
    assert.equal(rCands.getStatus(), 200);
    assert.equal(rCands.getBody()?.success, true);
    console.log("TEST_RECOMMENDED_CANDS_REGRESSION_OK", {
      job: anyJob.jobCode || anyJob.position,
      matchedCount: rCands.getBody()?.totalMatchedCount,
    });
  }

  await prisma.$disconnect();
}

run().catch(async (err) => {
  console.error("VERIFY_FAILED", err);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
