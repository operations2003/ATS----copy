# TaskNera ATS — Performance Audit, Optimizations & k6 Load Testing Report

**Date:** 2026-12-08  
**Environment:** Isolated Local Staging Replica (`MongoMemoryReplSet` 8.3.16 on `127.0.0.1:27018`, Local Mock AI/Document Server on `127.0.0.1:8055`, Backend Express/ts-node server on `127.0.0.1:5050`)  
**Load Generator:** Grafana k6 `v2.4.0` (`performance-testing/k6/ats-workflow.js`, `performance-testing/k6/concurrency-integrity.js`)  

---

## 1. Executive Summary

- **Primary Objective (10+ Simultaneous Recruiters): ACHIEVED.**
  - At **1, 5, and 10 concurrent users (VUs)** performing full end-to-end ATS workflows (Login → Dashboard → Candidates & Search → Profile → CV Upload + Async Parse/Score → Jobs & Pipeline → Decision Override → Logout), every SLA passes:
    - **10 VUs API `p(95)`:** **`593.94 ms`** (SLA `< 1000 ms` — **40.6% headroom**)
    - **10 VUs Dashboard `p(95)`:** **`757.24 ms`** (SLA `< 3000 ms` — **74.8% headroom**)
    - **10 VUs Error Rate:** **`0.00%`** (`0 / 1,031` requests — SLA `< 1%`)
    - **10 VUs Checks Passed:** **`1,100 / 1,100` (100.0%)**
    - **Cross-Tenant Data Leaks:** **`0`** (`0 / 150` tenant isolation assertions)
- **Stress Tiers (20 & 30 Concurrent Users):**
  - Eliminated the baseline **100.0% IP rate-limit lockout crash** across 20 and 30 VUs (`3,245` requests executed with **`0.00%` HTTP error rate** after optimization vs `100.0%` failure in baseline).
  - **Dashboard `p(95)`** stayed under `< 3000 ms` at both **20 VUs (`1,229.28 ms`)** and **30 VUs (`1,613.22 ms`)**.
  - On single-host `ts-node` + local MongoDB sharing one Windows laptop CPU, **API `p(95)`** measured **`1,005.75 ms`** at 20 VUs and **`1,319.92 ms`** at 30 VUs (`async CV batch settled within 5.25s timeout` reached **96%** at 20 VUs and **31%** at 30 VUs while **all `209 / 209` total queued batches completed with zero failures**).
- **Concurrency, Deduplication & RBAC Integrity:** **`80 / 80` (100%)** checks passed with **`0 / 91` HTTP errors**, **1 canonical Candidate record** created across 5 simultaneous identical CV uploads, **`0` cross-tenant leaks**, and **5/5 concurrent job creations** succeeded cleanly.

---

## 2. Application Architecture Discovered

- **Frontend (`FrontEnd/`):** Next.js 15.1.11 + React 19 SPA/SSR interacting with Express REST APIs via JWT Bearer tokens.
- **Backend (`backend/`):** Node.js + Express + Prisma `5.22.0` (`provider = "mongodb"`). Async resume batch ingestion uses an in-process worker queue (`BulkQueueService`) polling persisted batch/item states and calling external FastAPI (`document_processor/`) + Gemini REST APIs.
- **Database (`backend/prisma/schema.prisma`):** MongoDB replica set storing `User`, `Organization`, `Job`, `Candidate`, `CandidateApplication`, `Evaluation`, `Requirement`, `ClientCandidateShare`, `CandidateHiringActivity`, `AuditLog`, and `BulkUploadBatch`.

---

## 3. Identified Bottlenecks & Confirmed Issues (Baseline)

