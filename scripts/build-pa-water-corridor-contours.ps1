param(
  [Parameter(Mandatory = $true)]
  [string]$InputDir,
  [string]$OutputDir = (Join-Path $PSScriptRoot "..\contour_tiles"),
  [string]$ContourName = "pa-water-corridor-contours",
  [string]$NhdGpkgPath = (Join-Path $PSScriptRoot "..\NHD_H_Pennsylvania_State_GPKG\NHD_H_Pennsylvania_State_GPKG.gpkg"),
  [double]$FlowlineBufferMeters = 90,
  [double]$WaterbodyBufferMeters = 35,
  [double]$ContourIntervalMeters = 2,
  [int]$IndexEvery = 5,
  [int]$MinZoom = 11,
  [int]$MaxZoom = 14,
  [switch]$UseDocker
)

$requiredCommands = @("ogr2ogr", "gdalbuildvrt", "gdalwarp", "gdal_contour")
foreach ($command in $requiredCommands) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
    Write-Error "$command not found on PATH."
    exit 1
  }
}

$resolvedInputDir = (Resolve-Path $InputDir).Path
$resolvedNhdGpkgPath = (Resolve-Path $NhdGpkgPath).Path
$outputRoot = (New-Item -ItemType Directory -Force -Path $OutputDir).FullName
$workspace = Join-Path $outputRoot $ContourName

New-Item -ItemType Directory -Force -Path $workspace | Out-Null

$sourceFiles = Get-ChildItem -Path $resolvedInputDir -Recurse -File |
  Where-Object { $_.Extension -in @(".tif", ".tiff", ".img") } |
  Select-Object -ExpandProperty FullName

if (-not $sourceFiles -or $sourceFiles.Count -eq 0) {
  Write-Error "No DEM rasters found under $resolvedInputDir"
  exit 1
}

$vrtPath = Join-Path $workspace "$ContourName.vrt"
$corridorPath = Join-Path $workspace "$ContourName-corridor.gpkg"
$clippedPath = Join-Path $workspace "$ContourName-corridor-3857.tif"
$contoursGpkg = Join-Path $workspace "$ContourName.gpkg"
$contoursFgb = Join-Path $workspace "$ContourName.fgb"
$pmtilesPath = Join-Path $workspace "$ContourName.pmtiles"

$flowlineSql = @"
SELECT
  ST_Multi(ST_Buffer(ST_Transform(SHAPE, 3857), $FlowlineBufferMeters)) AS geom,
  permanent_identifier,
  'flowline' AS source_type
FROM NHDFlowline
WHERE innetwork = 1
"@

$waterbodySql = @"
SELECT
  ST_Multi(ST_Buffer(ST_Transform(SHAPE, 3857), $WaterbodyBufferMeters)) AS geom,
  permanent_identifier,
  'waterbody' AS source_type
FROM NHDWaterbody
"@

Write-Host ""
Write-Host "=== Build PA Water Corridor Contours ===" -ForegroundColor Cyan
Write-Host "Input DEMs           : $($sourceFiles.Count)"
Write-Host "Contour interval (m) : $ContourIntervalMeters"
Write-Host "Index every          : $IndexEvery"
Write-Host "Output dir           : $workspace"
Write-Host ""

Write-Host "Step 1/6: Building DEM VRT mosaic..." -ForegroundColor Yellow
if (Test-Path $vrtPath) { Remove-Item $vrtPath -Force }
gdalbuildvrt $vrtPath $sourceFiles
if ($LASTEXITCODE -ne 0) { Write-Error "gdalbuildvrt failed."; exit 1 }

Write-Host "Step 2/6: Building buffered PA water corridor mask..." -ForegroundColor Yellow
if (Test-Path $corridorPath) { Remove-Item $corridorPath -Force }
ogr2ogr -f GPKG $corridorPath $resolvedNhdGpkgPath -dialect SQLITE -sql $flowlineSql -nln river_corridor -nlt MULTIPOLYGON
if ($LASTEXITCODE -ne 0) { Write-Error "Flowline corridor export failed."; exit 1 }
ogr2ogr -f GPKG $corridorPath $resolvedNhdGpkgPath -dialect SQLITE -sql $waterbodySql -nln river_corridor -nlt MULTIPOLYGON -append -update
if ($LASTEXITCODE -ne 0) { Write-Error "Waterbody corridor export failed."; exit 1 }

