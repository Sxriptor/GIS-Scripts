# enc_pipeline.ps1
# Per-state ENC processing pipeline: contour PMTiles + hillshade PMTiles.
# States are split into 4 groups; run each group on a separate machine/terminal.
#
# Usage:
#   .\enc_pipeline.ps1 -Group 1
#   .\enc_pipeline.ps1 -Group 2 -Proxy 1      # proxy=1 -> port 10000
#   .\enc_pipeline.ps1 -Group 3 -Proxy 2      # proxy=2 -> port 10001
#
# Expected folder structure (same dir as this script):
#   {STATE}_ENCs/ENC_ROOT/*.000
#
# Output per state:
#   {STATE}-depth-contours.pmtiles
#   {STATE}-hillshade.pmtiles
#
# Dependencies:
#   ogr2ogr   -- GDAL (already on PATH)
#   tippecanoe -- WSL: sudo apt install -y tippecanoe
#   python3    -- with numpy, scipy, Pillow: pip install numpy scipy Pillow
#   node       -- for enc_to_depth_points.js
#   pmtiles    -- go-pmtiles CLI

param(
    [int]   $Group      = 1,
    [int]   $Proxy      = 0,
    [int]   $MinZoom    = 4,
    [int]   $MaxZoom    = 14,
    [int]   $Parallel   = 5,
    [string]$PmtilesExe = "C:\Users\coler\Downloads\go-pmtiles_1.30.3_Windows_x86_64\pmtiles.exe",
    [string]$ScriptDir  = $PSScriptRoot
)

$ErrorActionPreference = "Stop"

# ── state groups (42 states / 4) ─────────────────────────────────────────────
$GROUPS = @{
    1 = @("AK","AL","AQ","BS","CA","CT","DE","FL","FM","GA","GT")
    2 = @("HI","HT","ID","IL","IN","LA","MA","MD","ME","MH","MI")
    3 = @("MN","MS","NC","NH","NJ","NV","NY","OH","OR","PA","PO")
    4 = @("PW","PR","RI","SC","SP","TX","VA","VT","WA")
}

$states = $GROUPS[$Group]
if (-not $states) { Write-Error "Invalid group $Group. Use 1-4." }

# ── proxy setup ────────────────────────────────────────────────────────────────
if ($Proxy -ge 1) {
    $proxyPort = 10000 + $Proxy - 1
    $proxyUrl  = "http://localhost:$proxyPort"
    $env:HTTPS_PROXY = $proxyUrl
    $env:HTTP_PROXY  = $proxyUrl
    Write-Host "Proxy $Proxy -> $proxyUrl"
}

# ── helper: convert Windows path to WSL path ──────────────────────────────────
function ToWslPath([string]$p) {
    return (wsl wslpath ($p -replace '\\', '/')).Trim()
}

# ── sanity checks ─────────────────────────────────────────────────────────────
foreach ($tool in "ogr2ogr", "node") {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        Write-Error "$tool not found on PATH."
    }
}
if (-not (Test-Path $PmtilesExe)) { Write-Error "pmtiles.exe not found: $PmtilesExe" }
$tipCheck = wsl which tippecanoe
if (-not $tipCheck) { Write-Error "tippecanoe not in WSL. Run: wsl sudo apt install -y tippecanoe" }

$depthPointsScript = Join-Path $ScriptDir "enc_to_depth_points.js"
$buildHillshade    = Join-Path $ScriptDir "build_hillshade.py"
if (-not (Test-Path $depthPointsScript)) { Write-Error "Missing: $depthPointsScript" }
if (-not (Test-Path $buildHillshade))    { Write-Error "Missing: $buildHillshade" }

# ── per-state pipeline ────────────────────────────────────────────────────────
Write-Host ""
Write-Host "=== Group $Group: $($states -join ', ') ==="
Write-Host ""