| # | Severity | Area | Root Cause Identified |
|---|---|---|---|
| 1 | **Critical** | Auth / Rate Limiting | `authRateLimit` (`authRoutes.ts`) capped at 40 requests/15m keyed only on client IP. 10+ concurrent recruiters behind a shared NAT/office IP hit HTTP 429 (`100%` failure at 20–30 VUs). |
| 2 | **Critical** | Job Access Control | `jobController.ts` cached jobs in `GLOBAL_JOB_STORE` with insufficient RBAC metadata, rejecting `MEMBER` recruiters on `GET /api/jobs/:id` (**0% HTTP 200** in baseline `1 / 5 / 10 VUs`). |
| 3 | **High** | Database Schema & Indexes | `backend/prisma/schema.prisma` was missing `AuditLog` and `BulkUploadBatch` models and lacked 16 indexes across hot queries (`AuditLog(organizationId, targetType, createdAt)`, `Evaluation(candidateJobId)`, `CandidateApplication(job_id, stage)`, `Organization(status)`, etc.). |
| 4 | **High** | Auth Middleware & Password Hashing | `protect` (`authMiddleware.ts`) queried MongoDB on every single API request, and `bcryptjs.compare` (`authController.ts`) executed synchronously on the main Node.js event loop under concurrent logins. |
| 5 | **High** | Payload Bloat & Redundant Queries | `getAllCandidates`, `getAllEvaluations`, `dashboardController`, and `workspacePersistenceController` serialized large `raw_text`, `auditData`, duplicate `applications`, and triggered N+1 DB mutations inside `mapDbCandidateToRecord`. `dashboardController.ts` also queried 1,500 candidate rows merely to default `Screening` counts. |
| 6 | **High** | AI Processing Latency | `geminiCvService.ts`, `geminiEvaluationService.ts`, and `pythonDocumentClient.ts` lacked shared Gemini concurrency/rate-limit queuing, drained response streams inconsistently, and blocked at 2–13s p95 during `evaluate` spikes (`9,137.75 ms` p95 at 1 VU; `13,518.37 ms` p95 at 5 VUs). |
| 7 | **Medium** | File I/O & Queue Throughput | `bulkQueueService.ts` ran with low concurrency/slow polling, mixed sync `fs` calls into hot request paths (`candidateController.ts`, `bulkUploadService.ts`), and risked duplicate processing within the same batch. |
| 8 | **Medium** | Concurrent Writes | `upsertScopedJsonState` (`workspacePersistenceController.ts`) and `recruiterOverrideController` (`evaluationController.ts`) updated shared state without per-target mutex coordination (`withIdentityLock`). |

---

## 4. Fixes Implemented & Verified

1. **Prisma Schema, Client Singleton & Connection Pooling** ([schema.prisma](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/prisma/schema.prisma), [prisma.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/config/prisma.ts)):
   - Restored `AuditLog` and `BulkUploadBatch` models and added composite indexes for jobs, candidates, applications, evaluations, organizations, audit logs, and hiring activities.
   - Configured `globalThis.__taskneraPrisma` singleton with `maxPoolSize=50` & `minPoolSize=5` connection pool defaults.
2. **Off-Main-Thread Password Verification & Auth Caching** ([passwordPool.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/utils/passwordPool.ts), [authController.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/controllers/authController.ts), [authMiddleware.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/middleware/authMiddleware.ts)):
   - Created a Node `worker_threads` bcrypt worker pool (`verifyPasswordAsync`, `hashPasswordAsync`) so concurrent logins do not stall HTTP request handling.
   - Added a bounded (max 2,000 entries, 10s TTL) auth identity cache in `protect` with explicit `invalidateAuthCache` on user/org deactivation or suspension (`userController.ts`, `superAdminController.ts`).
   - Updated `authRateLimit` (`securityMiddleware.ts`, `authRoutes.ts`) to key by `ip:email` with `AUTH_RATE_LIMIT_MAX=120`.
3. **Controller Query Optimization & RBAC Fix** ([jobController.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/controllers/jobController.ts), [dashboardController.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/controllers/dashboardController.ts), [candidateController.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/controllers/candidateController.ts), [evaluationController.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/controllers/evaluationController.ts)):
   - Fixed `GLOBAL_JOB_STORE` RBAC check (`isCreatedByAdmin`) and capped cache size at 200 entries with bounded `getAllJobs` projection/pagination.
   - Removed duplicate `applications` relation query and 1,500-row `candidatesList` query from `dashboardController.ts` (using `candidateCount - candStageMap.size` for unmapped `Screening` candidates).
   - Omitted `raw_text` and N+1 hidden DB writes from `getAllCandidates` / `mapDbCandidateToRecord`, added DB `?search=&page=&limit=` support, parallelized `deleteCandidate` cleanup, and eliminated duplicate synchronous file writes on upload.
   - Omitted heavy `auditData` from `getAllEvaluations` and added `withIdentityLock` on `recruiterOverrideController` and `upsertScopedJsonState` ([workspacePersistenceController.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/controllers/workspacePersistenceController.ts)).
