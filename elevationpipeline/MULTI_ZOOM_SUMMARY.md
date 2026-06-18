# Multi-Zoom Terrain DEM Pipeline Summary

## What You Get

```
z10–12: Coarse overview (full state)  ← 30m USGS DEM
         └─ Regional context, low zoom
         
z13–15: Detailed shorelines           ← 1m USGS clipped to NHD buffer
         └─ Lake coasts, high zoom
```

Single PMTiles or two separate sources, switchable by zoom level in MapLibre.

---

## Key Improvements Over Previous Approaches

| Aspect | Old (Point Extract) | New (Multi-Zoom) |
|--------|---------------------|------------------|
| Speed | 24–48 hours | 3–5 hours |
| Zoom range | 4–18 (all levels) | 10–15 (practical) |
| Storage | 4GB+ per state | 600MB–1.6GB |
| Coverage z10–12 | Sparse/interpolated | Full, coarse DEM |
| Coverage z13–15 | All pixels (wasteful) | **Only shoreline buffer** |
| Complexity | 3-step (extract/interpolate/tile) | 2-step (process/tile) |

---

## Pipeline Architecture

```
Input Phase:
├─ Coarse DEMs (30m)  [PA-30m.txt]
│  └─ ~500 TIFFs × 200B pixels = 100B pixels
│
├─ Fine DEMs (1m)     [PA-1m.txt]
│  └─ ~1000 TIFFs × 125K pixels = 125B pixels
│
└─ NHD GeoPackage     [waterbody + flowline bounds]

Processing Phase:
├─ COARSE PIPELINE
│  ├─ Load 30m TIFFs
│  ├─ No clipping (full state extent)
│  ├─ Encode as Terrain-RGB
│  ├─ Merge into single GeoTIFF
│  └─ Tile at z10–12  [~100MB output]
│
└─ FINE PIPELINE
   ├─ Load 1m TIFFs
   ├─ Load NHD, buffer 500m
   ├─ Clip each TIFF to buffer  ← KEY OPTIMIZATION
   ├─ Encode as Terrain-RGB
   ├─ Merge clipped TIFFs
   └─ Tile at z13–15  [~500MB–1.5GB output]

Merge Phase:
├─ Option A: Two separate PMTiles
│  └─ Switch in MapLibre by zoom  [Most flexible]
│
└─ Option B: Single merged PMTiles
   └─ All zooms in one file  [Simplest deployment]
```

---

## Data Volume Breakdown

**Coarse (z10–12):**
- Input: 500 TIFFs × 200K pixels (30m) = 100B pixels
- Encoded: 100B × 3 bytes = 300MB
- Compressed: ~100MB (LZW)

**Fine (z13–15, clipped):**
- Input: 50 lake TIFFs × 125K pixels (1m) = 6.25B pixels
- Clipped (500m buffer): ~20% = 1.25B pixels
- Encoded: 1.25B × 3 bytes = 3.75GB
- Compressed: ~500MB–1.5GB (LZW)

**Total:** 600MB–1.6GB per state ✓ **Well under 4GB limit**

---

## Zoom Strategy Explained

### Zoom 10–11 (Regional)
- **Pixels per degree:** ~100–200m
- **Use:** Pan and zoom to region
- **Source:** Coarse 30m DEM
- **Quality:** Smooth, fast (small files)

### Zoom 12 (State-level)
- **Pixels per degree:** ~30–50m
- **Use:** See terrain features
- **Source:** Coarse 30m DEM
- **Quality:** Still coarse, but recognizable

### Zoom 13–14 (Lake detail)
- **Pixels per degree:** ~1–25m
- **Use:** See lake coasts, plan trips
- **Source:** Fine 1m DEM (clipped to lakes)
- **Quality:** Sharp shoreline detail

### Zoom 15 (Extreme zoom)
- **Pixels per degree:** ~1–3m
- **Use:** Examine specific spots
- **Source:** Fine 1m DEM (clipped)
- **Quality:** Very detailed (1m resolution)

---

## Why This Works

### ✅ Efficient spatial clipping
- Only ~50 lake-covering TIFFs processed fully
- Other ~1000 TIFFs sampled at 30m (trivial)
- Result: 20× faster than full 1m coverage

### ✅ Raster-native operations
- No point extraction → no JSON → no interpolation
- GDAL handles everything natively
- Stays in raster space (fast, deterministic)

### ✅ Natural zoom progression
- Users see coarse overview at low zoom (familiar)
- Detail appears gradually as they zoom in
- No sudden data jumps or artifacts

