$ErrorActionPreference = "Stop"

$GpkgFolder = Read-Host "Enter path to NHD GeoPackage folder (e.g. C:\data\NHD_H_Pennsylvania_State_GPKG)"
$Name       = Read-Host "Enter output name (e.g. nhd_pa)"

$GpkgFolder = $GpkgFolder.Trim('"').Trim("'")
$GpkgFile   = Get-ChildItem -Path $GpkgFolder -Filter "*.gpkg" | Select-Object -First 1
if (-not $GpkgFile) { throw "No .gpkg file found in $GpkgFolder" }
$GpkgPath = $GpkgFile.FullName

if (-not (Get-Command ogr2ogr -ErrorAction SilentlyContinue)) { throw "ogr2ogr not found on PATH" }
if (-not (Get-Command wsl -ErrorAction SilentlyContinue))     { throw "wsl not found on PATH" }

$TmpDir       = Join-Path $PSScriptRoot "..\nhd_tiles"
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
$TmpDir       = (Resolve-Path $TmpDir).Path

$FlowlineFgb  = Join-Path $TmpDir "$Name`_flowline.fgb"
$WaterbodyFgb = Join-Path $TmpDir "$Name`_waterbody.fgb"
$OutFile      = Join-Path $TmpDir "$Name.pmtiles"

function ToWsl([string]$p) {
  $p = $p.Replace('\', '/')
  if ($p -match '^([A-Za-z]):(.+)') { return "/mnt/" + $Matches[1].ToLower() + $Matches[2] }
  return $p
}

Write-Host ""
Write-Host "[INFO] GPKG   : $GpkgPath"
Write-Host "[INFO] Output : $OutFile"
Write-Host ""

# --- [1/4] Export NHDFlowline -------------------------------------------------

Write-Host "[1/4] Exporting NHDFlowline to FlatGeobuf..."
$sw = [Diagnostics.Stopwatch]::StartNew()

$FlowlineSql = "SELECT f.SHAPE, f.permanent_identifier, f.gnis_name, f.ftype, f.fcode, f.innetwork, f.mainpath, f.wbarea_permanent_identifier, v.streamorder FROM NHDFlowline f LEFT JOIN NHDFlowlineVAA v ON f.permanent_identifier = v.permanent_identifier WHERE f.innetwork = 1"

Remove-Item $FlowlineFgb -ErrorAction SilentlyContinue
ogr2ogr -f FlatGeobuf $FlowlineFgb $GpkgPath -sql $FlowlineSql -dialect SQLITE -nlt MULTILINESTRING -dim XY -t_srs EPSG:4326 -progress --config GDAL_CACHEMAX 512

$sw.Stop()
Write-Host "    Done in $($sw.Elapsed.ToString('mm\:ss'))."

# --- [2/4] Export NHDWaterbody ------------------------------------------------

Write-Host ""
Write-Host "[2/4] Exporting NHDWaterbody to FlatGeobuf..."
$sw.Restart()

Remove-Item $WaterbodyFgb -ErrorAction SilentlyContinue
ogr2ogr -f FlatGeobuf $WaterbodyFgb $GpkgPath NHDWaterbody -select "permanent_identifier,gnis_name,ftype,fcode,areasqkm" -nlt MULTIPOLYGON -dim XY -t_srs EPSG:4326 -progress --config GDAL_CACHEMAX 512

$sw.Stop()
Write-Host "    Done in $($sw.Elapsed.ToString('mm\:ss'))."

# --- [3/4] tippecanoe -> PMTiles ----------------------------------------------

Write-Host ""
Write-Host "[3/4] Building PMTiles with tippecanoe (this takes a while)..."
$sw.Restart()

$WslOut       = ToWsl $OutFile
$WslFlowline  = ToWsl $FlowlineFgb
$WslWaterbody = ToWsl $WaterbodyFgb

wsl -- tippecanoe --output=$WslOut --minimum-zoom=5 --maximum-zoom=14 --no-tile-size-limit --force -L "nhd_flowline:$WslFlowline" -L "nhd_waterbody:$WslWaterbody"

if ($LASTEXITCODE -ne 0) {
  Write-Host "tippecanoe failed. Install with: wsl -- sudo apt-get install -y tippecanoe"
  exit 1
}

$sw.Stop()
$SizeMb = [math]::Round((Get-Item $OutFile).Length / 1MB, 1)
Write-Host "    Done in $($sw.Elapsed.ToString('mm\:ss')). File: ${SizeMb} MB"

# --- [4/4] Upload to Cloudflare R2 -------------------------------------------

Write-Host ""
Write-Host "[4/4] Uploading to Cloudflare R2..."
$sw.Restart()

npx wrangler r2 object put "v1-watrways-data-pmtiles/$Name.pmtiles" --file $OutFile

$sw.Stop()
Write-Host "    Done in $($sw.Elapsed.ToString('mm\:ss'))."

# --- Cleanup ------------------------------------------------------------------

Remove-Item $FlowlineFgb  -ErrorAction SilentlyContinue
Remove-Item $WaterbodyFgb -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Done! $Name.pmtiles is live on R2."
Write-Host ""
Write-Host "Next: run Supabase import for attribute data:"
Write-Host "  .\scripts\import-nhd-pa.ps1 -DbPassword `"yourpassword`""
