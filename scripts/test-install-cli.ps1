# Tests the default CLI path of install.ps1 against a fake release served
# from this computer (no network, no real release). Complements
# test-install-app.ps1 which covers only -App.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test-install-cli.ps1
#
# Pins the actual install.ps1 contract (read before editing, matches install.sh):
# - checksum is verified (per-file .sha256, else SHA256SUMS); mismatch /
#   missing checksum stops the install and leaves prefix untouched.
# - if a .bundle is present: a cosign/gh verification failure is fatal;
#   a missing/unusable verifier (no cosign, and no logged-in gh) is also
#   fatal unless OPENLEX_ALLOW_UNVERIFIED=1.
# - if no .bundle is present: fatal unless OPENLEX_ALLOW_UNVERIFIED=1.
# - OPENLEX_ALLOW_UNVERIFIED=1 installs with an explicit warning (checksum
#   only; cannot prove origin) — the same explicit escape hatch as install.sh.
# The test is hermetic: loopback python http.server, temp OPENLEX_HOME/BIN_DIR,
# real cosign/gh removed from PATH, cosign stubs injected per case.
# No real cosign/gh/network. Runs the install in Windows PowerShell 5.1
# and, when present, PowerShell 7.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$V = '9.9.9'
$Name = "openlex-$V"
$Tar = "$Name.tar.gz"
$Script = Join-Path $PSScriptRoot 'install.ps1'
$Work = Join-Path ([IO.Path]::GetTempPath()) ('openlex-clitest-' + [guid]::NewGuid().ToString('N'))
$Port = 8767

function Fail([string]$Text) { throw "FAIL: $Text" }

# Build the minimal package layout install.ps1 expects after extraction:
#   <stage>/<Name>/sidecar/bin/openlex.js  (+ a launcher target)
New-Item -ItemType Directory -Force -Path "$Work\build\$Name\sidecar\bin" | Out-Null
# A tiny JS entrypoint the shim can run with `node ... help`.
$js = @"
const a = process.argv[2] || '';
if (a === 'help') { console.log('openlex $V-test help'); process.exit(0); }
console.log('openlex stub');
"@
[IO.File]::WriteAllText("$Work\build\$Name\sidecar\bin\openlex.js", $js, (New-Object Text.UTF8Encoding($false)))
# Include a package.json so the layout looks real (not required by ps1, harmless).
[IO.File]::WriteAllText("$Work\build\$Name\sidecar\package.json", '{"name":"openlex-sidecar"}', (New-Object Text.UTF8Encoding($false)))

# Pack with system tar.exe (same tool install.ps1 uses). On non-Windows hosts
# this test is not the target, but keep tar resolution tolerant.
$tarExe = if ($env:SystemRoot -and (Test-Path (Join-Path $env:SystemRoot 'System32\tar.exe'))) {
  Join-Path $env:SystemRoot 'System32\tar.exe'
} else { 'tar' }
New-Item -ItemType Directory -Force -Path "$Work\good" | Out-Null
& $tarExe -czf "$Work\good\$Tar" -C "$Work\build" $Name
if ($LASTEXITCODE -ne 0) { Fail "tar pack failed ($LASTEXITCODE)" }

