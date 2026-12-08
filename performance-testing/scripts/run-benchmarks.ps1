param(
  [ValidateSet('baseline', 'optimized')]
  [string]$Phase = 'baseline',
  [string]$BaseUrl = 'http://127.0.0.1:5050/api',
  [string]$K6Path = 'k6'
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$PerfDir = Split-Path -Parent $PSScriptRoot
$ResultsDir = Join-Path $PerfDir "results/$Phase"
New-Item -ItemType Directory -Force -Path $ResultsDir | Out-Null

$tiers = @(
  @{ name = '1_vu'; vus = 1; duration = '15s' },
  @{ name = '5_vus'; vus = 5; duration = '20s' },
  @{ name = '10_vus'; vus = 10; duration = '25s' },
  @{ name = '20_vus'; vus = 20; duration = '25s' },
  @{ name = '30_vus'; vus = 30; duration = '30s' }
)

foreach ($tier in $tiers) {
  $summaryFile = Join-Path $ResultsDir "$($tier.name).json"
  Write-Host "`n=== Running [$Phase] ATS Workflow: $($tier.vus) VUs for $($tier.duration) ==="
  & $K6Path run `
    -e "TARGET_VUS=$($tier.vus)" `
    -e "TEST_DURATION=$($tier.duration)" `
    -e "K6_BASE_URL=$BaseUrl" `
    --summary-export $summaryFile `
    (Join-Path $PerfDir 'k6/ats-workflow.js')
  Write-Host "Exit code for $($tier.name): $LASTEXITCODE"
}

Write-Host "`n=== Running [$Phase] Concurrency & Security Integrity Suite ==="
$integrityFile = Join-Path $ResultsDir 'concurrency_integrity.json'
& $K6Path run `
  -e "K6_BASE_URL=$BaseUrl" `
  --summary-export $integrityFile `
  (Join-Path $PerfDir 'k6/concurrency-integrity.js')
Write-Host "Exit code for concurrency_integrity: $LASTEXITCODE"
