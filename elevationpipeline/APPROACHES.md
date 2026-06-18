# Elevation Pipeline: Two Approaches

## Quick Comparison

| Aspect | Terrain DEM (Raster Direct) | Point Extraction (Legacy) |
|--------|----------------------------|--------------------------|
| **Speed** | 10–100× faster | Baseline (slow) |
| **Output size** | 500MB–1.5GB per state | 4GB+ per state |
| **Zoom levels** | 13–14 only | 4–18 (full range) |
| **Data type** | Rasters (native to GDAL) | Points (interpolated) |
| **Use case** | Lake coasts, 3D terrain | Full analysis, custom zoom |
| **Implementation** | `terrain-dem-pipeline.py` | `elevationpipe.py` → `build_dem.py` |

---

## Approach 1: Terrain DEM (Raster Direct) ⭐ RECOMMENDED

### What it does

1. **Load NHD waterbody/flowline geometries** from GeoPackage
2. **Buffer by 500m** (shoreline buffer zone)
3. **Clip each TIFF** to the buffer region
4. **Encode clipped TIFF directly** as Terrain-RGB
5. **Merge all clipped TIFFs** into single GeoTIFF
6. **Tile to MBTiles/PMTiles** at zoom 13–14

### Workflow

```bash
# Single command
python terrain-dem-pipeline.py PA.txt NHD_H_Pennsylvania_State_GPKG.gpkg --state pa

# Then convert to PMTiles
pmtiles convert pa-terrain-dem.mbtiles pa-terrain-dem.pmtiles

# Deploy
npx wrangler r2 object put v1-watrways-data-pmtiles/pa-terrain-dem.pmtiles --file pa-terrain-dem.pmtiles
```

### Why it's faster

- **Raster operations are native to GDAL** — entire pipeline stays in raster space
- **No intermediate JSON** — eliminates point extraction overhead
- **Zoom 13–14 only** — fewer tiles to generate
- **Clipping happens during read** — doesn't waste time on pixels outside buffer

### Data volume

```
Input:  1000 PA TIFFs × 125K pixels each = 125B pixels
Buffer: ~50 lake TIFFs × 20% pixels in 500m buffer = 1.25B pixels
RGB:    1.25B pixels × 3 bytes = 3.75GB
Compressed (LZW): ~500MB–1.5GB per state
```

### Zoom levels explained

- **Zoom 13**: ~100m per pixel — good for seeing lake coasts
- **Zoom 14**: ~50m per pixel — detailed shoreline features
- **Below zoom 13**: Use USGS 3DEP base DEM (already deployed)

The combination gives users:
- Coarse terrain everywhere (USGS 3DEP)
- Detailed lake elevation at zoom 13–14 (your custom DEM)

### Best for

✅ Lake coasts in 3D terrain
✅ Zoom 13–14 detail only
✅ Fast turnaround (hours, not days)
✅ Small deployment footprint (<2GB)
✅ Direct raster-dem integration with MapLibre

### Trade-offs

❌ Can't zoom below 13 with elevation detail
❌ Only processes lake-adjacent TIFFs
❌ Custom zoom ranges require rebuild

---

## Approach 2: Point Extraction (Legacy)

### What it does

1. **Read TIFF pixels** as points
2. **Sample every Nth pixel** (SAMPLE_RATE=4 = every 4th pixel)
3. **Organize points by tile** (z/x/y)
4. **Output as JSON** (millions of points)
5. **Interpolate points** tile-by-tile to Terrain-RGB
6. **Render tiles** and package to MBTiles/PMTiles

### Workflow

```bash
# Option A: Single file
python elevationpipe.py PA.txt --workers 4
python build_dem.py PA-elevation_points.json PA-elevation-dem.mbtiles
pmtiles convert PA-elevation-dem.mbtiles PA-elevation-dem.pmtiles

# Option B: Parallel (for 1000+ TIFFs, split into 5 files)
python elevationpipe.py PA1.txt --workers 2 &
python elevationpipe.py PA2.txt --workers 2 &
# ... PA3, PA4, PA5
wait
python merge_elevation_points.py PA1-elevation_points.json ... PA-elevation_points.json
python build_dem.py PA-elevation_points.json PA-elevation-dem.mbtiles
pmtiles convert PA-elevation-dem.mbtiles PA-elevation-dem.pmtiles
```

### Why it's slower

- **Point extraction overhead** — reads every pixel, stores coordinates
- **Large intermediate JSON** — 4–8GB JSON files to merge
- **Interpolation cost** — scipy griddata per tile (slow)
- **Full zoom range** — generates 15 zoom levels (4–18)

### Data volume

```
Full TIFF set: 1000 PA TIFFs × 125K pixels = 125B points
SAMPLE_RATE=4: 125B ÷ 16 = 7.8B points
JSON size: 7.8B × 100 bytes/point = 780GB (before merge, per state)
MBTiles/PMTiles: 4GB+ per state
```

### Zoom levels

- Generates zoom **4–18** (all levels)
- Useful if users need to zoom out to regional view
- But elevation data is sparse at low zooms (upscaled from points)

### Best for

✅ Full zoom range (4–18)
✅ Custom point analysis
✅ If you need exact elevation at any zoom
✅ Detailed stream network analysis

### Trade-offs

❌ 10–100× slower than raster pipeline
❌ 4GB+ output per state
❌ Requires intermediate JSON storage (8GB+)
❌ Interpolation artifacts at low zoom (sparse points)
❌ No way to optimize for specific regions (lakes only)

---

## Decision Tree

```
Do you need zoom levels below 13?
├─ Yes → Use Point Extraction (full 4–18 range)
└─ No → Use Terrain DEM ✅

Do you need USGS 3DEP as fallback for low zoom?
├─ Yes → Use Terrain DEM ✅ (complement 3DEP at 13–14)
└─ No → Point Extraction (but more storage)

Is storage <2GB a requirement?
├─ Yes → Use Terrain DEM ✅ (~500MB–1.5GB)
└─ No → Either approach works

Do you need the pipeline in <24 hours?
├─ Yes → Use Terrain DEM ✅ (hours, not days)
└─ No → Point Extraction is acceptable
```

**Result:** In most cases, **Terrain DEM Pipeline** is the better choice.

---

## Implementation Notes

### Terrain DEM Pipeline

- Requires: `rasterio`, `shapely`, `geopandas`, GDAL tools
- NHD buffer is created with proper CRS handling (UTM → WGS84)
- Clipping preserves nodata correctly
- Terrain-RGB encoding matches MapLibre defaults
- Can be interrupted and resumed (temp GeoTIFFs saved)

### Point Extraction Pipeline

- Requires: `rasterio`, `numpy`, `scipy`, `Pillow`
- SAMPLE_RATE tunable (4 default, try 2–8)
- Can parallelize across split TIFF lists
- JSON merge step can be memory-intensive
- Interpolation uses scipy.griddata (linear/nearest)

---

## Migration Path

If you start with Terrain DEM and later need full zoom range:

1. Keep Terrain DEM (13–14) for lake detail
2. Add USGS 3DEP base DEM (all zooms) to MapLibre
3. At zoom ≥15, blend Terrain DEM with 3DEP
4. Only run Point Extraction if custom interpolation needed

This gives you the best of both worlds: **fast lake detail + complete coverage**.