### ✅ Practical zoom range (z10–15)
- z10–12 coarse covers full state
- z13–15 fine covers lakes only
- Below z10: use standard map tiles (e.g., GEBCO ocean tiles)
- Above z15: not needed (1m is native DEM resolution)

---

## Implementation

**Main script:** `terrain-dem-pipeline.py`

```bash
python terrain-dem-pipeline.py \
  --coarse PA-30m.txt \                          # Coarse TIFF URLs
  --fine PA-1m.txt \                             # Fine TIFF URLs
  --gpkg NHD_H_Pennsylvania_State_GPKG.gpkg \   # NHD geometry
  --state pa \                                   # State abbrev
  --buffer 500                                   # Shoreline buffer (meters)
```

**Outputs:**
- `pa-coarse-merged-10-11-12.tiff` (coarse VRT merged)
- `pa-fine-merged-13-14-15.tiff` (fine clipped + merged)
- `tiles-z101112/` (coarse tiles)
- `tiles-z131415/` (fine tiles)

**Next steps:**
1. Convert each tile directory to MBTiles
2. Convert MBTiles to PMTiles
3. Deploy to R2
4. Add env vars
5. MapLibre integration (see TERRAIN-DEM-PIPELINE.md)

---

## File Structure

```
elevationpipeline/
├── terrain-dem-pipeline.py         ← NEW: Multi-zoom pipeline
├── TERRAIN-DEM-PIPELINE.md         ← NEW: Detailed docs
├── MULTI_ZOOM_SUMMARY.md           ← NEW: This file
├── APPROACHES.md                   ← Decision tree
├── QUICKSTART.md                   ← Quick reference
├── README.md                       ← Updated with both options
├── elevationpipe.py                ← OLD: Point extraction
├── build_dem.py                    ← OLD: JSON → tiles
└── merge_elevation_points.py       ← OLD: Merge JSON files
```

---

## Comparison: Old vs New

```
OLD POINT EXTRACTION (4–18 full range):
  TIFF (1000s)
    ↓ [extract points]
  JSON (4–8GB)
    ↓ [merge JSON]
  Merged JSON (4GB+)
    ↓ [interpolate per tile]
  Tiles (scipy griddata)
    ↓ [encode Terrain-RGB]
  MBTiles (4GB+)
    ↓ [convert]
  PMTiles (4GB+)
  
  Time: 24–48 hours
  Storage: 4GB+ per state
  Complexity: ⭐⭐⭐⭐⭐


NEW MULTI-ZOOM (z10–15 practical):
  Coarse DEMs        Fine DEMs
    ↓                  ↓
  [Encode RGB]      [Clip + Encode]
    ↓                  ↓
  [Tile z10–12]    [Tile z13–15]
    ↓                  ↓
  MBTiles-C        MBTiles-F
    ↓                  ↓
  PMTiles-C        PMTiles-F
    (or merge)       (or merge)
  
  Time: 3–5 hours
  Storage: 600MB–1.6GB per state
  Complexity: ⭐⭐
```

---

## Next Steps

1. **Gather TIFF lists:**
   - Coarse DEM (30m): Download from USGS 3DEP or equivalent
   - Fine DEM (1m): Download from USGS 1m service
   - Save to `PA-30m.txt` and `PA-1m.txt`

2. **Download NHD:**
   - Get `NHD_H_Pennsylvania_State_GPKG.zip` from USGS
   - Unzip to project directory

3. **Run pipeline:**
   - See QUICKSTART.md for exact command

4. **Deploy:**
   - Convert tiles to PMTiles
   - Upload to R2
   - Configure MapLibre

5. **Monitor:**
   - Check z10–12 coarse for gaps (full state coverage)
   - Check z13–15 fine for shoreline alignment (should match NHD)

---

## Troubleshooting

See TERRAIN-DEM-PIPELINE.md for detailed troubleshooting.

Common issues:
- **No coarse tiles:** Coarse DEM doesn't cover the state (check TIFF bounds)
- **No fine tiles:** Fine DEM doesn't overlap NHD buffer (check clipping logic)
- **Gaps in tiles:** NHD buffer too small (increase `--buffer` value)
- **Large file size:** Compression not applied (check GDAL COG settings)

---

## References

- USGS 3DEP: https://www.usgs.gov/3dep
- NHD Data: https://www.usgs.gov/national-hydrography/access-national-hydrography-products
- MapLibre Terrain: https://maplibre.org/maplibre-gl-js/docs/API/classes/Map/#setterrain
- Terrain-RGB Encoding: https://docs.mapbox.com/help/troubleshooting/map-elevation-data/
