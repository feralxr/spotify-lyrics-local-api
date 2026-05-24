# Spotify Local API Uninstaller

#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$spotifyApps = Join-Path $env:APPDATA 'Spotify\Apps'
$spaPath     = Join-Path $spotifyApps 'xpui.spa'
$bakPath     = "$spaPath.bak"

function Write-Step($msg) { Write-Host "  >> $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "  OK $msg" -ForegroundColor Green }
function Write-Fail($msg) { Write-Host "  FAIL $msg" -ForegroundColor Red; Read-Host 'Press Enter to exit'; exit 1 }

Write-Host ''
Write-Host '  Spotify Local API Uninstaller' -ForegroundColor White
Write-Host '  -----------------------------' -ForegroundColor DarkGray
Write-Host ''

if (-not (Test-Path $bakPath)) {
    # No backup — try to just remove the entry from the zip
    if (Test-Path $spaPath) {
        Write-Step 'No backup found -- removing script tag from xpui.spa directly...'
        Get-Process -Name 'Spotify' -ErrorAction SilentlyContinue | Stop-Process -Force
        Start-Sleep -Milliseconds 600

        Add-Type -Assembly 'System.IO.Compression'
        Add-Type -Assembly 'System.IO.Compression.FileSystem'
        $zip = [System.IO.Compression.ZipFile]::Open($spaPath, 'Update')

        # Remove server.js entry
        $entry = $zip.Entries | Where-Object { $_.FullName -eq 'spotify-local-api.js' } | Select-Object -First 1
        if ($entry) { $entry.Delete(); Write-Ok "Removed spotify-local-api.js" }

        # Remove script tag from index.html
        $idxEntry = $zip.Entries | Where-Object { $_.FullName -eq 'index.html' } | Select-Object -First 1
        if ($idxEntry) {
            $sr = New-Object System.IO.StreamReader($idxEntry.Open())
            $html = $sr.ReadToEnd(); $sr.Close()
            $html = $html -replace '<script defer="defer" src="/spotify-local-api.js"></script>\n?', ''
            $idxEntry.Delete()
            $newEntry = $zip.CreateEntry('index.html', [System.IO.Compression.CompressionLevel]::Optimal)
            $sw = New-Object System.IO.StreamWriter($newEntry.Open())
            $sw.Write($html); $sw.Close()
            Write-Ok "Removed script tag from index.html"
        }
        $zip.Dispose()
    } else {
        Write-Fail "Neither backup nor xpui.spa found"
    }
} else {
    Write-Step 'Stopping Spotify...'
    Get-Process -Name 'Spotify' -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Milliseconds 800
    Write-Ok 'Spotify stopped'

    Write-Step 'Restoring xpui.spa from backup...'
    Copy-Item -Path $bakPath -Destination $spaPath -Force
    Write-Ok 'xpui.spa restored'

    Write-Step 'Removing backup...'
    Remove-Item -Path $bakPath -Force
    Write-Ok 'Backup removed'
}

Write-Host ''
Write-Host '  Done! Spotify Local API has been removed.' -ForegroundColor Green
Write-Host ''
Read-Host 'Press Enter to exit'