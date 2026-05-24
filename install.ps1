# Spotify Local API Installer
# Injects server.js (push client) into xpui.spa
# Run standalone-server.js separately with: node standalone-server.js

#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$spotifyApps = Join-Path $env:APPDATA 'Spotify\Apps'
$spaPath     = Join-Path $spotifyApps 'xpui.spa'
$bakPath     = "$spaPath.bak"
$scriptDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverJs    = Join-Path $scriptDir 'server.js'

function Write-Step($msg) { Write-Host "  >> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "  OK $msg" -ForegroundColor Green }
function Write-Fail($msg) { Write-Host "  FAIL $msg" -ForegroundColor Red; Read-Host 'Press Enter to exit'; exit 1 }

Write-Host ''
Write-Host '  Spotify Local API Installer' -ForegroundColor White
Write-Host '  ---------------------------' -ForegroundColor DarkGray
Write-Host ''

if (-not (Test-Path $spaPath))  { Write-Fail "xpui.spa not found at: $spaPath" }
if (-not (Test-Path $serverJs)) { Write-Fail "server.js not found at: $serverJs" }

# Check Node.js is available
try {
    $nodeVersion = node --version 2>$null
    Write-Host "  Node.js: $nodeVersion" -ForegroundColor DarkGray
} catch {
    Write-Host '  WARNING: Node.js not found in PATH.' -ForegroundColor Yellow
    Write-Host '  Install from https://nodejs.org to run the standalone server.' -ForegroundColor Yellow
    Write-Host ''
}

Write-Step 'Stopping Spotify...'
Get-Process -Name 'Spotify' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 800
Write-Ok 'Spotify stopped'

Write-Step 'Backing up xpui.spa...'
if (-not (Test-Path $bakPath)) {
    Copy-Item -Path $spaPath -Destination $bakPath
    Write-Ok "Backup saved to xpui.spa.bak"
} else {
    Write-Ok "Backup already exists -- skipping"
}

Add-Type -Assembly 'System.IO.Compression'
Add-Type -Assembly 'System.IO.Compression.FileSystem'

Write-Step 'Opening xpui.spa...'
$zip = [System.IO.Compression.ZipFile]::Open($spaPath, 'Update')

function Read-ZipEntry($z, $name) {
    $entry = $z.Entries | Where-Object { $_.FullName -eq $name } | Select-Object -First 1
    if (-not $entry) { return $null }
    $sr = New-Object System.IO.StreamReader($entry.Open())
    $content = $sr.ReadToEnd(); $sr.Close(); return $content
}

function Write-ZipEntry($z, $name, $content) {
    $existing = $z.Entries | Where-Object { $_.FullName -eq $name } | Select-Object -First 1
    if ($existing) { $existing.Delete() }
    $entry  = $z.CreateEntry($name, [System.IO.Compression.CompressionLevel]::Optimal)
    $writer = New-Object System.IO.StreamWriter($entry.Open())
    $writer.Write($content); $writer.Close()
}

Write-Step 'Injecting server.js...'
$serverContent = Get-Content -Path $serverJs -Raw -Encoding UTF8
Write-ZipEntry $zip 'spotify-local-api.js' $serverContent
Write-Ok 'spotify-local-api.js added to xpui.spa'

Write-Step 'Patching index.html...'
$indexHtml = Read-ZipEntry $zip 'index.html'
if ($null -eq $indexHtml) { $zip.Dispose(); Write-Fail "index.html not found inside xpui.spa" }

$scriptTag = '<script defer="defer" src="/spotify-local-api.js"></script>'

if ($indexHtml -like '*spotify-local-api.js*') {
    Write-Ok "index.html already patched -- skipping"
} elseif ($indexHtml -like '*</body>*') {
    $indexHtml = $indexHtml -replace '</body>', "$scriptTag`n</body>"
    Write-ZipEntry $zip 'index.html' $indexHtml
    Write-Ok "Script tag injected before </body>"
} else {
    $indexHtml = $indexHtml + "`n$scriptTag"
    Write-ZipEntry $zip 'index.html' $indexHtml
    Write-Ok "Script tag appended"
}

$zip.Dispose()
Write-Ok 'xpui.spa saved'

Write-Host ''
Write-Host '  Done! Next steps:' -ForegroundColor Green
Write-Host ''
Write-Host '  1. Launch Spotify' -ForegroundColor White
Write-Host '  2. In a terminal, run:  node standalone-server.js' -ForegroundColor White
Write-Host '  3. Open index.html in your browser' -ForegroundColor White
Write-Host '  4. The UI will connect automatically once Spotify starts pushing data' -ForegroundColor White
Write-Host ''
Read-Host 'Press Enter to exit'