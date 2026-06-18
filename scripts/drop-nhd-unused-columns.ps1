# drop-nhd-unused-columns.ps1
# 1. Exports dropped columns to two CSV backups:
#    - nhd_flowline_dropped_columns_full.csv     (all rows)
#    - nhd_flowline_dropped_columns_innetwork.csv (innetwork=1 rows only)
# 2. Drops those columns and unused indexes from nhd_flowline in Supabase.
#
# Prerequisites:
#   - psql on PATH
#   - Migration 020_nhd_pennsylvania.sql already applied
#
# Usage:
#   .\scripts\drop-nhd-unused-columns.ps1 -DbPassword "yourpassword"

param(
  [string]$DbPassword = "",
  [string]$DbHost     = "db.cyvnwhqounufodpjxyww.supabase.co",
  [int]   $DbPort     = 5432,
  [string]$DbName     = "postgres",
  [string]$DbUser     = "postgres",
  [string]$BackupDir  = (Join-Path $PSScriptRoot "..\nhd_backup")
)

if (-not (Get-Command psql -ErrorAction SilentlyContinue)) {
  Write-Error "psql not found on PATH."
  exit 1
}

if (-not $DbPassword) {
  $SecurePwd  = Read-Host "Supabase database password" -AsSecureString
  $DbPassword = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePwd)
  )
}

$env:PGPASSWORD = $DbPassword
$PsqlConn       = "host=$DbHost port=$DbPort dbname=$DbName user=$DbUser sslmode=require"

New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

$FullFile       = Join-Path $BackupDir "nhd_flowline_dropped_columns_full.csv"
$FilteredFile   = Join-Path $BackupDir "nhd_flowline_dropped_columns_innetwork.csv"
$FullPsql       = $FullFile.Replace('\', '/')
$FilteredPsql   = $FilteredFile.Replace('\', '/')

Write-Host ""
Write-Host "=== NHD Flowline - Drop Unused Columns ===" -ForegroundColor Cyan
Write-Host "Full backup    : $FullFile"
Write-Host "Filtered backup: $FilteredFile"
Write-Host ""

$sw = [Diagnostics.Stopwatch]::StartNew()

# --- Step 1a: Full export (all rows) -----------------------------------------

Write-Host "Step 1/3: Exporting full backup (all rows)..." -ForegroundColor Yellow

psql $PsqlConn -c "\copy (SELECT permanent_identifier, gnis_id, reachcode, flowdir, mainpath, streamlevel, hydroseq, levelpathid, terminalpathid, uphydroseq, dnminhydroseq, divergenceflag, startflag, terminalflag FROM nhd_flowline ORDER BY id) TO '$FullPsql' CSV HEADER"

if ($LASTEXITCODE -ne 0) { Write-Error "Full CSV export failed."; exit 1 }
$sw.Stop()
$SizeMb = [math]::Round((Get-Item $FullFile).Length / 1MB, 1)
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss')). File: ${SizeMb} MB" -ForegroundColor Green

# --- Step 1b: Filtered export (innetwork=1 only) ------------------------------

Write-Host ""
Write-Host "Step 2/3: Exporting filtered backup (innetwork=1 only)..." -ForegroundColor Yellow
$sw.Restart()

psql $PsqlConn -c "\copy (SELECT permanent_identifier, gnis_id, reachcode, flowdir, mainpath, streamlevel, hydroseq, levelpathid, terminalpathid, uphydroseq, dnminhydroseq, divergenceflag, startflag, terminalflag FROM nhd_flowline WHERE innetwork = 1 ORDER BY id) TO '$FilteredPsql' CSV HEADER"

if ($LASTEXITCODE -ne 0) { Write-Error "Filtered CSV export failed."; exit 1 }
$sw.Stop()
$SizeMb = [math]::Round((Get-Item $FilteredFile).Length / 1MB, 1)
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss')). File: ${SizeMb} MB" -ForegroundColor Green

# --- Step 3: Drop unused indexes and columns ----------------------------------

Write-Host ""
Write-Host "Step 3/3: Dropping unused indexes and columns..." -ForegroundColor Yellow
$sw.Restart()

psql $PsqlConn -c "DROP INDEX IF EXISTS nhd_flowline_hydroseq_idx; DROP INDEX IF EXISTS nhd_flowline_levelpath_idx; ALTER TABLE nhd_flowline DROP COLUMN IF EXISTS gnis_id, DROP COLUMN IF EXISTS reachcode, DROP COLUMN IF EXISTS flowdir, DROP COLUMN IF EXISTS mainpath, DROP COLUMN IF EXISTS streamlevel, DROP COLUMN IF EXISTS hydroseq, DROP COLUMN IF EXISTS levelpathid, DROP COLUMN IF EXISTS terminalpathid, DROP COLUMN IF EXISTS uphydroseq, DROP COLUMN IF EXISTS dnminhydroseq, DROP COLUMN IF EXISTS divergenceflag, DROP COLUMN IF EXISTS startflag, DROP COLUMN IF EXISTS terminalflag;"

if ($LASTEXITCODE -ne 0) { Write-Error "ALTER TABLE failed."; exit 1 }
$sw.Stop()
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss'))." -ForegroundColor Green

Remove-Item Env:\PGPASSWORD

Write-Host ""
Write-Host "=== Done ===" -ForegroundColor Cyan
Write-Host ""
Write-Host "Backups saved to: $BackupDir"
Write-Host ""
Write-Host "Run VACUUM separately in the Supabase SQL editor (cannot run in a transaction):"
Write-Host "  VACUUM ANALYZE nhd_flowline;"
Write-Host ""
Write-Host "Also update scripts\import-nhd-pa.ps1 to remove these columns from future imports."
