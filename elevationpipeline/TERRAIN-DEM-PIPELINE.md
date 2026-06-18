# Terrain DEM Pipeline (Raster Direct, Multi-Zoom)

Build terrain DEMs with **coarse overview (z10–12)** + **detailed shorelines (z13–15)** directly from USGS GeoTIFFs. No intermediate JSON.

## Zoom Strategy

| Zoom | Resolution | Source | Coverage | Use |
|------|------------|--------|----------|-----|
| 10–12 | 30m resampled | Coarse DEM (USGS 3DEP) | **Full state** | Regional context |
| 13–15 | 1m clipped | Fine DEM (USGS 1m) | **NHD buffer only** | Lake shorelines, detail |

## Approach

**Old workflow (single zoom):**
```
TIFF → Extract points → JSON → Render tiles → MBTiles → PMTiles
```

**New workflow (multi-zoom):**
```
Coarse DEMs (30m)  → Full extent → Tile z10–12  ─┐
                                                   ├→ Merge → Single MBTiles/PMTiles
Fine DEMs (1m)     → Clip to buffer → Tile z13–15 ┘
```

**Benefits:**
- 10–100× faster (raster operations are native to GDAL)
- No intermediate JSON (stays in raster space)
- Full zoom coverage (z10–15, not just z13–14)
- Coarse overview at low zoom + detailed shorelines at high zoom
- Smaller output (~1–2GB per state vs 4GB+ full range)

## Setup

### Prerequisites

- Python 3.8+
- GDAL tools on PATH: `gdal_translate`, `gdalbuildvrt`, `gdal2tiles.py`

### Install Python dependencies

```bash
pip install rasterio shapely geopandas numpy Pillow
```

## Usage: Multi-Zoom Pipeline

### 1. Download TIFF lists

You need two DEM sources:

**a) Coarse DEM (z10–12 overview)**
- USGS 3DEP 30-meter or equivalent
- One URL per line in `PA-30m.txt`
- Full state coverage (not clipped)

**b) Fine DEM (z13–15 shorelines)**
- USGS 1-meter DEM
- One URL per line in `PA-1m.txt`
- Will be clipped to NHD buffer

### 2. Prepare NHD

Unzip NHD GeoPackage:
```bash
unzip NHD_H_Pennsylvania_State_GPKG.zip
# Creates: NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg
```

### 3. Run pipeline

```bash
python terrain-dem-pipeline.py \
  --coarse PA-30m.txt \
  --fine PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg \
  --state pa \
  --buffer 500
```

**Flags:**
- `--coarse` — File with coarse DEM URLs (30m, for z10–12)
- `--fine` — File with fine DEM URLs (1m, for z13–15)
- `--gpkg` — Path to unzipped NHD GeoPackage
- `--state` — State abbreviation (default: `pa`)
- `--buffer` — Buffer distance in meters around shorelines (default: 500)

**Output:**
- Tile directories: `tiles-z101112/`, `tiles-z131415/`
- Temp GeoTIFFs for each zoom range

### 4. Merge tile sets

The pipeline creates separate tiles for coarse and fine. You have two options:

**Option A: Separate PMTiles (recommended for flexibility)**

```bash
# Convert each to MBTiles
gdal2tiles.py --mbtiles pa-coarse-merged-10-11-12.tiff pa-terrain-dem-coarse.mbtiles
gdal2tiles.py --mbtiles pa-fine-merged-13-14-15.tiff pa-terrain-dem-fine.mbtiles

# Convert to PMTiles
pmtiles convert pa-terrain-dem-coarse.mbtiles pa-terrain-dem-coarse.pmtiles
pmtiles convert pa-terrain-dem-fine.mbtiles pa-terrain-dem-fine.pmtiles

# Deploy both
npx wrangler r2 object put v1-watrways-data-pmtiles/pa-terrain-dem-coarse.pmtiles --file pa-terrain-dem-coarse.pmtiles
npx wrangler r2 object put v1-watrways-data-pmtiles/pa-terrain-dem-fine.pmtiles --file pa-terrain-dem-fine.pmtiles
```

**Option B: Single merged PMTiles (requires MBTiles merge tool)**

```bash
# Merge MBTiles (requires mb-util or similar)
mb-util --image-format=png merge pa-terrain-dem-coarse.mbtiles pa-terrain-dem-fine.mbtiles pa-terrain-dem.mbtiles
pmtiles convert pa-terrain-dem.mbtiles pa-terrain-dem.pmtiles
```

### 5. Add to env var

If using separate tiles:
```bash
# MapLibre will handle zoom-based switching (see integration below)
NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS_COARSE=https://r2-url/pa-terrain-dem-coarse.pmtiles
NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS_FINE=https://r2-url/pa-terrain-dem-fine.pmtiles
```

