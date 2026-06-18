# enc_to_pmtiles.ps1
# Extracts DEPCNT + DEPARE from all S-57 ENC files and builds PMTiles.
# Runs ogr2ogr extractions in parallel (5 at a time) then feeds all output
# files directly into tippecanoe -- no merge step needed.
#
# Dependencies: ogr2ogr (already installed), tippecanoe in WSL, pmtiles.exe

param(
    [string]$EncRoot    = "$PSScriptRoot\FL_ENCs\ENC_ROOT",
    [string]$Out        = "$PSScriptRoot\depth_contours.pmtiles",
    [string]$PmtilesExe = "C:\Users\coler\Downloads\go-pmtiles_1.30.3_Windows_x86_64\pmtiles.exe",
    [int]   $MinZoom    = 4,
    [int]   $MaxZoom    = 14,
    [int]   $Parallel   = 5
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command ogr2ogr -ErrorAction SilentlyContinue)) {
    Write-Error "ogr2ogr not found on PATH."
}
if (-not (Test-Path $PmtilesExe)) {
    Write-Error "pmtiles.exe not found at: $PmtilesExe"
}
$tipCheck = wsl which tippecanoe
if (-not $tipCheck) {
    Write-Error "tippecanoe not found in WSL. Run: wsl sudo apt install -y tippecanoe"
}
if (-not (Test-Path $EncRoot)) {
    Write-Error "ENC_ROOT not found: $EncRoot"
}

$tmpDir  = Join-Path $PSScriptRoot "enc_tmp"
$mbtiles = [System.IO.Path]::ChangeExtension($Out, ".mbtiles")

New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
Get-ChildItem $tmpDir -Filter "*.geojson" | Remove-Item -Force

$encFiles = Get-ChildItem -Path $EncRoot -Recurse -Filter "*.000"
$total    = $encFiles.Count
Write-Host "Found $total ENC files. Extracting in parallel ($Parallel at a time)..."

$jobs     = @()
$done     = 0

foreach ($enc in $encFiles) {
    # throttle
    while (@($jobs | Where-Object { $_.State -eq 'Running' }).Count -ge $Parallel) {
        Start-Sleep -Milliseconds 200
        $finished = $jobs | Where-Object { $_.State -ne 'Running' }
        $done += $finished.Count
        $jobs = @($jobs | Where-Object { $_.State -eq 'Running' })
        $finished | Remove-Job
        Write-Progress -Activity "Extracting ENC data" `
                       -Status "$done / $total complete" `
                       -PercentComplete ([int](($done / $total) * 100))
    }

    $src     = $enc.FullName
    $stem    = $enc.BaseName
    $outCnt  = Join-Path $tmpDir "$stem`_depcnt.geojson"
    $outArea = Join-Path $tmpDir "$stem`_depare.geojson"

    $jobs += Start-Job -ScriptBlock {
        param($src, $outCnt, $outArea)
        ogr2ogr -f GeoJSON $outCnt  $src DEPCNT 2>$null
        ogr2ogr -f GeoJSON $outArea $src DEPARE 2>$null
    } -ArgumentList $src, $outCnt, $outArea
}

# drain remaining jobs
$jobs | Wait-Job | Remove-Job
Write-Progress -Activity "Extracting ENC data" -Completed
Write-Host "Extraction complete."

# collect all non-empty output files
$cntFiles  = Get-ChildItem $tmpDir -Filter "*_depcnt.geojson"  | Where-Object { $_.Length -gt 10 }
$areaFiles = Get-ChildItem $tmpDir -Filter "*_depare.geojson"  | Where-Object { $_.Length -gt 10 }
Write-Host "Contour files: $($cntFiles.Count)  Area files: $($areaFiles.Count)"

function ToWslPath([string]$p) {
    return (wsl wslpath ($p -replace '\\', '/')).Trim()
}

$wslMbtiles = ToWslPath $mbtiles

Write-Host "Running tippecanoe -> $mbtiles"

# Build command in a temp bash script to avoid Windows 32k arg-length limit
$bashLines = @("#!/bin/bash", "tippecanoe \\")
$bashLines += "  --output='$wslMbtiles' \\"
$bashLines += "  --minimum-zoom=$MinZoom \\"
$bashLines += "  --maximum-zoom=$MaxZoom \\"
$bashLines += "  --simplification=2 \\"
$bashLines += "  --no-tile-size-limit \\"
$bashLines += "  --force \\"

foreach ($f in $cntFiles) {
    $wslF = ToWslPath $f.FullName
    $bashLines += "  -L 'layer_depcnt:$wslF' \\"
}
foreach ($f in $areaFiles) {
    $wslF = ToWslPath $f.FullName
    $bashLines += "  -L 'depth_areas:$wslF' \\"
}

# Remove trailing backslash from last line
$bashLines[-1] = $bashLines[-1] -replace ' \\$', ''

$bashScript = Join-Path $tmpDir "run_tippecanoe.sh"
$bashLines | Set-Content -Path $bashScript -Encoding UTF8

$wslScript = ToWslPath $bashScript
wsl bash $wslScript

Write-Host "Converting MBTiles -> PMTiles: $Out"
& $PmtilesExe convert $mbtiles $Out

Remove-Item -Force $mbtiles -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Done: $Out"
