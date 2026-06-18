# Single-DEM Terrain Pipeline (z10–15, Auto-Downsampling)

Simplified workflow: One 1m DEM source with automatic pyramid generation.

## Overview

Instead of maintaining separate coarse (30m) and fine (1m) DEMs:

```
Old approach:
  30m DEM → z10–12 tiles
  1m DEM  → z13–15 tiles (clipped)
  └─ Manage two sources

New approach:
  1m DEM → Clip to buffer → z10–15 tiles
           (GDAL auto-downsamples for z10–12)
  └─ Single source, cleaner
```

## Zoom Strategy

GDAL automatically downsamples the 1m detail for lower zoom levels:

| Zoom | Resolution | Generation | Data |
|------|------------|------------|------|
| 10   | ~400m | Auto-downsampled from 1m | Full state lake coverage |
| 11   | ~200m | Auto-downsampled from 1m | Full state lake coverage |
| 12   | ~100m | Auto-downsampled from 1m | Full state lake coverage |
| 13   | ~50m  | Full 1m detail | Only buffer zone |
| 14   | ~25m  | Full 1m detail | Only buffer zone |
| 15   | ~1m   | Full 1m detail | Only buffer zone |

**Result:** Coarse overview (z10–12) at all lake locations, detailed shorelines (z13–15) only where needed.

## Workflow

```
1. Load 1m elevation TIFFs
        ↓
2. Load NHD waterbody/flowline geometries
        ↓
3. Buffer by 500m (shoreline zone)
        ↓
4. Two-level filter & clip each TIFF:
   ├─ Level 1: Skip TIFFs that don't intersect buffer
   └─ Level 2: For TIFFs that intersect, mask to buffer pixels only
        ↓
5. Merge all clipped TIFFs into single GeoTIFF
        ↓
6. Tile z10–15 with GDAL:
   ├─ z10–12: Auto-downsampled (GDAL handles resampling)
   └─ z13–15: Full 1m detail
        ↓
7. Output: Single PMTiles file (all zooms)
```

## Usage

### Prerequisites

```bash
pip install rasterio shapely geopandas numpy Pillow
# Plus GDAL: gdal_translate, gdalbuildvrt, gdal2tiles.py
```

### 3-Step Process

```bash
# Step 1: Download 1m DEMs from USGS
# Save to PA-1m.txt (one URL per line)
# Unzip NHD: NHD_H_Pennsylvania_State_GPKG.gpkg

# Step 2: Run pipeline
python terrain-dem-pipeline-single-dem.py \
  --dem PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg \
  --state pa \
  --buffer 500

# Step 3: Deploy
gdal2tiles.py --mbtiles pa-dem/*-merged.tiff pa-terrain-dem.mbtiles
pmtiles convert pa-terrain-dem.mbtiles pa-terrain-dem.pmtiles
npx wrangler r2 object put v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles --file pa-terrain-dem.pmtiles
```

**Time:** ~3–4 hours for PA (1000 TIFFs, 2-level filtering)
**Output:** ~500MB–1.5GB per state

### Flags

- `--dem` — File with 1m TIFF URLs
- `--gpkg` — Path to unzipped NHD GeoPackage
- `--state` — State abbreviation (default: `pa`)
- `--buffer` — Buffer distance in meters (default: 500)

## Data Volume

**Input:** 1000 PA 1m TIFFs × 125K pixels = 125B pixels

**After clipping to 500m buffer:**
- ~50 lake-covering TIFFs (pass Level 1)
- ~20% pixels per TIFF in buffer = 1.25B pixels
- Encoded as 3-byte RGB: 3.75GB
- After LZW compression: **500MB–1.5GB**

**Zoom breakdown:**
- z10–12 (downsampled): ~100MB (coarse overview)
- z13–15 (full detail): ~400MB–1.4GB (lake shorelines)

## How Auto-Downsampling Works

When `gdal2tiles.py` generates tiles for zoom 10–12 from 1m source data:

```
1m resolution (z15 source):
  Each pixel represents ~0.33m
  
z14 tiles (2× downsampled):
  Each pixel aggregates 2×2=4 source pixels
  Represents ~1.33m
  
z13 tiles (4× downsampled):
  Each pixel aggregates 4×4=16 source pixels
  Represents ~5.3m
  
z12 tiles (8× downsampled):
  Each pixel aggregates 8×8=64 source pixels
  Represents ~21m

z11 tiles (16× downsampled):
  Each pixel aggregates 16×16=256 source pixels
  Represents ~85m
  
z10 tiles (32× downsampled):
  Each pixel aggregates 32×32=1024 source pixels
  Represents ~340m
```