If merged into single PMTiles:
```bash
NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS=https://r2-url/pa-terrain-dem.pmtiles
```

## What the pipeline does

### Phase 1: Coarse DEM (z10–12, full extent)

1. Load coarse DEMs (30m USGS 3DEP or similar)
2. For each TIFF:
   - No clipping (use full extent)
   - Encode as Mapbox Terrain-RGB
   - Write as full-extent GeoTIFF
3. Merge all coarse TIFFs into single GeoTIFF
4. Tile at zoom 10–12 (coarse overview)

### Phase 2: Fine DEM (z13–15, NHD-clipped)

1. Load NHD geometries and buffer by ~500m
2. For each fine 1m TIFF:
   - Rasterize buffer mask to match TIFF resolution
   - Clip elevation to buffer zone
   - Encode as Mapbox Terrain-RGB
   - Write as clipped GeoTIFF
3. Merge all fine clipped TIFFs into single GeoTIFF
4. Tile at zoom 13–15 (detailed shorelines)

### Phase 3: Merge & Deploy

- Two tile sets (coarse + fine) with different zoom ranges
- Option A: Keep separate PMTiles + switch in MapLibre by zoom
- Option B: Merge into single PMTiles (requires mb-util or similar)

## Data volume estimate

**Coarse (z10–12):**
- ~500 PA TIFFs at 30m res
- ~200B pixels per TIFF (30m is 100× coarser than 1m)
- Full state coverage: ~100B pixels
- RGB: **300MB before compression → ~100MB after LZW**

**Fine (z13–15):**
- ~50 lake-covering 1m TIFFs
- ~20% pixels in 500m buffer: 1.25B pixels
- RGB: **3.75GB before compression → 500MB–1.5GB after LZW**

**Total:** ~600MB–1.6GB per state (vs 4GB+ for full 1m coverage)

## Zoom levels explained

| Zoom | Pixels | Use | Source |
|------|--------|-----|--------|
| 10–12 | ~100m–400m | Regional overview, low zoom | Coarse DEM (30m) |
| 13–15 | ~1m–50m | Lake detail, high zoom | Fine DEM (1m clipped) |

Users see:
- **Zoom out (10–12)**: Coarse terrain for regional context
- **Zoom in (13–15)**: Detailed shoreline elevation for lake activity

## Troubleshooting

**"gdal_translate not found"**
- Install GDAL: `conda install gdal` or `brew install gdal`
- Ensure it's on PATH: `gdal_translate --version`

**"No clipped GeoTIFFs found"**
- Buffer may not overlap TIFFs, or TIFFs are outside PA bounds
- Check TIFF coordinates: `gdalinfo <tiff-url> | grep "Upper Left"`

**"gdal2tiles.py not found"**
- Usually installed with GDAL: `which gdal2tiles.py`
- Or: `python -m osgeo_utils.gdal2tiles`

**"tippecanoe not found"**
- Install via WSL: `wsl -- sudo apt-get install -y tippecanoe`

## MapLibre integration

### Option A: Separate sources (recommended)

Switch between coarse and fine based on zoom level:

```javascript
// Add coarse source (z10–12)
map.addSource("terrain-coarse", {
  type: "raster-dem",
  url: "pmtiles://https://r2-url/pa-terrain-dem-coarse.pmtiles",
  encoding: "mapbox",
  tileSize: 256,
  maxzoom: 12,
});

// Add fine source (z13–15)
map.addSource("terrain-fine", {
  type: "raster-dem",
  url: "pmtiles://https://r2-url/pa-terrain-dem-fine.pmtiles",
  encoding: "mapbox",
  tileSize: 256,
  minzoom: 13,
  maxzoom: 15,
});

// Switch terrain source based on zoom
map.on("zoom", () => {
  const z = map.getZoom();
  const activeSource = z < 13 ? "terrain-coarse" : "terrain-fine";
  
  // Update terrain to use appropriate source
  map.setTerrain({
    source: activeSource,
    exaggeration: z < 13 ? 2.0 : 2.5,  // Coarser exaggeration at low zoom
  });
});

// Initial terrain
map.setTerrain({
  source: "terrain-coarse",
  exaggeration: 2.0,
});
```

### Option B: Single merged PMTiles

If you merged coarse + fine into one file:

```javascript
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

## Notes

- **No geometry duplication**: Each pixel stored once (not repeated across zoom levels)
- **CRS handling**: All inputs converted to EPSG:4326 (WGS84)
- **Nodata handling**: Pixels outside TIFF valid data set to 0 (water surface)
- **Compression**: LZW reduces size ~80% with no quality loss
- **Encoding**: Mapbox Terrain-RGB is standard for MapLibre; can swap to Terrarium if needed
