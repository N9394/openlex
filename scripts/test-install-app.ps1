# Tests the desktop app part of install.ps1 against a fake release served
# from this computer (no network, no real release needed). Used by CI on
# Windows. Run it with Windows PowerShell 5.1 (it builds tiny stand-in
# installers/tools with Add-Type); it then runs install.ps1 the way users
# do, in Windows PowerShell 5.1 and, if present, PowerShell 7:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test-install-app.ps1
#
# Checks (fail-closed arm table, task 503518d85529 / f74 F5/F9/F10; each
# arm asserts install.ps1 output and that the fake installer exe did or
# did not run (the exec counter):
#   good (per-file sha256, cosign stub ok) ...... installs, signature message
#   sums (SHA256SUMS only, cosign stub ok) ...... installs, signature message
#   bad (tampered bytes, sha256 of good) ........ stops, installer never runs
#   nobundle (no .bundle) ....................... stops, installer never runs
#   nobundle + OPENLEX_ALLOW_UNVERIFIED=1 ....... installs with a loud warning
#   badbundle (bundle the stub cosign rejects) .. stops
#   good with no usable cosign/gh ............... stops (origin unverifiable)
#   ghgood (gh stub ok) ......................... installs; args carry --signer-workflow pin
#   otherwf (attestation from another workflow) . stops under the gh stub: without
#                                                 the pin gh would accept it
#   userinfo URL (http://127.0.0.1:PORT@host/) .. stops, installer never runs
#   plain http non-loopback URL ................. stops, installer never runs

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$V = '9.9.9'
$File = "OpenLex-$V-windows-x64-setup.exe"
$Script = Join-Path $PSScriptRoot 'install.ps1'
$Work = Join-Path ([IO.Path]::GetTempPath()) ('openlex-apptest-' + [guid]::NewGuid().ToString('N'))
$Port = 8766
$Programs = Join-Path $env:LOCALAPPDATA 'Programs\OpenLex'
$ArgsFile = Join-Path $Programs 'installer-args.txt'
$StubDir = Join-Path $Work 'stubbin'
$ToolLog = Join-Path $Work 'tool.log'
$Pin = 'N9394/openlex/.github/workflows/release.yml'

function Fail([string]$Text) { throw "FAIL: $Text" }
function Expect([bool]$Cond, [string]$Msg) { if (-not $Cond) { Fail $Msg } }

New-Item -ItemType Directory -Force -Path "$Work\good", "$Work\sums", "$Work\bad", "$Work\nobundle", "$Work\badbundle", "$Work\otherwf", $StubDir | Out-Null

# A stand-in for the NSIS installer: records its arguments and "installs"
# itself as OpenLex.exe where the real one goes.
Add-Type -OutputAssembly "$Work\good\$File" -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.IO;
public static class FakeSetup {
  public static int Main(string[] args) {
    string dir = Path.Combine(Path.Combine(Environment.GetEnvironmentVariable("LOCALAPPDATA"), "Programs"), "OpenLex");
    Directory.CreateDirectory(dir);
    File.WriteAllText(Path.Combine(dir, "installer-args.txt"), String.Join(" ", args));
    File.Copy(System.Reflection.Assembly.GetExecutingAssembly().Location, Path.Combine(dir, "OpenLex.exe"), true);
    return 0;
  }
}
'@

