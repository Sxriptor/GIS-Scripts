$ErrorActionPreference = "Stop"

# --- Prompts ------------------------------------------------------------------

$GpkgFolder = Read-Host "Enter path to NHD GeoPackage folder (e.g. C:\data\NHD_H_Pennsylvania_State_GPKG)"
$GpkgFolder = $GpkgFolder.Trim('"').Trim("'")

$GpkgFile = Get-ChildItem -Path $GpkgFolder -Filter "*.gpkg" | Select-Object -First 1
if (-not $GpkgFile) { throw "No .gpkg file found in $GpkgFolder" }
$GpkgPath = $GpkgFile.FullName

Write-Host "Found GPKG: $GpkgPath"
Write-Host ""

$DbHost = Read-Host "DB host (paste from Supabase Dashboard -> Settings -> Database)"
$DbHost = $DbHost.Trim()

$DbUserInput = Read-Host "DB user [default: postgres]"
$DbUser = if ($DbUserInput.Trim()) { $DbUserInput.Trim() } else { "postgres" }

$DbPortInput = Read-Host "DB port [default: 5432]"
$DbPort = if ($DbPortInput.Trim()) { [int]$DbPortInput.Trim() } else { 5432 }

$SecurePwd  = Read-Host "Supabase database password" -AsSecureString
$DbPassword = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
  [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePwd)
)

$env:PGPASSWORD = $DbPassword
$PsqlConn = "host=$DbHost port=$DbPort dbname=postgres user=$DbUser sslmode=require"

foreach ($cmd in @("ogr2ogr", "psql")) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "$cmd not found on PATH" }
}

# --- Test connection before doing heavy work ----------------------------------

Write-Host ""
Write-Host "[TEST] Testing database connection..."
psql $PsqlConn -c "SELECT 1;" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Cannot connect to database. Check host/user/password." }
Write-Host "      Connection OK."

# --- Setup --------------------------------------------------------------------

$TmpDir      = Join-Path $PSScriptRoot "..\nhd_csv_tmp"
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
$TmpDir      = (Resolve-Path $TmpDir).Path

$FlowlineDir  = Join-Path $TmpDir "flowline"
$WaterbodyDir = Join-Path $TmpDir "waterbody"

Write-Host ""
Write-Host "[INFO] GPKG: $GpkgPath"
Write-Host ""

# --- [1/4] Export NHDFlowline to CSV ------------------------------------------

Write-Host "[1/4] Exporting NHDFlowline + VAA to CSV..."
$sw = [Diagnostics.Stopwatch]::StartNew()

Remove-Item $FlowlineDir -Recurse -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $FlowlineDir | Out-Null

$FlowlineSql = "SELECT f.permanent_identifier, f.gnis_name, f.lengthkm, f.ftype, f.fcode, f.innetwork, f.wbarea_permanent_identifier, v.streamorder, v.fromnode, v.tonode FROM NHDFlowline f LEFT JOIN NHDFlowlineVAA v ON f.permanent_identifier = v.permanent_identifier"

ogr2ogr -f CSV $FlowlineDir $GpkgPath -sql $FlowlineSql -dialect SQLITE -nlt NONE -nln nhd_flowline -progress --config GDAL_CACHEMAX 512

if ($LASTEXITCODE -ne 0) { throw "NHDFlowline CSV export failed." }
$sw.Stop()
Write-Host "    Done in $($sw.Elapsed.ToString('mm\:ss'))."

# --- [2/4] Export NHDWaterbody to CSV -----------------------------------------

Write-Host ""
Write-Host "[2/4] Exporting NHDWaterbody to CSV..."
$sw.Restart()

Remove-Item $WaterbodyDir -Recurse -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $WaterbodyDir | Out-Null

ogr2ogr -f CSV $WaterbodyDir $GpkgPath NHDWaterbody -select "permanent_identifier,gnis_name,areasqkm,reachcode,ftype,fcode" -nlt NONE -nln nhd_waterbody -progress --config GDAL_CACHEMAX 512

if ($LASTEXITCODE -ne 0) { throw "NHDWaterbody CSV export failed." }
$sw.Stop()
Write-Host "    Done in $($sw.Elapsed.ToString('mm\:ss'))."

# --- [3/4] COPY nhd_flowline into Supabase ------------------------------------

Write-Host ""
Write-Host "[3/4] Loading nhd_flowline into Supabase..."
$sw.Restart()

$FlowlineCsv = Join-Path $FlowlineDir "nhd_flowline.csv"
if (-not (Test-Path $FlowlineCsv)) { throw "Expected CSV not found at $FlowlineCsv" }
$FlowlineCsvFwd = $FlowlineCsv.Replace('\', '/')

psql $PsqlConn -c "\copy nhd_flowline (permanent_identifier, gnis_name, lengthkm, ftype, fcode, innetwork, wbarea_permanent_identifier, streamorder, fromnode, tonode) FROM '$FlowlineCsvFwd' CSV HEADER"

if ($LASTEXITCODE -ne 0) { throw "nhd_flowline COPY failed." }
$sw.Stop()
Write-Host "    Done in $($sw.Elapsed.ToString('mm\:ss'))."

# --- [4/4] COPY nhd_waterbody into Supabase -----------------------------------

Write-Host ""
Write-Host "[4/4] Loading nhd_waterbody into Supabase..."
$sw.Restart()

$WaterbodyCsv = Join-Path $WaterbodyDir "nhd_waterbody.csv"
if (-not (Test-Path $WaterbodyCsv)) { throw "Expected CSV not found at $WaterbodyCsv" }
$WaterbodyCsvFwd = $WaterbodyCsv.Replace('\', '/')

psql $PsqlConn -c "\copy nhd_waterbody (permanent_identifier, gnis_name, areasqkm, reachcode, ftype, fcode) FROM '$WaterbodyCsvFwd' CSV HEADER"

if ($LASTEXITCODE -ne 0) { throw "nhd_waterbody COPY failed." }
$sw.Stop()
Write-Host "    Done in $($sw.Elapsed.ToString('mm\:ss'))."

# --- Verify -------------------------------------------------------------------

Write-Host ""
Write-Host "Row counts:"
psql $PsqlConn -c "SELECT 'nhd_flowline' AS tbl, COUNT(*) FROM nhd_flowline UNION ALL SELECT 'nhd_waterbody', COUNT(*) FROM nhd_waterbody;"

# --- Cleanup ------------------------------------------------------------------

Remove-Item Env:\PGPASSWORD
Remove-Item $FlowlineDir  -Recurse -ErrorAction SilentlyContinue
Remove-Item $WaterbodyDir -Recurse -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Done!"
