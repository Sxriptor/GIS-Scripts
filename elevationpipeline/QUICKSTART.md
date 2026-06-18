# Elevation Pipeline Quick Start

## Single-DEM Pipeline (z10–15, Auto-Downsampling) ⭐ RECOMMENDED

One 1m DEM source. GDAL auto-downsamples for z10–12, uses full detail for z13–15.

### Prerequisites

```bash
pip install rasterio shapely geopandas numpy Pillow
# Plus GDAL: gdal_translate, gdalbuildvrt, gdal2tiles.py
```

### 3-Step Process

**Option A: Single-threaded (simple)**
```bash
# Step 1: Download 1m DEM list from USGS
# Save to PA-1m.txt (one TIFF URL per line)
# Unzip NHD: NHD_H_Pennsylvania_State_GPKG.gpkg

# Step 2: Run pipeline (clips to shoreline buffer, generates z10–15 pyramid)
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
**Time:** ~30 minutes (1000 TIFFs)

---

**Option B: Parallel workers (recommended, 3× faster)**
```bash
# Same as Option A, but add --workers flag
python terrain-dem-pipeline-single-dem.py \
  --dem PA-1m.txt \
  --gpkg NHD_H_Pennsylvania_State_GPKG/NHD_H_Pennsylvania_State_GPKG.gpkg \
  --state pa \
  --workers 4     # ← Use 4 parallel workers
```
**Time:** ~10 minutes (1000 TIFFs)

---

**Output:** ~500MB–1.5GB per state (single file, all zooms)

### How It Works (Under the Hood)

```
Three-step filtering (happens inside script):

Step 1: Read TIFF metadata/bounds (fast, 1ms per TIFF)
Step 2: Skip 90% of TIFFs that don't touch water (no I/O!)
Step 3: Only read raster from relevant TIFFs (300ms per TIFF)

Result: Process ~48 lake TIFFs from 1000+ input files
With 4 workers: 3× faster (~10 minutes vs ~30 minutes)
```

**Env var:**
```bash
NEXT_PUBLIC_LAND_TOPOGRAPHY_URLS=https://r2-url/v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles
```

### How It Works

```
z10–12: Auto-downsampled from 1m
        ↓
        Full state coverage at coarse resolution
        Regional overview while zooming
        
z13–15: Full 1m detail
        ↓
        Only lake shoreline areas (clipped to NHD buffer)
        Detailed terrain for lake navigation
```

---

## Option 2: Point Extraction (Full Zoom Range 4–18) [Slower]

### Prerequisites

```bash
pip install rasterio numpy scipy Pillow
```

### 4-step process

```bash
# Step 1: Extract elevation points from TIFFs
python elevationpipe.py PA.txt --workers 4
# Output: PA-elevation_points.json (~4–8GB)

# Step 2: Interpolate points to Terrain-RGB tiles
python build_dem.py PA-elevation_points.json PA-elevation-dem.mbtiles
# Output: PA-elevation-dem.mbtiles

# Step 3: Convert to PMTiles
pmtiles convert PA-elevation-dem.mbtiles PA-elevation-dem.pmtiles
# Output: PA-elevation-dem.pmtiles (~4GB+)

# Step 4: Deploy
npx wrangler r2 object put v1-watrways-data-pmtiles/pa-elevation-dem.pmtiles --file pa-elevation-dem.pmtiles
```

**Time:** ~24–48 hours for PA (point extraction is slow)
**Output:** ~4GB+ per state

---

---

## MapLibre Integration

```javascript
// Single source, automatic zoom-based tiling
map.addSource("terrain", {
  type: "raster-dem",
  url: "pmtiles://https://r2-url/pa-terrain-dem.pmtiles",
  encoding: "mapbox",
  tileSize: 256,
  maxzoom: 15,
});

map.setTerrain({
  source: "terrain",
  exaggeration: 2.5,  // Adjust for visibility
});
```

That's it! MapLibre automatically:
- Loads z10–12 tiles when zooming out (coarse overview)
- Loads z13–15 tiles when zooming in (detailed shorelines)

---

## Troubleshooting

### "gdalbuildvrt not found"
```bash
# macOS
brew install gdal

# Ubuntu
sudo apt-get install gdal-bin

# Windows (Conda)
conda install gdal
```

### "geopandas not found"
```bash
pip install geopandas
```

### "No clipped GeoTIFFs found"
- Check TIFF bounds: `gdalinfo <tiff-url> | grep "Upper Left"`
- Ensure NHD buffer overlaps TIFF extent
- Verify state is correct

### TIFF opens but yields no pixels
- Buffer too small (try `--buffer 750`)
- TIFF is far from any lakes
- Check NHD data: is it loaded correctly?

---

## Why Single-DEM?

✅ **Simple**: One download, one pipeline
✅ **Fast**: 3–4 hours (same as multi-source)
✅ **Small**: ~500MB–1.5GB (same size)
✅ **Automatic**: GDAL downsampling, no manual zoom management
✅ **Consistent**: Single data source at all zooms

See `SINGLE_DEM_PIPELINE.md` for details on auto-downsampling.