# A stand-in for both origin tools: copied to cosign.exe and gh.exe, it
# behaves by the name it runs under and logs every call to $FAKE_TOOL_LOG.
# cosign rejects a bundle containing BAD. gh: auth succeeds only when
# FAKE_GH_AUTH=1; attestation verify accepts an OTHER-workflow attestation
# only when no --signer-workflow pin is passed (that acceptance is the F9
# bypass this test pins shut).
Add-Type -OutputAssembly "$Work\FakeTool.exe" -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.IO;
public static class FakeTool {
  public static int Main(string[] args) {
    string log = Environment.GetEnvironmentVariable("FAKE_TOOL_LOG");
    string name = Path.GetFileNameWithoutExtension(System.Reflection.Assembly.GetExecutingAssembly().Location);
    if (!String.IsNullOrEmpty(log)) { try { File.AppendAllText(log, name + " " + String.Join(" ", args) + "\n"); } catch { } }
    if (name == "gh") {
      if (args.Length > 0 && args[0] == "auth") return Environment.GetEnvironmentVariable("FAKE_GH_AUTH") == "1" ? 0 : 1;
      if (args.Length > 1 && args[0] == "attestation") {
        string pin = null; string file = null;
        for (int i = 0; i < args.Length; i++) {
          if (args[i] == "--signer-workflow" && i + 1 < args.Length) pin = args[i + 1];
          if (file == null && i >= 2 && !args[i].StartsWith("-")) file = args[i];
        }
        if (file != null && File.Exists(file + ".bundle") && File.ReadAllText(file + ".bundle").Contains("OTHER")) return pin == null ? 0 : 1;
        return 0;
      }
      return 0;
    }
    string bundle = null;
    for (int i = 0; i < args.Length; i++) { if (args[i] == "--bundle" && i + 1 < args.Length) bundle = args[i + 1]; }
    if (bundle != null && File.Exists(bundle) && File.ReadAllText(bundle).Contains("BAD")) return 1;
    return 0;
  }
}
'@

function Write-Sum([string]$Dir, [string]$Name, [string]$Target) {
  $h = (Get-FileHash -LiteralPath (Join-Path $Dir $Name) -Algorithm SHA256).Hash.ToLowerInvariant()
  Add-Content -LiteralPath $Target -Value "$h  $Name" -Encoding ASCII
}
function Write-Bundle([string]$Dir, [string]$Text) {
  Set-Content -LiteralPath (Join-Path $Dir "$File.bundle") -Value $Text -Encoding ASCII
}
Write-Sum "$Work\good" $File "$Work\good\$File.sha256"
Write-Bundle "$Work\good" 'GOOD bundle'
Copy-Item "$Work\good\$File" "$Work\sums\$File"
Copy-Item "$Work\good\$File.bundle" "$Work\sums\$File.bundle"
Write-Sum "$Work\sums" $File "$Work\sums\SHA256SUMS"
Copy-Item "$Work\good\$File" "$Work\bad\$File"
Add-Content -LiteralPath "$Work\bad\$File" -Value 'tampered' -Encoding ASCII
Copy-Item "$Work\good\$File.sha256" "$Work\bad\$File.sha256"
Copy-Item "$Work\good\$File.bundle" "$Work\bad\$File.bundle"
Copy-Item "$Work\good\$File" "$Work\nobundle\$File"
Copy-Item "$Work\good\$File.sha256" "$Work\nobundle\$File.sha256"
Copy-Item "$Work\good\$File" "$Work\badbundle\$File"
Copy-Item "$Work\good\$File.sha256" "$Work\badbundle\$File.sha256"
Write-Bundle "$Work\badbundle" 'BAD bundle'
Copy-Item "$Work\good\$File" "$Work\otherwf\$File"
Copy-Item "$Work\good\$File.sha256" "$Work\otherwf\$File.sha256"
Write-Bundle "$Work\otherwf" 'OTHER-WORKFLOW attestation'