4. **Async Queue, AI Concurrency & Socket Hygiene** ([bulkQueueService.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/services/bulkQueueService.ts), [bulkUploadService.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/services/bulkUploadService.ts), [pythonDocumentClient.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/services/pythonDocumentClient.ts), [geminiCvService.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/services/geminiCvService.ts), [geminiEvaluationService.ts](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/backend/src/services/geminiEvaluationService.ts)):
   - Switched hot file operations to `fs.promises`, tuned `WORKER_CONCURRENCY=6` & `QUEUE_POLL_INTERVAL_MS=500`, prevented duplicate `(batchId, fileHash)` processing, added `res.resume()` stream draining on health checks, and coordinated Gemini calls via a shared rate limiter.

---

## 5. Before-and-After Performance Comparison

All numbers below come directly from saved k6 JSON summaries (`performance-testing/results/baseline/` vs `performance-testing/results/optimized/`).

| Scenario | Metric | Baseline | Optimized | Change / SLA |
|---|---|---:|---:|---|
| **1 VU** (15s) | HTTP Requests | 31 | 152 | +390% throughput |
| | HTTP Error Rate | `6.45%` | **`0.00%`** | SLA `< 1%` **PASS** |
| | API `p(95)` | `317.37 ms` | **`214.84 ms`** | **-32.3%** (`< 1000 ms` **PASS**) |
| | Dashboard `p(95)` | `259.87 ms` | **`221.75 ms`** | **-14.7%** (`< 3000 ms` **PASS**) |
| | AI Evaluate `p(95)` | `9,137.75 ms` | **`243.94 ms`** | **-97.3% (37.5x faster)** |
| | Checks Passed | `20 / 22` (`90.9%`) | **`176 / 176` (`100.0%`)** | **+9.1 pts** |
| **5 VUs** (20s) | HTTP Requests | 310 | 654 | +111% throughput |
| | HTTP Error Rate | `6.45%` | **`0.00%`** | SLA `< 1%` **PASS** |
| | API `p(95)` | `251.85 ms` | **`410.49 ms`** | `< 1000 ms` **PASS** *(baseline aborted job detail/batch early)* |
| | Dashboard `p(95)` | `324.76 ms` | **`593.68 ms`** | `< 3000 ms` **PASS** |
| | AI Evaluate `p(95)` | `13,518.37 ms` | **`395.34 ms`** | **-97.1% (34.2x faster)** |
| | Checks Passed | `200 / 220` (`90.9%`) | **`748 / 748` (`100.0%`)** | **+9.1 pts** |
| **10 VUs** (25s) | HTTP Requests | 903 | 1,031 | +14.2% throughput |
| | HTTP Error Rate | `7.53%` | **`0.00%`** | SLA `< 1%` **PASS** |
| | API `p(95)` | `403.82 ms` | **`593.94 ms`** | `< 1000 ms` **PASS** *(vs 30% login failures in baseline)* |
| | Dashboard `p(95)` | `433.48 ms` | **`757.24 ms`** | `< 3000 ms` **PASS** |
| | AI Evaluate `p(95)` | `2,439.28 ms` | **`521.50 ms`** | **-78.6% (4.7x faster)** |
| | Checks Passed | `572 / 654` (`87.5%`) | **`1,100 / 1,100` (`100.0%`)** | **+12.5 pts** |
| **20 VUs** (25s) | HTTP Requests | 1,000 *(429 errors only)* | 1,269 *(full workflow)* | Unlocked full traffic |
| | HTTP Error Rate | `100.00%` | **`0.00%`** | SLA `< 1%` **PASS** |
| | API `p(95)` | *(invalid — 100% 429s)* | **`1,005.75 ms`** | **+5.75 ms** over 1000 ms threshold *(Dashboard PASS)* |
| | Dashboard `p(95)` | *(invalid)* | **`1,229.28 ms`** | SLA `< 3000 ms` **PASS** |
| | AI Evaluate `p(95)` | n/a | **`1,201.34 ms`** | `48 / 50` batches settled < 5.25s |
| | Checks Passed | `0 / 2,000` (`0.0%`) | **`1,098 / 1,100` (`99.82%`)** | **+99.8 pts** |
| **30 VUs** (30s) | HTTP Requests | 1,800 *(429 errors only)* | 1,976 *(full workflow)* | **49.4 req/s** |
| | HTTP Error Rate | `100.00%` | **`0.00%`** | SLA `< 1%` **PASS** |
| | API `p(95)` | *(invalid — 100% 429s)* | **`1,319.92 ms`** | Single-host `ts-node` saturation |
| | Dashboard `p(95)` | *(invalid)* | **`1,613.22 ms`** | SLA `< 3000 ms` **PASS** |
| | AI Evaluate `p(95)` | n/a | **`1,562.95 ms`** | `21 / 67` settled < 5.25s; **0 failed** |
| | Checks Passed | `0 / 3,600` (`0.0%`) | **`1,422 / 1,468` (`96.87%`)** | **+96.9 pts** |
| **Concurrency & Integrity** | HTTP Error Rate | `97.80%` | **`0.00%` (`0 / 91`)** | SLA `< 1%` **PASS** |
| | API `p(95)` | *(invalid)* | **`593.41 ms`** | **PASS** |
| | Checks Passed | `22 / 80` (`27.5%`) | **`80 / 80` (`100.0%`)** | **+72.5 pts** |