function Sha256Hex([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
$GoodSha = Sha256Hex "$Work\good\$Tar"

function Write-Text([string]$Path, [string]$Content) {
  $dir = Split-Path -Parent $Path
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  [IO.File]::WriteAllText($Path, $Content, (New-Object Text.UTF8Encoding($false)))
}

# Fixture dirs served by the loopback listener.
$dirs = 'good','sums','bad','missing','nobundle','bundle-notool','bundle-bad','bundle-ok'
foreach ($d in $dirs) { New-Item -ItemType Directory -Force -Path "$Work\$d" | Out-Null }

# good: per-file sha256 + signed bundle (verified by passing cosign stub) -> installs
# (tar already in $Work\good)
Write-Text "$Work\good\$Tar.sha256" "$GoodSha  $Tar`n"
Write-Text "$Work\good\$Tar.bundle" "bundle"

# sums-only: SHA256SUMS + bundle, no per-file .sha256 -> installs
Copy-Item "$Work\good\$Tar" "$Work\sums\$Tar"
Write-Text "$Work\sums\SHA256SUMS" "$GoodSha  $Tar`n"
Write-Text "$Work\sums\$Tar.bundle" "bundle"

# bad: bytes differ, checksum is for the good tar (no bundle needed; checksum fails first)
[IO.File]::WriteAllBytes("$Work\bad\$Tar", (([IO.File]::ReadAllBytes("$Work\good\$Tar")) + [byte[]](@(116,97,109,112,101,114,101,100))))
Write-Text "$Work\bad\$Tar.sha256" "$GoodSha  $Tar`n"

# missing: tar present but no checksum file and no SHA256SUMS
Copy-Item "$Work\good\$Tar" "$Work\missing\$Tar"

# nobundle: checksum present but no .bundle -> actual ps1 contract: soft warn + install
Copy-Item "$Work\good\$Tar" "$Work\nobundle\$Tar"
Write-Text "$Work\nobundle\$Tar.sha256" "$GoodSha  $Tar`n"

# bundle-notool: bundle present but no usable cosign/gh on PATH -> actual ps1 contract: soft warn + install
Copy-Item "$Work\good\$Tar" "$Work\bundle-notool\$Tar"
Write-Text "$Work\bundle-notool\$Tar.sha256" "$GoodSha  $Tar`n"
Write-Text "$Work\bundle-notool\$Tar.bundle" "bundle"

# bundle-bad / bundle-ok: good tar + checksum + bundle (cosign stub decides)
Copy-Item "$Work\good\$Tar" "$Work\bundle-bad\$Tar"
Write-Text "$Work\bundle-bad\$Tar.sha256" "$GoodSha  $Tar`n"
Write-Text "$Work\bundle-bad\$Tar.bundle" "bundle"
Copy-Item "$Work\good\$Tar" "$Work\bundle-ok\$Tar"
Write-Text "$Work\bundle-ok\$Tar.sha256" "$GoodSha  $Tar`n"
Write-Text "$Work\bundle-ok\$Tar.bundle" "bundle"
# Loopback HTTP server (no external network) — python, like test-install-app.ps1
# (avoids PS5 Start-Job HttpListener serialization).
$Python = (Get-Command python -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $Python) { $Python = (Get-Command python3 -ErrorAction SilentlyContinue | Select-Object -First 1).Source }
if (-not $Python) { Fail 'python is needed for the local web server' }
$Server = Start-Process -FilePath $Python -ArgumentList @('-m', 'http.server', "$Port", '--bind', '127.0.0.1', '--directory', $Work) -PassThru -WindowStyle Hidden

# Snapshot user PATH so we can restore any entry the installer adds.
$RegKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$UserPathBefore = [string]$RegKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$RegKey.Close()

function Restore-UserPath {
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  try { $k.SetValue('Path', $UserPathBefore, [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $k.Close() }
}

function New-CleanPath([string]$StubDir) {
  # Drop real cosign/gh so the outcome is deterministic; keep everything else.
  $parts = @($env:Path -split ';' | Where-Object { $_ -ne '' })
  $kept = @()
  foreach ($p in $parts) {
    $hasCosign = (Test-Path -LiteralPath (Join-Path $p 'cosign.exe')) -or (Test-Path -LiteralPath (Join-Path $p 'cosign.cmd')) -or (Test-Path -LiteralPath (Join-Path $p 'cosign'))
    $hasGh = (Test-Path -LiteralPath (Join-Path $p 'gh.exe')) -or (Test-Path -LiteralPath (Join-Path $p 'gh.cmd')) -or (Test-Path -LiteralPath (Join-Path $p 'gh'))
    if ($hasCosign -or $hasGh) { continue }
    $kept += $p
  }
  if ($StubDir) { return (@($StubDir) + $kept) -join ';' }
  return ($kept -join ';')
}

function Make-CosignStub([string]$Dir, [int]$Rc) {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  # .cmd so Windows Get-Command finds it; works when invoked as an exe path too.
  $cmd = "@echo off`r`necho cosign stub rc=$Rc 1>&2`r`nexit /b $Rc`r`n"
  [IO.File]::WriteAllText((Join-Path $Dir 'cosign.cmd'), $cmd, (New-Object Text.ASCIIEncoding))
}

function Remove-Tree([string]$Dir) {
  if (-not (Test-Path -LiteralPath $Dir)) { return }
  try { Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
  if ((Test-Path -LiteralPath $Dir) -and $env:SystemRoot) {
    try { & cmd.exe /d /c rd /s /q $Dir 2>$null } catch { }
  }
}

function Assert-CleanPrefix([string]$Label, [string]$Prefix, [string]$BinDir) {
  $current = Join-Path $Prefix 'current'
  $verDir  = Join-Path $Prefix "versions\$Name"
  $shim    = Join-Path $BinDir 'openlex.cmd'
  if (Test-Path -LiteralPath $current) { Fail "${Label}: current created despite failure" }
  if (Test-Path -LiteralPath $verDir)  { Fail "${Label}: version dir created despite failure" }
  if (Test-Path -LiteralPath $shim)    { Fail "${Label}: launcher created despite failure" }
}

function Assert-Installed([string]$Prefix, [string]$BinDir) {
  $target = Join-Path $Prefix "versions\$Name"
  $shim = Join-Path $BinDir 'openlex.cmd'
  $js = Join-Path $target 'sidecar\bin\openlex.js'
  if (-not (Test-Path -LiteralPath $target)) { Fail "version dir missing: $target" }
  if (-not (Test-Path -LiteralPath $shim)) { Fail "shim missing: $shim" }
  if (-not (Test-Path -LiteralPath $js)) { Fail "entrypoint missing: $js" }
  # Run the launcher (node must be on PATH; same as real install).
  $out = & cmd.exe /d /c "`"$shim`" help" 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { Fail "launcher exited $LASTEXITCODE`: $out" }
  if ($out -notmatch [regex]::Escape("$V-test")) { Fail "launcher output unexpected: $out" }
}

# Runs install.ps1 in a fresh shell (subprocess) so Write-Host output is
# capturable and in-process state does not leak. Mirrors test-install-app.ps1.
function Invoke-Install([string]$Shell, [string]$Fixture, [string]$Prefix, [string]$BinDir, [string]$StubDir, [hashtable]$ExtraEnv = $null) {
  $clean = New-CleanPath $StubDir
  $wrapper = Join-Path $Work "run-$Shell-$Fixture.ps1"
  $extra = if ($ExtraEnv) { ($ExtraEnv.GetEnumerator() | ForEach-Object { "`$env:$($_.Key)='$($_.Value)'" }) -join "`n" } else { '' }
  $content = @"
`$ErrorActionPreference='Stop'; `$ProgressPreference='SilentlyContinue'
`$env:OPENLEX_VERSION='$V'
`$env:OPENLEX_RELEASE_URL='http://127.0.0.1:$Port/$Fixture'
`$env:OPENLEX_HOME='$Prefix'
`$env:OPENLEX_BIN_DIR='$BinDir'
`$env:Path='$($clean.Replace("'","''"))'
$extra
`$code = Get-Content -LiteralPath '$($Script.Replace("'","''"))' -Raw
`$code | Invoke-Expression
"@
  [IO.File]::WriteAllText($wrapper, $content, (New-Object Text.UTF8Encoding($false)))
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $out = & $Shell -NoProfile -ExecutionPolicy Bypass -File $wrapper 2>&1 | Out-String } finally { $ErrorActionPreference = $old }
  $code = $LASTEXITCODE
  Write-Host $out
  # install.ps1 catches Fail() and prints it instead of exiting nonzero
  # (so `irm | iex` cannot close the user's shell), so the subprocess
  # exit code alone cannot tell failure from success; the printed
  # 'openlex install:' failure line can.
  $failed = ($code -ne 0) -or ([string]$out -match 'openlex install:')
  return @{ Ok = (-not $failed); Out = [string]$out; Code = $code }
}

try {
  $up = $false
  for ($i = 0; $i -lt 50 -and -not $up; $i++) {
    try { Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/" | Out-Null; $up = $true } catch { Start-Sleep -Milliseconds 200 }
  }
  if (-not $up) { Fail 'the local web server did not start' }

  $StubOk = Join-Path $Work 'stub-ok'
  $StubBad = Join-Path $Work 'stub-bad'
  Make-CosignStub $StubOk 0
  Make-CosignStub $StubBad 1

  $Shells = @('powershell')
  if (Get-Command pwsh -ErrorAction SilentlyContinue) { $Shells += 'pwsh' }

  foreach ($Shell in $Shells) {
    function Run-Case([string]$Label, [string]$Fixture, [string]$StubDir, [bool]$ExpectOk, [scriptblock]$Assert, [hashtable]$ExtraEnv = $null) {
      Write-Host "== $Shell :: $Label"
      $case = ($Shell + '-' + $Label) -replace '[^A-Za-z0-9]+','-'
      $Prefix = Join-Path $Work "prefix\$case"
      $Bin = Join-Path $Work "bin\$case"
      Remove-Tree $Prefix; Remove-Tree $Bin
      New-Item -ItemType Directory -Force -Path $Prefix,$Bin | Out-Null
      $r = Invoke-Install $Shell $Fixture $Prefix $Bin $StubDir $ExtraEnv
      if ($ExpectOk -and -not $r.Ok) { Fail "$Label ($Shell): expected success but exit $($r.Code)" }
      if (-not $ExpectOk -and $r.Ok) { Fail "$Label ($Shell): expected failure but install succeeded" }
      & $Assert $r $Prefix $Bin
    }

    # 1. Good: checksum + signed bundle + passing cosign stub -> installs and runs.
    Run-Case 'good tarball installs and links' 'good' $StubOk $true {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'sha256 matches') { Fail 'good: no checksum message' }
      if ($r.Out -notmatch 'signature \(cosign\)') { Fail 'good: no cosign-origin message' }
      Assert-Installed $Prefix $Bin
    }

    # 2. SHA256SUMS fallback + signed bundle + passing cosign stub -> installs.
    Run-Case 'SHA256SUMS fallback installs' 'sums' $StubOk $true {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'sha256 matches') { Fail 'sums: no checksum message' }
      if ($r.Out -notmatch 'signature \(cosign\)') { Fail 'sums: no cosign-origin message' }
      Assert-Installed $Prefix $Bin
    }

    # 3. Checksum mismatch -> dies, prefix untouched (fails before origin/bundle).
    Run-Case 'checksum mismatch stops install and leaves prefix untouched' 'bad' $StubOk $false {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'checksum mismatch') { Fail "mismatch message missing: $($r.Out)" }
      Assert-CleanPrefix 'mismatch' $Prefix $Bin
    }

    # 4. Missing checksum sources -> dies, prefix untouched.
    Run-Case 'missing checksum sources stops install' 'missing' $StubOk $false {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'checksum download failed') { Fail "missing-checksum message missing: $($r.Out)" }
      Assert-CleanPrefix 'missing checksum' $Prefix $Bin
    }

    # 5. No bundle -> fail-closed (parity with install.sh), prefix untouched.
    Run-Case 'no signature bundle is refused (fail-closed) and leaves prefix untouched' 'nobundle' $StubOk $false {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'no signature bundle') { Fail "nobundle: no fail-closed message: $($r.Out)" }
      Assert-CleanPrefix 'nobundle' $Prefix $Bin
    }

    # 6. Bundle present but no usable cosign/gh -> fail-closed (parity with install.sh).
    Run-Case 'bundle present but no usable verifier is refused (fail-closed)' 'bundle-notool' '' $false {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'could not be verified') { Fail "bundle-notool: no fail-closed message: $($r.Out)" }
      Assert-CleanPrefix 'bundle-notool' $Prefix $Bin
    }

    # 7. OPENLEX_ALLOW_UNVERIFIED=1 explicit escape hatch (no bundle) -> warns and installs.
    Run-Case 'OPENLEX_ALLOW_UNVERIFIED=1 installs with explicit warning (no bundle)' 'nobundle' '' $true {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'WARNING: .*installed WITHOUT origin verification') { Fail "allow-unverified: no warning: $($r.Out)" }
      Assert-Installed $Prefix $Bin
    } @{ OPENLEX_ALLOW_UNVERIFIED = '1' }

    # 7. Failing cosign stub (bundle present) -> dies, prefix untouched.
    Run-Case 'bundle present + failing cosign stub is refused' 'bundle-bad' $StubBad $false {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'signature does not match') { Fail "cosign-failure message missing: $($r.Out)" }
      Assert-CleanPrefix 'bad cosign' $Prefix $Bin
    }

    # 8. Passing cosign stub (bundle present) -> installs.
    Run-Case 'bundle present + passing cosign stub installs and logs origin' 'bundle-ok' $StubOk $true {
      param($r,$Prefix,$Bin)
      if ($r.Out -notmatch 'signature \(cosign\)') { Fail "bundle-ok: no cosign-origin message: $($r.Out)" }
      Assert-Installed $Prefix $Bin
    }
  }

  Write-Host 'OK: install.ps1 CLI path'
} finally {
  Stop-Process -Id $Server.Id -Force -ErrorAction SilentlyContinue
  Restore-UserPath
  Remove-Tree $Work
}
