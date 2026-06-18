param(
  [Parameter(Mandatory = $true)]
  [string]$InputDir,
  [string]$OutputDir = (Join-Path $PSScriptRoot "..\terrain_tiles"),
  [string]$TerrainName = "pa-water-corridor",
  [string]$NhdGpkgPath = (Join-Path $PSScriptRoot "..\NHD_H_Pennsylvania_State_GPKG\NHD_H_Pennsylvania_State_GPKG.gpkg"),
  [double]$FlowlineBufferMeters = 90,
  [double]$WaterbodyBufferMeters = 35,
  [int]$MinZoom = 11,
  [int]$MaxZoom = 14,
  [string]$Resampling = "bilinear"
)

$requiredCommands = @("ogr2ogr", "gdalbuildvrt", "gdalwarp", "gdal2tiles.py", "rio")
foreach ($command in $requiredCommands) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
    Write-Error "$command not found on PATH."
    exit 1
  }
}

$resolvedInputDir = (Resolve-Path $InputDir).Path
$resolvedNhdGpkgPath = (Resolve-Path $NhdGpkgPath).Path
$outputRoot = (New-Item -ItemType Directory -Force -Path $OutputDir).FullName
$workspace = Join-Path $outputRoot $TerrainName
$tilesDir = Join-Path $workspace "tiles"

New-Item -ItemType Directory -Force -Path $workspace | Out-Null

$sourceFiles = Get-ChildItem -Path $resolvedInputDir -Recurse -File |
  Where-Object { $_.Extension -in @(".tif", ".tiff", ".img") } |
  Select-Object -ExpandProperty FullName

if (-not $sourceFiles -or $sourceFiles.Count -eq 0) {
  Write-Error "No DEM rasters found under $resolvedInputDir"
  exit 1
}

$vrtPath = Join-Path $workspace "$TerrainName.vrt"
$corridorPath = Join-Path $workspace "$TerrainName-corridor.gpkg"
$clippedPath = Join-Path $workspace "$TerrainName-corridor-3857.tif"
$rgbPath = Join-Path $workspace "$TerrainName-rgb.tif"
$tileJsonPath = Join-Path $workspace "tilejson.json"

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
Write-Host "=== Build PA Water Corridor Terrain Tiles ===" -ForegroundColor Cyan
Write-Host "Input DEMs            : $($sourceFiles.Count)"
Write-Host "NHD mask              : $resolvedNhdGpkgPath"
Write-Host "Flowline buffer (m)   : $FlowlineBufferMeters"
Write-Host "Waterbody buffer (m)  : $WaterbodyBufferMeters"
Write-Host "Output dir            : $workspace"
Write-Host ""

Write-Host "Step 1/5: Building DEM VRT mosaic..." -ForegroundColor Yellow
if (Test-Path $vrtPath) { Remove-Item $vrtPath -Force }
gdalbuildvrt $vrtPath $sourceFiles
if ($LASTEXITCODE -ne 0) { Write-Error "gdalbuildvrt failed."; exit 1 }

Write-Host "Step 2/5: Building buffered PA water corridor mask..." -ForegroundColor Yellow
if (Test-Path $corridorPath) { Remove-Item $corridorPath -Force }
ogr2ogr -f GPKG $corridorPath $resolvedNhdGpkgPath -dialect SQLITE -sql $flowlineSql -nln river_corridor -nlt MULTIPOLYGON
if ($LASTEXITCODE -ne 0) { Write-Error "Flowline corridor export failed."; exit 1 }
ogr2ogr -f GPKG $corridorPath $resolvedNhdGpkgPath -dialect SQLITE -sql $waterbodySql -nln river_corridor -nlt MULTIPOLYGON -append -update
if ($LASTEXITCODE -ne 0) { Write-Error "Waterbody corridor export failed."; exit 1 }

Write-Host "Step 3/5: Warping and clipping DEM to corridor..." -ForegroundColor Yellow
if (Test-Path $clippedPath) { Remove-Item $clippedPath -Force }
gdalwarp `
  -overwrite `
  -t_srs EPSG:3857 `
  -r $Resampling `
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

Write-Host "Step 4/5: Encoding Terrain-RGB..." -ForegroundColor Yellow
if (Test-Path $rgbPath) { Remove-Item $rgbPath -Force }
rio rgbify `
  -b -10000 `
  -i 0.1 `
  $clippedPath `
  $rgbPath
if ($LASTEXITCODE -ne 0) { Write-Error "rio rgbify failed."; exit 1 }

Write-Host "Step 5/5: Cutting close-zoom XYZ PNG tiles..." -ForegroundColor Yellow
if (Test-Path $tilesDir) { Remove-Item $tilesDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $tilesDir | Out-Null
gdal2tiles.py `
  --xyz `
  --zoom="$MinZoom-$MaxZoom" `
  --tilesize=256 `
  --resampling=$Resampling `
  --processes=8 `
  $rgbPath `
  $tilesDir
if ($LASTEXITCODE -ne 0) { Write-Error "gdal2tiles.py failed."; exit 1 }

$tileJson = @"
{
  "tilejson": "3.0.0",
  "name": "$TerrainName",
  "description": "USGS 3DEP DEM clipped to buffered Pennsylvania water corridors and encoded as Terrain-RGB PNG tiles.",
  "scheme": "xyz",
  "tiles": [
    "./tiles/{z}/{x}/{y}.png"
  ],
  "minzoom": $MinZoom,
  "maxzoom": $MaxZoom,
  "attribution": "USGS 3DEP, USGS NHD"
}
"@

Set-Content -Path $tileJsonPath -Value $tileJson -Encoding utf8

Write-Host ""
Write-Host "=== Done ===" -ForegroundColor Cyan
Write-Host "TileJSON: $tileJsonPath"
Write-Host "Tiles   : $tilesDir"
Write-Host ""
Write-Host "Next:"
Write-Host "  node scripts/upload-r2-directory.mjs `"$workspace`" terrain/$TerrainName"
Write-Host "  Set NEXT_PUBLIC_TERRAIN_DEM_TILEJSON to your uploaded tilejson.json URL"
Write-Host "  Set NEXT_PUBLIC_TERRAIN_MIN_ZOOM=$MinZoom"