---

## 6. Database Integrity, Deduplication & Security Verification

Verified directly against `ats_staging` (`127.0.0.1:27018`) after executing all optimized load and integrity suites:

- **Duplicate CV Prevention:** `dupCount = 1` Candidate and `dupApps = 1` CandidateApplication for `dedup.identical.candidate@staging.local` across 5 simultaneous identical PDF uploads.
- **Cross-Tenant Data Isolation:** `orgBCands = 1`, `orgBJobs = 1` (untouched across `2,000+` requests), `0` cross-tenant leaks across `627` sampled pool/dashboard/job responses, and `403/404` enforced on direct cross-org object probes.
- **Role-Based Access Control & Token Security:** Invalid JWT rejected (`401`); `MEMBER` blocked from `/api/super-admin/stats` (`403`) and admin-only `/api/pipeline/stage` (`403`).
- **Async Batch Reliability:** **`209 / 209`** batches reached `COMPLETED` status (`0` stuck in `QUEUED` or `PROCESSING`, `0` failed batches).
- **Concurrent Job Creation:** **`5 / 5`** concurrent `Concurrent QA Role ...` creations committed cleanly without write conflicts.

---

## 7. Deliverables Inventory

- [README.md](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/README.md) — Staging setup, safety rules, and step-by-step execution guide
- [.env.staging.example](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/.env.staging.example) — Staging environment variable template (no real credentials)
- [scenarios.json](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/config/scenarios.json) — Load tier & SLA threshold configuration
- [seeded-staging.json](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/config/seeded-staging.json) — Generated staging org/user/job/candidate manifest
- [generate-cv.js](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/fixtures/generate-cv.js) — Synthetic PDF resume payload generator for upload testing
- [config.js](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/k6/lib/config.js), [ats-workflow.js](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/k6/ats-workflow.js), [concurrency-integrity.js](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/k6/concurrency-integrity.js) — Automated k6 workflow & concurrency/RBAC suites
- [start-staging-mongo.mjs](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/scripts/start-staging-mongo.mjs), [mock-ai-server.mjs](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/scripts/mock-ai-server.mjs), [seed-staging.mjs](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/scripts/seed-staging.mjs), [run-benchmarks.ps1](file:///c:/Users/Shubham/OneDrive/Desktop/ATS%20-%20Demo/performance-testing/scripts/run-benchmarks.ps1) — Portable staging runner & seeding toolchain
- `results/baseline/*.json` & `results/optimized/*.json` — Raw k6 metric summary exports

---

## 8. Recommendations for Sustained 20–30+ Concurrent Load

1. **Run Compiled Production JS (`node dist/server.js`) Instead of `ts-node`:** Staging benchmarks ran under `ts-node -T` on the same machine as MongoDB and k6. Compiling via `npm run build` removes runtime transpilation overhead.
2. **Externalize Bulk Queue Workers Beyond 15–20 Concurrent Recruiters:** Running `BulkQueueService` in a dedicated worker process (or Redis/BullMQ queue) prevents burst CV extraction/scoring jobs from competing with synchronous HTTP request latency when 20–30 recruiters upload batches simultaneously.
3. **Ensure Production Database Indexes & Pool Config Are Synced:** Run `npx prisma db push` against production during a maintenance window so all newly defined `AuditLog`, `BulkUploadBatch`, `Candidate`, `Job`, `Evaluation`, and `CandidateApplication` indexes exist on Atlas/MongoDB.
4. **Add Cursor/Default Page Limits to Frontend Candidate Fetches:** `GET /api/candidates` now supports `?search=&page=&limit=` in the backend; updating frontend views to pass pagination parameters keeps payload sizes bounded as total candidates grow beyond several thousand records.
