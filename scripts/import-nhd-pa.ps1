# import-nhd-pa.ps1
# Exports NHD attribute data to CSV, then bulk-loads into Supabase via psql COPY.
# No geometry — geometry is handled by PMTiles on Cloudflare R2.
#
# Prerequisites:
#   - GDAL (ogr2ogr) on PATH
#   - psql on PATH  (install: https://www.postgresql.org/download/windows/ — just the CLI tools)
#   - Migration 020_nhd_pennsylvania.sql already applied to your Supabase project
#   - Supabase database password (Dashboard → Project Settings → Database)
#
# Usage:
#   .\scripts\import-nhd-pa.ps1 -DbPassword "yourpassword"

param(
  [string]$DbPassword = "",
  [string]$DbHost     = "db.cyvnwhqounufodpjxyww.supabase.co",
  [int]   $DbPort     = 5432,
  [string]$DbName     = "postgres",
  [string]$DbUser     = "postgres"
)

$GpkgPath = Join-Path $PSScriptRoot "..\NHD_H_Pennsylvania_State_GPKG\NHD_H_Pennsylvania_State_GPKG.gpkg"
$GpkgPath = (Resolve-Path $GpkgPath).Path
$TmpDir   = Join-Path $PSScriptRoot "..\nhd_csv"
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

$FlowlineCsv  = Join-Path $TmpDir "nhd_flowline.csv"
$WaterbodyCsv = Join-Path $TmpDir "nhd_waterbody.csv"

# ── Validate ──────────────────────────────────────────────────────────────────

foreach ($cmd in @("ogr2ogr", "psql")) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Error "$cmd not found on PATH."
    exit 1
  }
}

if (-not (Test-Path $GpkgPath)) {
  Write-Error "GeoPackage not found: $GpkgPath"
  exit 1
}

if (-not $DbPassword) {
  $SecurePwd  = Read-Host "Supabase database password" -AsSecureString
  $DbPassword = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePwd)
  )
}

$env:PGPASSWORD    = $DbPassword
$env:GDAL_CACHEMAX = "512"
$PsqlConn          = "host=$DbHost port=$DbPort dbname=$DbName user=$DbUser sslmode=require"

Write-Host ""
Write-Host "=== Watrways NHD Pennsylvania Import ===" -ForegroundColor Cyan
Write-Host ""

# ── Step 1: Export NHDFlowline + NHDFlowlineVAA join to CSV ──────────────────

Write-Host "Step 1/4: Exporting NHDFlowline + VAA to CSV..." -ForegroundColor Yellow

$FlowlineSql = @"
SELECT
  f.permanent_identifier,
  f.gnis_id,
  f.gnis_name,
  f.lengthkm,
  f.reachcode,
  f.ftype,
  f.fcode,
  f.flowdir,
  f.mainpath,
  f.innetwork,
  f.wbarea_permanent_identifier,
  v.streamlevel,
  v.streamorder,
  v.fromnode,
  v.tonode,
  v.hydroseq,
  v.levelpathid,
  v.terminalpathid,
  v.uphydroseq,
  v.dnminhydroseq,
  v.divergenceflag,
  v.startflag,
  v.terminalflag
FROM NHDFlowline f
LEFT JOIN NHDFlowlineVAA v ON f.permanent_identifier = v.permanent_identifier
"@

$sw = [Diagnostics.Stopwatch]::StartNew()

ogr2ogr `
  -f CSV $FlowlineCsv $GpkgPath `
  -sql $FlowlineSql `
  -dialect SQLITE `
  -nlt NONE `
  -progress `
  --config GDAL_CACHEMAX 512

if ($LASTEXITCODE -ne 0) { Write-Error "CSV export failed."; exit 1 }
$sw.Stop()
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss'))." -ForegroundColor Green

# ── Step 2: Export NHDWaterbody to CSV ────────────────────────────────────────

Write-Host ""
Write-Host "Step 2/4: Exporting NHDWaterbody to CSV..." -ForegroundColor Yellow
$sw.Restart()

ogr2ogr `
  -f CSV $WaterbodyCsv $GpkgPath NHDWaterbody `
  -select "permanent_identifier,gnis_id,gnis_name,areasqkm,reachcode,ftype,fcode" `
  -nlt NONE `
  -progress `
  --config GDAL_CACHEMAX 512

if ($LASTEXITCODE -ne 0) { Write-Error "CSV export failed."; exit 1 }
$sw.Stop()
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss'))." -ForegroundColor Green

# ── Step 3: COPY nhd_flowline into Supabase ───────────────────────────────────

Write-Host ""
Write-Host "Step 3/4: Loading nhd_flowline into Supabase..." -ForegroundColor Yellow
$sw.Restart()

# ogr2ogr names the CSV output file after the layer name inside a subdirectory
$FlowlineCsvFile = Join-Path $FlowlineCsv "nhd_flowline.csv"
if (-not (Test-Path $FlowlineCsvFile)) {
  # flat file fallback
  $FlowlineCsvFile = $FlowlineCsv
}

# Use forward slashes for psql \copy path on Windows
$FlowlineCsvPsql = $FlowlineCsvFile.Replace('\', '/')

psql $PsqlConn -c @"
\copy nhd_flowline (
  permanent_identifier, gnis_id, gnis_name, lengthkm, reachcode,
  ftype, fcode, flowdir, mainpath, innetwork, wbarea_permanent_identifier,
  streamlevel, streamorder, fromnode, tonode, hydroseq, levelpathid,
  terminalpathid, uphydroseq, dnminhydroseq, divergenceflag, startflag, terminalflag
) FROM '$FlowlineCsvPsql' CSV HEADER
"@

if ($LASTEXITCODE -ne 0) { Write-Error "nhd_flowline COPY failed."; exit 1 }
$sw.Stop()
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss'))." -ForegroundColor Green

# ── Step 4: COPY nhd_waterbody into Supabase ─────────────────────────────────

Write-Host ""
Write-Host "Step 4/4: Loading nhd_waterbody into Supabase..." -ForegroundColor Yellow
$sw.Restart()

$WaterbodyCsvFile = Join-Path $WaterbodyCsv "nhd_waterbody.csv"
if (-not (Test-Path $WaterbodyCsvFile)) {
  $WaterbodyCsvFile = $WaterbodyCsv
}
$WaterbodyCsvPsql = $WaterbodyCsvFile.Replace('\', '/')

psql $PsqlConn -c @"
\copy nhd_waterbody (
  permanent_identifier, gnis_id, gnis_name, areasqkm, reachcode, ftype, fcode
) FROM '$WaterbodyCsvPsql' CSV HEADER
"@

if ($LASTEXITCODE -ne 0) { Write-Error "nhd_waterbody COPY failed."; exit 1 }
$sw.Stop()
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss'))." -ForegroundColor Green

# ── Verify ────────────────────────────────────────────────────────────────────

Write-Host ""
Write-Host "Row counts:" -ForegroundColor Yellow
psql $PsqlConn -c "SELECT 'nhd_flowline' AS tbl, COUNT(*) FROM nhd_flowline UNION ALL SELECT 'nhd_waterbody', COUNT(*) FROM nhd_waterbody;"

Remove-Item Env:\PGPASSWORD

Write-Host ""
Write-Host "=== Import complete ===" -ForegroundColor Cyan
Write-Host "Next: run .\scripts\build-nhd-pmtiles.ps1 to generate the PMTiles file for R2."