$Python = (Get-Command python -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $Python) { Fail 'python is needed for the local web server' }
$Server = Start-Process -FilePath $Python -ArgumentList @('-m', 'http.server', "$Port", '--bind', '127.0.0.1', '--directory', $Work) -PassThru -WindowStyle Hidden
try {
  $up = $false
  for ($i = 0; $i -lt 50 -and -not $up; $i++) {
    try { Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/" | Out-Null; $up = $true } catch { Start-Sleep -Milliseconds 200 }
  }
  if (-not $up) { Fail 'the local web server did not start' }

  # Stubs for one run: cosign mode = cosign stub + gh stub that is not
  # logged in; gh mode = gh stub logged in, no cosign; none mode = gh stub
  # not logged in and no cosign (the stub dir shadows any real gh).
  function Set-Stubs([string]$Mode) {
    Remove-Item -LiteralPath $StubDir -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $StubDir | Out-Null
    if ($Mode -eq 'cosign') {
      Copy-Item "$Work\FakeTool.exe" (Join-Path $StubDir 'cosign.exe')
      Copy-Item "$Work\FakeTool.exe" (Join-Path $StubDir 'gh.exe')
      $env:FAKE_GH_AUTH = '0'
    } elseif ($Mode -eq 'gh') {
      Copy-Item "$Work\FakeTool.exe" (Join-Path $StubDir 'gh.exe')
      $env:FAKE_GH_AUTH = '1'
    } else {
      Copy-Item "$Work\FakeTool.exe" (Join-Path $StubDir 'gh.exe')
      $env:FAKE_GH_AUTH = '0'
    }
  }

  # Runs install.ps1 in a fresh shell, as users do. $How: 'env' (piped
  # into Invoke-Expression with $env:OPENLEX_APP=1) or 'switch' (-App).
  # $Mode: stub set (cosign|gh|none). $Url overrides the release URL.
  # $Allow: also set OPENLEX_ALLOW_UNVERIFIED=1.
  function Invoke-Install([string]$Shell, [string]$Dir, [string]$How, [string]$Mode = 'cosign', [string]$Url = '', [bool]$Allow = $false) {
    Set-Stubs $Mode
    if (Test-Path -LiteralPath $ToolLog) { Remove-Item -LiteralPath $ToolLog -Force }
    $oldPath = $env:Path
    try {
      $env:Path = "$StubDir;$oldPath"
      $env:FAKE_TOOL_LOG = $ToolLog
      $env:OPENLEX_VERSION = $V
      $env:OPENLEX_RELEASE_URL = if ($Url) { $Url } else { "http://127.0.0.1:$Port/$Dir" }
      if ($Allow) { $env:OPENLEX_ALLOW_UNVERIFIED = '1' } else { Remove-Item Env:OPENLEX_ALLOW_UNVERIFIED -ErrorAction SilentlyContinue }
      if ($How -eq 'env') {
        $env:OPENLEX_APP = '1'
        $cmd = "Get-Content -LiteralPath '$Script' -Raw | Invoke-Expression"
      } else {
        Remove-Item Env:OPENLEX_APP -ErrorAction SilentlyContinue
        $cmd = "& ([scriptblock]::Create((Get-Content -LiteralPath '$Script' -Raw))) -App"
      }
      $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      try { $out = & $Shell -NoProfile -ExecutionPolicy Bypass -Command $cmd 2>&1 | Out-String } finally { $ErrorActionPreference = $old }
      Write-Host $out
      return $out
    } finally {
      $env:Path = $oldPath
      Remove-Item Env:FAKE_TOOL_LOG, Env:FAKE_GH_AUTH, Env:OPENLEX_ALLOW_UNVERIFIED, Env:OPENLEX_APP -ErrorAction SilentlyContinue
    }
  }

  function Reset-Programs { Remove-Item -LiteralPath $Programs -Recurse -Force -ErrorAction SilentlyContinue }
  function ToolLogText { if (Test-Path -LiteralPath $ToolLog) { Get-Content -LiteralPath $ToolLog -Raw } else { '' } }

  $Shells = @('powershell')
  if (Get-Command pwsh -ErrorAction SilentlyContinue) { $Shells += 'pwsh' }
  foreach ($Shell in $Shells) {
    foreach ($Case in @(@('good', 'env'), @('sums', 'switch'))) {
      Write-Host "== $Shell, release '$($Case[0])', options via $($Case[1]) (cosign stub)"
      Reset-Programs
      $out = Invoke-Install $Shell $Case[0] $Case[1]
      Expect ($out -match 'sha256 matches') "$Shell/$($Case[0]): no checksum message"
      Expect ($out -match 'signature \(cosign\)') "$Shell/$($Case[0]): no cosign signature message"
      Expect (Test-Path -LiteralPath $ArgsFile) "$Shell/$($Case[0]): the installer did not run"
      $a = (Get-Content -LiteralPath $ArgsFile -Raw).Trim()
      Expect ($a -eq '/S /currentuser') "$Shell/$($Case[0]): installer arguments were '$a'"
      Expect ($out -match [regex]::Escape("$Programs\OpenLex.exe")) "$Shell/$($Case[0]): the install place was not shown"
    }

    Write-Host "== $Shell, checksum mismatch must stop before the installer runs"
    Reset-Programs
    $out = Invoke-Install $Shell 'bad' 'env'
    Expect ($out -match 'checksum mismatch') "$Shell/bad: no mismatch message"
    Expect ((ToolLogText) -eq '') "$Shell/bad: an origin tool ran despite the checksum mismatch"
    Expect (-not (Test-Path -LiteralPath $ArgsFile)) "$Shell/bad: the installer ran despite a checksum mismatch"

    Write-Host "== $Shell, missing .bundle must stop"
    Reset-Programs
    $out = Invoke-Install $Shell 'nobundle' 'env'
    Expect ($out -match 'no signature bundle') "$Shell/nobundle: no missing-bundle message"
    Expect (-not (Test-Path -LiteralPath $ArgsFile)) "$Shell/nobundle: the installer ran without a bundle"

    Write-Host "== $Shell, missing .bundle with the explicit opt-in installs loudly"
    Reset-Programs
    $out = Invoke-Install $Shell 'nobundle' 'env' 'cosign' '' $true
    Expect ($out -match 'WITHOUT origin verification') "$Shell/nobundle-allow: no loud unverified warning"
    Expect (Test-Path -LiteralPath $ArgsFile) "$Shell/nobundle-allow: the opt-in install did not run the installer"

    Write-Host "== $Shell, a bundle the signature check rejects must stop"
    Reset-Programs
    $out = Invoke-Install $Shell 'badbundle' 'env'
    Expect ($out -match 'signature does not match') "$Shell/badbundle: no signature-mismatch message"
    Expect (-not (Test-Path -LiteralPath $ArgsFile)) "$Shell/badbundle: the installer ran despite a bad signature"

    Write-Host "== $Shell, bundle present but no usable cosign/gh must stop"
    Reset-Programs
    $out = Invoke-Install $Shell 'good' 'env' 'none'
    Expect ($out -match 'could not be verified') "$Shell/good-none: no unverifiable-origin message"
    Expect (-not (Test-Path -LiteralPath $ArgsFile)) "$Shell/good-none: the installer ran with origin unverifiable"

    Write-Host "== $Shell, gh attestation installs and pins the signer workflow"
    Reset-Programs
    $out = Invoke-Install $Shell 'good' 'env' 'gh'
    Expect ($out -match 'attestation \(gh\)') "$Shell/good-gh: no gh attestation message"
    Expect ((ToolLogText) -match [regex]::Escape("--signer-workflow $Pin")) "$Shell/good-gh: gh was not pinned to the release workflow"
    Expect (Test-Path -LiteralPath $ArgsFile) "$Shell/good-gh: the installer did not run"

    Write-Host "== $Shell, an attestation from another workflow must stop"
    Reset-Programs
    $out = Invoke-Install $Shell 'otherwf' 'env' 'gh'
    Expect ($out -match 'attestation does not match') "$Shell/otherwf: no attestation-mismatch message"
    Expect (-not (Test-Path -LiteralPath $ArgsFile)) "$Shell/otherwf: the installer ran on another workflow's attestation"

    Write-Host "== $Shell, userinfo-form loopback URL must stop"
    Reset-Programs
    $out = Invoke-Install $Shell 'good' 'env' 'cosign' "http://127.0.0.1:$Port@127.0.0.1:$Port/good"
    Expect ($out -match 'must not contain credentials') "$Shell/userinfo: no userinfo message"
    Expect (-not (Test-Path -LiteralPath $ArgsFile)) "$Shell/userinfo: the installer ran from a userinfo-form URL"

    Write-Host "== $Shell, plain http to a non-loopback host must stop"
    Reset-Programs
    $out = Invoke-Install $Shell 'good' 'env' 'cosign' 'http://mirror.example.invalid/release'
    Expect ($out -match 'must use https') "$Shell/plain-http: no https-required message"
    Expect (-not (Test-Path -LiteralPath $ArgsFile)) "$Shell/plain-http: the installer ran over plain http"
  }
  Write-Host 'OK: install.ps1 desktop app'
} finally {
  Stop-Process -Id $Server.Id -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $Programs -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item Env:OPENLEX_APP, Env:OPENLEX_VERSION, Env:OPENLEX_RELEASE_URL -ErrorAction SilentlyContinue
}
