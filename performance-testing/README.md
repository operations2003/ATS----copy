# ATS Performance Audit & Load Testing Suite

Dedicated non-destructive staging performance & concurrency test suite built with **Grafana k6**.

## Safety Rules
- **Never** run these tests against production MongoDB (`tasknera_ats`).
- `scripts/seed-staging.ts` explicitly aborts if `DATABASE_URL` points to an Atlas production database.
- Mock AI staging server (`scripts/mock-ai-server.mjs`) intercepts document parsing & semantic evaluation on `127.0.0.1:8055` so load tests never consume external Gemini quotas.

## Quick Start (Isolated Local Staging)

1. Start the isolated staging MongoDB replica set (`127.0.0.1:27018`):
   ```powershell
   node performance-testing/scripts/start-staging-mongo.mjs
   ```
2. Push Prisma schema to the staging DB (`DATABASE_URL="mongodb://127.0.0.1:27018/ats_staging?replicaSet=rs0"`) and seed 30 recruiters, 5 JDs, and 80 candidates:
   ```powershell
   cd backend
   $env:DATABASE_URL="mongodb://127.0.0.1:27018/ats_staging?replicaSet=rs0"
   npx prisma db push --skip-generate
   node ../performance-testing/scripts/seed-staging.mjs
   ```
3. Start the mock AI document processor (`127.0.0.1:8055`) and staging backend (`127.0.0.1:5050`):
   ```powershell
   node performance-testing/scripts/mock-ai-server.mjs
   ```
4. Run Grafana k6 load scenarios (1, 5, 10, 20, and 30 concurrent users) + data integrity tests:
   ```powershell
   powershell -ExecutionPolicy Bypass -File performance-testing/scripts/run-benchmarks.ps1 -Phase optimized
   ```
   Or invoke a single scenario directly:
   ```powershell
   k6 run -e TARGET_VUS=10 -e TEST_DURATION=35s performance-testing/k6/ats-workflow.js
   k6 run performance-testing/k6/concurrency-integrity.js
   ```
