# Elevation / Terrain DEM Pipeline

Convert USGS 1-meter elevation TIFFs to PMTiles for 3D terrain.

## Two approaches

### Option 1: Terrain DEM Pipeline (Raster Direct) — RECOMMENDED

**Best for:** Lake coasts, terrain at zoom 13–14, fastest processing, smallest output

```bash
python terrain-dem-pipeline.py PA.txt NHD_H_Pennsylvania_State_GPKG.gpkg --state pa
pmtiles convert pa-terrain-dem.mbtiles pa-terrain-dem.pmtiles
```

**Benefits:**
- Works in raster space (native GDAL operations, 10–100× faster)
- No intermediate JSON
- Only samples pixels in 500m shoreline buffer
- Output: ~500MB–1.5GB per state (vs 4GB+ with point extraction)
- Zoom 13–14 only (acceptable for terrain detail; USGS 3DEP provides base)

**See:** `TERRAIN-DEM-PIPELINE.md`

### Option 2: Point Extraction Pipeline (Legacy)

**Best for:** Full zoom range (4–18), custom interpolation, detailed point analysis

#### Workflow

1. **Get TIFF URLs**: Download PA TIFF list from USGS 3DEP. Save to `PA.txt` — one URL per line.

2. **Convert TIFFs → elevation_points.json**

   Single file, sequential:
   ```bash
   python elevationpipe.py PA.txt
   ```

   Single file, parallel (recommended):
   ```bash
   python elevationpipe.py PA.txt --workers 4
   ```

   Multiple split files (if you have ~1000+ TIFFs):
   ```bash
   split -l 200 PA.txt PA   # Creates PA.aa, PA.ab, etc. (rename to PA1.txt, PA2.txt, etc.)
   python elevationpipe.py PA1.txt --workers 2 &
   python elevationpipe.py PA2.txt --workers 2 &
   # ... repeat for PA3.txt, PA4.txt, PA5.txt
   wait
   ```

3. **(If parallel) Merge JSON files**
   ```bash
   python merge_elevation_points.py PA1-elevation_points.json PA2-elevation_points.json PA3-elevation_points.json PA4-elevation_points.json PA5-elevation_points.json PA-elevation_points.json
   ```

4. **Build DEM MBTiles**
   ```bash
   python build_dem.py PA-elevation_points.json PA-elevation-dem.mbtiles
   ```

5. **Convert to PMTiles**
   ```bash
   pmtiles convert PA-elevation-dem.mbtiles PA-elevation-dem.pmtiles
   ```

6. **Deploy**
   ```bash
   npx wrangler r2 object put v1-watrways-data-pmtiles/PA-elevation-dem.pmtiles --file PA-elevation-dem.pmtiles
   ```

#### Notes
- `SAMPLE_RATE=4` in elevationpipe.py: sample every 4th pixel
- Higher `SAMPLE_RATE` = fewer points, faster processing
- Output: 4GB+ per state (full zoom range 4–18)
- Slower: processes millions of points

## Requirements

### Terrain DEM Pipeline
```bash
pip install rasterio shapely geopandas numpy Pillow
```
Plus GDAL tools: `gdal_translate`, `gdalbuildvrt`, `gdal2tiles.py`

### Point Extraction Pipeline
```bash
pip install rasterio numpy scipy Pillow
```

## Recommendation

**Use Terrain DEM Pipeline** unless you need:
- Full zoom range (4–18) — not just 13–14
- Custom interpolation of scattered elevation points
- Analysis of individual elevation samples

For lake coasts at zoom 13–14, it's **10× faster and 5× smaller**.
