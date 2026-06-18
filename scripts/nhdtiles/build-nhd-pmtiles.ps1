param(
  [switch]$UseDocker,
  [string]$GpkgPath,
  [string]$OutputDir = (Join-Path $PSScriptRoot "..\..\nhd_tiles")
)

if (-not $GpkgPath) {
  Write-Error "GpkgPath parameter is required"
  exit 1
}

$GpkgPath  = (Resolve-Path $GpkgPath).Path
$OutputDir = (New-Item -ItemType Directory -Force -Path $OutputDir).FullName

# Extract state code from GPKG path
$GpkgFileName = Split-Path $GpkgPath -Leaf
$StateNameMatch = $GpkgFileName -match "NHD_H_(.+?)_State_GPKG"
if (-not $StateNameMatch) {
  Write-Error "Could not extract state name from: $GpkgFileName"
  exit 1
}
$StateName = $Matches[1]
$StateCode = $StateName.ToLower() -replace "_", ""

$OutFile      = Join-Path $OutputDir "nhd_$StateCode.pmtiles"
$FlowlineFgb  = Join-Path $OutputDir "nhd_$StateCode`_flowline.fgb"
$WaterbodyFgb = Join-Path $OutputDir "nhd_$StateCode`_waterbody.fgb"

if (-not (Get-Command ogr2ogr -ErrorAction SilentlyContinue)) {
  Write-Error "ogr2ogr not found on PATH."
  exit 1
}

Write-Host ""
Write-Host "=== Build NHD $StateName PMTiles ===" -ForegroundColor Cyan
Write-Host "Input  : $GpkgPath"
Write-Host "Output : $OutFile"
Write-Host ""

# Step 1: Export NHDFlowline to FlatGeobuf

Remove-Item $FlowlineFgb  -ErrorAction SilentlyContinue
Remove-Item $WaterbodyFgb -ErrorAction SilentlyContinue

Write-Host "Step 1/3: Exporting NHDFlowline to FlatGeobuf..." -ForegroundColor Yellow

$FlowlineSql = "SELECT f.SHAPE, f.permanent_identifier, f.gnis_name, f.ftype, f.fcode, f.innetwork, f.mainpath, f.wbarea_permanent_identifier, v.streamorder FROM NHDFlowline f LEFT JOIN NHDFlowlineVAA v ON f.permanent_identifier = v.permanent_identifier WHERE f.innetwork = 1"

$sw = [Diagnostics.Stopwatch]::StartNew()

ogr2ogr -f FlatGeobuf $FlowlineFgb $GpkgPath -sql $FlowlineSql -dialect SQLITE -nlt MULTILINESTRING -dim XY -t_srs EPSG:4326 -progress --config GDAL_CACHEMAX 512

if ($LASTEXITCODE -ne 0) { Write-Error "NHDFlowline export failed."; exit 1 }
$sw.Stop()
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss'))." -ForegroundColor Green

# Step 2: Export NHDWaterbody to FlatGeobuf

Write-Host ""
Write-Host "Step 2/3: Exporting NHDWaterbody to FlatGeobuf..." -ForegroundColor Yellow
$sw.Restart()

ogr2ogr -f FlatGeobuf $WaterbodyFgb $GpkgPath NHDWaterbody -select "permanent_identifier,gnis_name,ftype,fcode,areasqkm" -nlt MULTIPOLYGON -dim XY -t_srs EPSG:4326 -progress --config GDAL_CACHEMAX 512

if ($LASTEXITCODE -ne 0) { Write-Error "NHDWaterbody export failed."; exit 1 }
$sw.Stop()
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss'))." -ForegroundColor Green

# Step 3: Convert to PMTiles

Write-Host ""
Write-Host "Step 3/3: Building PMTiles with tippecanoe (10-30 minutes)..." -ForegroundColor Yellow
$sw.Restart()

function ConvertToWslPath([string]$winPath) {
  $p = $winPath.Replace('\', '/')
  if ($p -match '^([A-Za-z]):(.+)') {
    $drive = $Matches[1].ToLower()
    $rest  = $Matches[2]
    return "/mnt/" + $drive + $rest
  }
  return $p
}

$WslOut      = ConvertToWslPath $OutFile
$WslFlowline = ConvertToWslPath $FlowlineFgb
$WslWaterbody = ConvertToWslPath $WaterbodyFgb

if ($UseDocker) {
  Write-Host "  Using Docker..."
  docker run --rm -v "${OutputDir}:/data" ghcr.io/felt/tippecanoe tippecanoe --output=$WslOut --minimum-zoom=5 --maximum-zoom=14 --no-tile-size-limit --force --drop-densest-as-needed -L "nhd_flowline:$WslFlowline" -L "nhd_waterbody:$WslWaterbody"
} else {
  Write-Host "  Using WSL tippecanoe..."
  wsl -- tippecanoe --output=$WslOut --minimum-zoom=5 --maximum-zoom=14 --no-tile-size-limit --force --drop-densest-as-needed -L "nhd_flowline:$WslFlowline" -L "nhd_waterbody:$WslWaterbody"
}

if ($LASTEXITCODE -ne 0) {
  Write-Error "tippecanoe failed."
  Write-Host "Install with: wsl -- sudo apt-get install -y tippecanoe"
  exit 1
}

$sw.Stop()
$SizeMb = [math]::Round((Get-Item $OutFile).Length / 1MB, 1)
Write-Host "  Done in $($sw.Elapsed.ToString('mm\:ss')). File: ${SizeMb} MB" -ForegroundColor Green

Remove-Item $FlowlineFgb  -ErrorAction SilentlyContinue
Remove-Item $WaterbodyFgb -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "=== Done ===" -ForegroundColor Cyan
Write-Host ""
Write-Host "Upload to R2:"
Write-Host "  npx wrangler r2 object put v1-watrways-data-pmtiles/$([System.IO.Path]::GetFileName($OutFile)) --file '$OutFile' --remote"