Write-Host "Step 3/6: Warping and clipping DEM to corridor..." -ForegroundColor Yellow
if (Test-Path $clippedPath) { Remove-Item $clippedPath -Force }
gdalwarp `
  -overwrite `
  -t_srs EPSG:3857 `
  -r bilinear `
  -cutline $corridorPath `
  -cl river_corridor `
  -crop_to_cutline `
  -multi `
  -wo CUTLINE_ALL_TOUCHED=TRUE `
  -dstnodata -9999 `
  -co TILED=YES `
  -co COMPRESS=DEFLATE `
  -co BIGTIFF=IF_SAFER `
  $vrtPath `
  $clippedPath
if ($LASTEXITCODE -ne 0) { Write-Error "gdalwarp clipping failed."; exit 1 }

Write-Host "Step 4/6: Generating contour vectors..." -ForegroundColor Yellow
if (Test-Path $contoursGpkg) { Remove-Item $contoursGpkg -Force }
gdal_contour `
  -a elev_m `
  -i $ContourIntervalMeters `
  -f GPKG `
  $clippedPath `
  $contoursGpkg `
  contours
if ($LASTEXITCODE -ne 0) { Write-Error "gdal_contour failed."; exit 1 }

Write-Host "Step 5/6: Preparing contour attributes..." -ForegroundColor Yellow
if (Test-Path $contoursFgb) { Remove-Item $contoursFgb -Force }
$attributeSql = @"
SELECT
  geom,
  elev_m,
  CAST(ROUND(elev_m) AS INTEGER) AS elev_m_rounded,
  CASE
    WHEN ABS((CAST(ROUND(elev_m) AS INTEGER) % CAST($($ContourIntervalMeters * $IndexEvery) AS INTEGER))) = 0 THEN 1
    ELSE 0
  END AS is_index
FROM contours
WHERE elev_m IS NOT NULL
"@
ogr2ogr -f FlatGeobuf $contoursFgb $contoursGpkg -dialect SQLITE -sql $attributeSql -nln contours -nlt MULTILINESTRING
if ($LASTEXITCODE -ne 0) { Write-Error "Contour attribute export failed."; exit 1 }

Write-Host "Step 6/6: Building PMTiles..." -ForegroundColor Yellow

function ConvertToWslPath([string]$winPath) {
  $p = $winPath.Replace('\', '/')
  if ($p -match '^([A-Za-z]):(.+)') {
    $drive = $Matches[1].ToLower()
    $rest  = $Matches[2]
    return "/mnt/" + $drive + $rest
  }
  return $p
}

$wslOut = ConvertToWslPath $pmtilesPath
$wslContours = ConvertToWslPath $contoursFgb

if ($UseDocker) {
  docker run --rm -v "${workspace}:/data" ghcr.io/felt/tippecanoe `
    tippecanoe `
    --output=$wslOut `
    --minimum-zoom=$MinZoom `
    --maximum-zoom=$MaxZoom `
    --drop-densest-as-needed `
    --extend-zooms-if-still-dropping `
    --force `
    --layer=contours `
    $wslContours
} else {
  wsl -- tippecanoe `
    --output=$wslOut `
    --minimum-zoom=$MinZoom `
    --maximum-zoom=$MaxZoom `
    --drop-densest-as-needed `
    --extend-zooms-if-still-dropping `
    --force `
    --layer=contours `
    $wslContours
}

if ($LASTEXITCODE -ne 0) {
  Write-Error "tippecanoe failed."
  Write-Host "Install with: wsl -- sudo apt-get install -y tippecanoe"
  exit 1
}

$sizeMb = [math]::Round((Get-Item $pmtilesPath).Length / 1MB, 1)
Write-Host ""
Write-Host "=== Done ===" -ForegroundColor Cyan
Write-Host "PMTiles : $pmtilesPath (${sizeMb} MB)"
Write-Host ""
Write-Host "Upload:"
Write-Host "  node scripts/upload-r2-directory.mjs `"$workspace`" contours/$ContourName"
