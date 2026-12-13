# JARVIS — Windows launcher (the equivalent of start.sh).
# Run from a normal PowerShell window:  .\start.ps1
Set-Location $PSScriptRoot

# claude and python were installed per-user; make sure this process can find them
$env:Path = "$env:USERPROFILE\.local\bin;$env:LOCALAPPDATA\Programs\Python\Python312;$env:ProgramFiles\nodejs;" + $env:Path
$env:PYTHONUTF8 = "1"

# never inherit a parent Claude session or API-key auth — use your claude.ai login
foreach ($v in 'CLAUDECODE','CLAUDE_CODE_SESSION_ID','CLAUDE_CODE_ENTRYPOINT','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY') {
  Remove-Item "Env:$v" -ErrorAction SilentlyContinue
}

$port = $env:JARVIS_PORT
if (-not $port -and (Test-Path .env)) {
  $port = (Select-String -Path .env -Pattern '^JARVIS_PORT=(\d+)' | Select-Object -First 1).Matches.Groups[1].Value
}
if (-not $port) { $port = 8730 }
if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
  Write-Error "Port $port is already in use. Stop that process, or set JARVIS_PORT in .env."
  exit 1
}
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { Write-Warning "claude CLI not found on PATH." }

# Browser tool (Playwright MCP) as a long-running local server, so JARVIS's Chrome
# window stays open between questions. Claude connects to it at localhost:8931.
$bport = 8931
if (-not (Get-NetTCPConnection -LocalPort $bport -State Listen -ErrorAction SilentlyContinue)) {
  $bprofile = Join-Path $PSScriptRoot 'browser-profile'
  Start-Process -WindowStyle Hidden -FilePath cmd.exe -WorkingDirectory $env:USERPROFILE -ArgumentList @(
    '/c', 'npx', '-y', '@playwright/mcp@latest', '--browser', 'chrome', '--port', "$bport",
    '--shared-browser-context', '--user-data-dir', "`"$bprofile`"")
  for ($i = 0; $i -lt 40 -and -not (Get-NetTCPConnection -LocalPort $bport -State Listen -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
  if (Get-NetTCPConnection -LocalPort $bport -State Listen -ErrorAction SilentlyContinue) { "  browser tool  ready on :$bport" } else { Write-Warning "Browser tool did not start on port $bport." }
}

# Open JARVIS as its own Chrome app window (own profile). Autoplay is allowed
# there, so the clap detector and his voice work right away without a click
# into the page first. The mic permission is asked once and remembered.
if ($env:JARVIS_OPEN -ne '0') {
  $chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
              "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
              "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($chrome) {
    $env:JARVIS_OPEN = '0'                       # server.py: don't also open a normal tab
    $hud = Join-Path $PSScriptRoot 'hud-profile'
    Start-Job -ArgumentList $chrome, $hud, $port -ScriptBlock {
      param($c, $h, $p)
      for ($i = 0; $i -lt 80; $i++) { if (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) { break }; Start-Sleep -Milliseconds 250 }
      Start-Process $c -ArgumentList "--app=http://localhost:$p", "--user-data-dir=`"$h`"",
        '--autoplay-policy=no-user-gesture-required', '--window-size=1000,900', '--no-first-run', '--no-default-browser-check'
    } | Out-Null
  }
}

python server.py