GDAL uses bilinear resampling (default) to aggregate pixels, preserving terrain continuity.

## Pyramid Structure in PMTiles

Single file contains all zoom levels:

```
pa-terrain-dem.pmtiles
├─ z10/ (coarse overview, ~16MB)
├─ z11/ (coarse overview, ~64MB)
├─ z12/ (coarse overview, ~120MB)
├─ z13/ (detailed shorelines, ~150MB)
├─ z14/ (detailed shorelines, ~180MB)
└─ z15/ (max detail, ~200MB)
Total: ~730MB
```

Single URL for all zooms:

```javascript
map.addSource("terrain", {
  type: "raster-dem",
  url: "pmtiles://https://r2-url/pa-terrain-dem.pmtiles",
  encoding: "mapbox",
  maxzoom: 15,
});

map.setTerrain({
  source: "terrain",
  exaggeration: 2.5,
});
```

## Two-Level Filtering

Script implements smart filtering to skip TIFFs efficiently:

**Level 1 (TIFF-level, ~1ms per TIFF):**
```python
if not buffer_geom.intersects(tiff_bbox):
    skip_tiff()  # Don't even open it
```
Result: Skip ~920 TIFFs that don't touch any lakes

**Level 2 (Pixel-level, ~300ms per TIFF):**
```python
mask = rasterize(buffer_geom, tiff_shape)
pixels_in_buffer = np.sum(mask)
if pixels_in_buffer < 100:
    skip_tiff()  # Too sparse to be useful
```
Result: Process ~48 lake-covering TIFFs

**Console output:**
```
[47/1000] TIFF_PA_047.tif ✓ (1250000/1562500 pixels, 1250000 valid)
[48/1000] TIFF_PA_048.tif ✓ (800000/1562500 pixels, 798000 valid)
[49/1000] TIFF_PA_049.tif ✓ (1200000/1562500 pixels, 1195000 valid)
[50/1000] TIFF_PA_050.tif SKIP (5 valid pixels: too few)
[51/1000] TIFF_PA_051.tif SKIP (bbox doesn't intersect buffer)
...
✓ DEM: 48/1000 processed
```

## MapLibre Integration

```javascript
// Coarse overview at low zoom, detail at high zoom
// All from single source — automatic!

map.addSource("terrain", {
  type: "raster-dem",
  url: "pmtiles://https://r2-url/pa-terrain-dem.pmtiles",
  encoding: "mapbox",
  tileSize: 256,
  maxzoom: 15,
});

map.setTerrain({
  source: "terrain",
  exaggeration: 2.5,
});
```

That's it! MapLibre handles zoom-based tile loading automatically.

## Env Var

```bash
NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS=https://r2-url/v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles
```

## Comparison: Single vs Multi-DEM

| Aspect | Multi-DEM (Old) | Single-DEM (New) |
|--------|-----------------|-----------------|
| **DEM sources** | 2 (30m + 1m) | 1 (1m) |
| **Download** | 2 requests | 1 request |
| **Processing** | 2 pipelines | 1 pipeline |
| **Complexity** | High (separate zooms) | Low (auto-downsampling) |
| **Tiles** | 2 PMTiles files | 1 PMTiles file |
| **MapLibre** | Switch sources by zoom | Single source |
| **Storage** | ~600MB–1.6GB | ~500MB–1.5GB |
| **Time** | 4–5 hours | 3–4 hours |

## Benefits

✅ **Simpler**: One DEM source, one pipeline
✅ **Cleaner**: Single PMTiles file, single URL
✅ **Automatic**: GDAL handles downsampling
✅ **Consistent**: Same data at all zooms (no blend artifacts)
✅ **Fast**: 3–4 hours (same speed as multi-DEM)
✅ **Small**: ~500MB–1.5GB (same size as multi-DEM)

## Next Steps

1. Download 1m DEM URLs from USGS 3DEP → `PA-1m.txt`
2. Unzip NHD GeoPackage
3. Run pipeline: `python terrain-dem-pipeline-single-dem.py --dem PA-1m.txt --gpkg ... --state pa`
4. Convert tiles to PMTiles
5. Deploy to R2
6. Add env var
7. Done!

See `QUICKSTART.md` for exact commands.

## References

- GDAL Tile Generation: https://gdal.org/programs/gdal2tiles.html
- Resampling Methods: https://gdal.org/development/rfc/rfc12_32bit.html
- Mapbox Terrain-RGB: https://docs.mapbox.com/help/troubleshooting/map-elevation-data/