foreach ($state in $states) {
    $encRoot = Join-Path $ScriptDir "${state}_ENCs\ENC_ROOT"
    if (-not (Test-Path $encRoot)) {
        Write-Host "[$state] No ENC folder found at $encRoot -- skipping"
        continue
    }

    Write-Host ""
    Write-Host "====== $state ======"

    $tmpDir         = Join-Path $ScriptDir "${state}_tmp"
    $soundgGeojson  = Join-Path $tmpDir "soundg.geojson"
    $depthPointsJson = Join-Path $tmpDir "depth_points.json"
    $contourMbtiles  = Join-Path $ScriptDir "${state}-depth-contours.mbtiles"
    $contourPmtiles  = Join-Path $ScriptDir "${state}-depth-contours.pmtiles"
    $hillshadeMbtiles = Join-Path $ScriptDir "${state}-hillshade.mbtiles"
    $hillshadePmtiles = Join-Path $ScriptDir "${state}-hillshade.pmtiles"

    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
    Get-ChildItem $tmpDir -Filter "*.geojson" | Remove-Item -Force

    # ── 1. parallel ENC extraction ────────────────────────────────────────────
    $encFiles = Get-ChildItem -Path $encRoot -Recurse -Filter "*.000"
    $total    = $encFiles.Count
    Write-Host "[$state] Found $total ENC files. Extracting DEPCNT + DEPARE + SOUNDG..."

    $jobs = @()
    $done = 0

    foreach ($enc in $encFiles) {
        while (@($jobs | Where-Object { $_.State -eq 'Running' }).Count -ge $Parallel) {
            Start-Sleep -Milliseconds 200
            $fin  = $jobs | Where-Object { $_.State -ne 'Running' }
            $done += $fin.Count
            $jobs  = @($jobs | Where-Object { $_.State -eq 'Running' })
            $fin | Remove-Job
            Write-Progress -Activity "[$state] Extracting" `
                           -Status "$done / $total" `
                           -PercentComplete ([int](($done / $total) * 100))
        }

        $src      = $enc.FullName
        $stem     = $enc.BaseName
        $outCnt   = Join-Path $tmpDir "${stem}_depcnt.geojson"
        $outArea  = Join-Path $tmpDir "${stem}_depare.geojson"
        $outSndg  = Join-Path $tmpDir "${stem}_soundg.geojson"

        $jobs += Start-Job -ScriptBlock {
            param($src, $outCnt, $outArea, $outSndg)
            ogr2ogr -f GeoJSON $outCnt  $src DEPCNT 2>$null
            ogr2ogr -f GeoJSON $outArea $src DEPARE 2>$null
            ogr2ogr -f GeoJSON $outSndg $src SOUNDG 2>$null
        } -ArgumentList $src, $outCnt, $outArea, $outSndg
    }

    $jobs | Wait-Job | Remove-Job
    Write-Progress -Activity "[$state] Extracting" -Completed
    Write-Host "[$state] Extraction complete."

    # ── 2. contour PMTiles ────────────────────────────────────────────────────
    $cntFiles  = Get-ChildItem $tmpDir -Filter "*_depcnt.geojson"  | Where-Object { $_.Length -gt 10 }
    $areaFiles = Get-ChildItem $tmpDir -Filter "*_depare.geojson"  | Where-Object { $_.Length -gt 10 }
    Write-Host "[$state] Contour files: $($cntFiles.Count)  Area files: $($areaFiles.Count)"

    if ($cntFiles.Count -gt 0) {
        $wslMbtiles = ToWslPath $contourMbtiles
        $tipArgs = @("tippecanoe","--output=$wslMbtiles","--minimum-zoom=$MinZoom","--maximum-zoom=$MaxZoom","--simplification=2","--no-tile-size-limit","--force")
        foreach ($f in $cntFiles)  { $tipArgs += "-L"; $tipArgs += "layer_depcnt:$(ToWslPath $f.FullName)" }
        foreach ($f in $areaFiles) { $tipArgs += "-L"; $tipArgs += "depth_areas:$(ToWslPath $f.FullName)" }

        Write-Host "[$state] Running tippecanoe (contours)..."
        wsl @tipArgs

        Write-Host "[$state] Converting contours -> PMTiles..."
        & $PmtilesExe convert $contourMbtiles $contourPmtiles
        Remove-Item -Force $contourMbtiles -ErrorAction SilentlyContinue
        Write-Host "[$state] Contours done: $contourPmtiles"
    } else {
        Write-Host "[$state] No DEPCNT data -- skipping contours."
    }

    # ── 3. merge SOUNDG files ─────────────────────────────────────────────────
    $sndgFiles = Get-ChildItem $tmpDir -Filter "*_soundg.geojson" | Where-Object { $_.Length -gt 10 }
    Write-Host "[$state] Sounding files: $($sndgFiles.Count)"

    if ($sndgFiles.Count -gt 0) {
        # merge all SOUNDG geojsons into one
        $firstSndg = $sndgFiles[0].FullName
        Copy-Item $firstSndg $soundgGeojson -Force
        foreach ($f in ($sndgFiles | Select-Object -Skip 1)) {
            ogr2ogr -f GeoJSON -append -update $soundgGeojson $f.FullName SOUNDG 2>$null
        }

        # ── 4. depth_points.json ──────────────────────────────────────────────
        Write-Host "[$state] Building depth_points.json..."
        node $depthPointsScript $soundgGeojson $depthPointsJson 14

        # ── 5. hillshade MBTiles ──────────────────────────────────────────────
        Write-Host "[$state] Building hillshade..."
        python3 $buildHillshade $depthPointsJson $hillshadeMbtiles

        # ── 6. hillshade PMTiles ──────────────────────────────────────────────
        if (Test-Path $hillshadeMbtiles) {
            Write-Host "[$state] Converting hillshade -> PMTiles..."
            & $PmtilesExe convert $hillshadeMbtiles $hillshadePmtiles
            Remove-Item -Force $hillshadeMbtiles -ErrorAction SilentlyContinue
            Write-Host "[$state] Hillshade done: $hillshadePmtiles"
        }
    } else {
        Write-Host "[$state] No SOUNDG data -- skipping hillshade."
    }

    Write-Host "[$state] Done."
}

Write-Host ""
Write-Host "=== Group $Group complete ==="
