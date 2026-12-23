# Synthetic test: install.ps1 must fall back to pinned version on GitHub API 403.
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test-install-403-fallback.ps1
# Hermetic: static source checks only (no network, no real API).

$ErrorActionPreference = 'Stop'
$Script = Join-Path $PSScriptRoot 'install.ps1'
if (-not (Test-Path $Script)) { throw "FAIL: missing $Script" }

$src = Get-Content $Script -Raw

# Must define a pinned fallback version.
if ($src -notmatch '\$PinnedVersion\s*=') { throw 'FAIL: install.ps1 missing $PinnedVersion' }
# Default pinned version must be the known-good published release.
if ($src -notmatch "'0\.3\.0'") { throw 'FAIL: default pinned version not 0.3.0' }
# Must detect 403 and fall back.
if ($src -notmatch '403') { throw 'FAIL: install.ps1 missing 403 handling' }
if ($src -notmatch 'rate limited') { throw 'FAIL: install.ps1 missing rate-limit warning' }
if ($src -notmatch 'falling back to pinned version') { throw 'FAIL: install.ps1 missing fallback warning' }
# Must actually apply the fallback.
if ($src -notmatch '\$Version\s*=\s*\$PinnedVersion') { throw 'FAIL: install.ps1 does not assign $PinnedVersion on fallback' }

Write-Host 'OK: install.ps1 has 403 fallback to pinned 0.3.0'
