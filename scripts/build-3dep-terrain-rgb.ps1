param(
  [Parameter(Mandatory = $true)]
  [string]$InputDir,
  [string]$OutputDir = (Join-Path $PSScriptRoot "..\terrain_tiles"),
  [string]$TerrainName = "usgs-3dep-terrain",
  [int]$MinZoom = 7,
  [int]$MaxZoom = 14,
  [string]$Resampling = "bilinear"
)

$requiredCommands = @("gdalbuildvrt", "gdalwarp", "gdal2tiles.py", "rio")
foreach ($command in $requiredCommands) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
    Write-Error "$command not found on PATH."
    exit 1
  }
}

$resolvedInputDir = (Resolve-Path $InputDir).Path
$outputRoot = (New-Item -ItemType Directory -Force -Path $OutputDir).FullName
$workspace = Join-Path $outputRoot $TerrainName
$tilesDir = Join-Path $workspace "tiles"

New-Item -ItemType Directory -Force -Path $workspace | Out-Null
New-Item -ItemType Directory -Force -Path $tilesDir | Out-Null

$sourceFiles = Get-ChildItem -Path $resolvedInputDir -Recurse -File |
  Where-Object { $_.Extension -in @(".tif", ".tiff", ".img") } |
  Select-Object -ExpandProperty FullName

if (-not $sourceFiles -or $sourceFiles.Count -eq 0) {
  Write-Error "No DEM rasters found under $resolvedInputDir"
  exit 1
}

$vrtPath = Join-Path $workspace "$TerrainName.vrt"
$warpedPath = Join-Path $workspace "$TerrainName-3857.tif"
$rgbPath = Join-Path $workspace "$TerrainName-rgb.tif"
$tileJsonPath = Join-Path $workspace "tilejson.json"

Write-Host ""
Write-Host "=== Build 3DEP Terrain RGB Tiles ===" -ForegroundColor Cyan
Write-Host "Input DEMs : $($sourceFiles.Count)"
Write-Host "Output dir : $workspace"
Write-Host ""

Write-Host "Step 1/4: Building VRT mosaic..." -ForegroundColor Yellow
if (Test-Path $vrtPath) { Remove-Item $vrtPath -Force }
gdalbuildvrt $vrtPath $sourceFiles
if ($LASTEXITCODE -ne 0) { Write-Error "gdalbuildvrt failed."; exit 1 }

Write-Host "Step 2/4: Warping DEM to Web Mercator..." -ForegroundColor Yellow
if (Test-Path $warpedPath) { Remove-Item $warpedPath -Force }
gdalwarp `
  -overwrite `
  -t_srs EPSG:3857 `
  -r $Resampling `
  -dstnodata -9999 `
  -co TILED=YES `
  -co COMPRESS=DEFLATE `
  -co BIGTIFF=IF_SAFER `
  $vrtPath `
  $warpedPath
if ($LASTEXITCODE -ne 0) { Write-Error "gdalwarp failed."; exit 1 }

Write-Host "Step 3/4: Encoding Terrain-RGB..." -ForegroundColor Yellow
if (Test-Path $rgbPath) { Remove-Item $rgbPath -Force }
rio rgbify `
  -b -10000 `
  -i 0.1 `
  $warpedPath `
  $rgbPath
if ($LASTEXITCODE -ne 0) { Write-Error "rio rgbify failed."; exit 1 }

Write-Host "Step 4/4: Cutting XYZ PNG tiles..." -ForegroundColor Yellow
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
  "description": "USGS 3DEP DEM converted to Terrain-RGB PNG tiles for MapLibre.",
  "scheme": "xyz",
  "tiles": [
    "./tiles/{z}/{x}/{y}.png"
  ],
  "minzoom": $MinZoom,
  "maxzoom": $MaxZoom,
  "attribution": "USGS 3DEP"
}
"@

Set-Content -Path $tileJsonPath -Value $tileJson -Encoding utf8

Write-Host ""
Write-Host "=== Done ===" -ForegroundColor Cyan
Write-Host "TileJSON: $tileJsonPath"
Write-Host "Tiles   : $tilesDir"
Write-Host ""
Write-Host "Upload example:"
Write-Host "  node scripts/upload-r2-directory.mjs `"$workspace`" terrain/$TerrainName"
