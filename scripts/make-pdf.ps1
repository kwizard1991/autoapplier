# make-pdf.ps1 — deterministic HTML -> PDF via headless Edge.
# Usage:  powershell -File scripts\make-pdf.ps1 -InHtml "cvs/Example CV.html" -OutPdf "cvs/Example CV.pdf"
# Paths may be relative to the repo root. Exits 0 on success, 1 on failure.

param(
  [Parameter(Mandatory=$true)][string]$InHtml,
  [Parameter(Mandatory=$true)][string]$OutPdf
)

$root = Split-Path -Parent $PSScriptRoot
if (-not [System.IO.Path]::IsPathRooted($InHtml)) { $InHtml = Join-Path $root $InHtml }
if (-not [System.IO.Path]::IsPathRooted($OutPdf)) { $OutPdf = Join-Path $root $OutPdf }

if (-not (Test-Path $InHtml)) { Write-Error "Input not found: $InHtml"; exit 1 }

# Try locally installed Chromium browsers.
$candidates = @(
  "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Google\Chrome\Application\chrome.exe",
  "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
  "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"
)
$edge = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $edge) { Write-Error "No Chromium browser found (tried Edge, Chrome, Brave)."; exit 1 }

$outDir = Split-Path -Parent $OutPdf
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

& $edge --headless --disable-gpu --no-pdf-header-footer --print-to-pdf="$OutPdf" "file:///$InHtml"
# Edge may return before the file is flushed; poll up to 15s
$tries = 0
while ($tries -lt 15 -and -not ((Test-Path $OutPdf) -and ((Get-Item $OutPdf -ErrorAction SilentlyContinue).Length -gt 10KB))) {
  Start-Sleep -Seconds 1; $tries++
}

if ((Test-Path $OutPdf) -and ((Get-Item $OutPdf).Length -gt 10KB)) {
  Write-Host "OK: $OutPdf ($([math]::Round((Get-Item $OutPdf).Length/1KB)) KB)"
  exit 0
} else {
  Write-Error "PDF missing or suspiciously small: $OutPdf"
  exit 1
}
