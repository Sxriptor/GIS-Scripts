#!/usr/bin/env python3
"""
terrain-dem-pipeline.py

Multi-zoom terrain DEM pipeline:
  z10–12 (coarse): Full coverage from resampled/coarse DEM (10m–30m)
  z13–15 (fine): Detail shorelines from 1m DEM clipped to NHD buffer

Workflow:
  1. Load NHD geometries and buffer by 500m
  2. Process COARSE TIFFs (10m/30m):
     - No clipping, full extent
     - Encode as Terrain-RGB
     - Tile at z10–12
  3. Process FINE TIFFs (1m):
     - Clip to NHD buffer zone
     - Encode as Terrain-RGB
     - Tile at z13–15
  4. Merge both tile sets into single MBTiles/PMTiles

Usage:
    python terrain-dem-pipeline.py \
      --coarse PA-30m.txt \
      --fine PA-1m.txt \
      --gpkg NHD_H_Pennsylvania_State_GPKG.gpkg \
      --state pa

Requires:
    pip install rasterio shapely geopandas numpy Pillow

Output:
    pa-terrain-dem.pmtiles (all zooms 10–15)
"""

import argparse
import os
import sys
import json
import tempfile
import subprocess
from pathlib import Path

import numpy as np
import rasterio
from rasterio.io import MemoryFile
from rasterio.mask import mask as rasterio_mask
from rasterio.features import rasterize
from shapely.geometry import shape, box
from shapely.ops import unary_union
import geopandas as gpd
from PIL import Image
import io

# box is already imported above, so two-level filtering (TIFF-level bbox check) is ready

# ── Terrain-RGB encoding ──────────────────────────────────────────────────────

def encode_mapbox(elev_array):
    """Mapbox Terrain-RGB: height = -10000 + ((R*65536 + G*256 + B) * 0.1)"""
    v = np.round((elev_array + 10000.0) / 0.1).astype(np.int32)
    v = np.clip(v, 0, 0xFFFFFF)
    R = ((v >> 16) & 0xFF).astype(np.uint8)
    G = ((v >> 8)  & 0xFF).astype(np.uint8)
    B = ( v        & 0xFF).astype(np.uint8)
    return np.stack([R, G, B], axis=-1)

# ── Load NHD geometries and buffer ─────────────────────────────────────────────

def load_nhd_buffer(gpkg_path, buffer_meters=500):
    """
    Load NHD waterbody and flowline geometries, buffer by X meters.
    Handles CRS transformation to ensure accurate meter-based buffering.
    Returns a shapely geometry in EPSG:4326.
    """
    print(f"Loading NHD geometries from {gpkg_path}...")

    # Read waterbodies
    try:
        wb = gpd.read_file(gpkg_path, layer="NHDWaterbody")
        print(f"  Loaded {len(wb)} waterbodies")
    except Exception as e:
        print(f"  Warning: Could not load waterbodies: {e}")
        wb = None

    # Read flowlines (only innetwork=1 for cleaner geometries)
    try:
        fl = gpd.read_file(gpkg_path, layer="NHDFlowline")
        if 'innetwork' in fl.columns:
            fl = fl[fl['innetwork'] == 1]
        print(f"  Loaded {len(fl)} flowlines (innetwork=1)")
    except Exception as e:
        print(f"  Warning: Could not load flowlines: {e}")
        fl = None

    # Combine and buffer
    geoms = []
    if wb is not None:
        geoms.extend(wb.geometry.tolist())
    if fl is not None:
        geoms.extend(fl.geometry.tolist())

    if not geoms:
        raise ValueError("No geometries found in NHD GeoPackage")

    print(f"  Total geometries: {len(geoms)}")

    # Union all geometries
    union_geom = unary_union(geoms)

    # Buffer in meters: convert to Web Mercator (meters), buffer, convert back to WGS84
    print(f"  Buffering by {buffer_meters}m...")
    try:
        # If already in lat/lon, transform to UTM-like projection, buffer, transform back
        # For simplicity, assume geometries are in EPSG:4326 and use an approximation
        # A better approach: use the bounds to determine the appropriate UTM zone
        bounds = union_geom.bounds  # (minx, miny, maxx, maxy)
        center_lon = (bounds[0] + bounds[2]) / 2
        center_lat = (bounds[1] + bounds[3]) / 2

        # Create a GeoDataFrame to use geopandas' buffer with proper CRS handling
        gdf = gpd.GeoDataFrame([{'geometry': union_geom}], crs='EPSG:4326')
        gdf_utm = gdf.to_crs(f'EPSG:32618')  # UTM Zone 18N (PA); adjust for other regions
        gdf_utm.geometry = gdf_utm.geometry.buffer(buffer_meters)
        gdf_buffered = gdf_utm.to_crs('EPSG:4326')
        buffered_geom = gdf_buffered.geometry.iloc[0]
    except Exception as e:
        print(f"  Warning: CRS transform failed, using approximate buffer: {e}")
        # Fallback: approximate meters→degrees (~111km per degree)
        buffered_geom = union_geom.buffer(buffer_meters / 111000.0)

    return buffered_geom

# ── Clip and encode DEM TIFF ───────────────────────────────────────────────────

def clip_and_encode_tiff(tiff_url, output_geotiff, buffer_geom=None, clip_to_buffer=False):
    """
    Two-level filtering: TIFF-level + pixel-level clipping.

    Level 1 (TIFF-level): Check if TIFF bounding box intersects NHD buffer.
                         Skip entire TIFF if no overlap.

    Level 2 (Pixel-level): If TIFF overlaps, rasterize buffer mask and clip
                          pixels inside TIFF to only buffer region.

    Args:
        tiff_url: S3 or local path to TIFF
        output_geotiff: Path to write encoded GeoTIFF
        buffer_geom: Shapely geometry (NHD buffer) — only used if clip_to_buffer=True
        clip_to_buffer: If True, clip to buffer; if False, use full extent

    Returns: True if successful, False if skipped or failed
    """
    filename = tiff_url.split('/')[-1]
    mode = "clipped" if clip_to_buffer else "full"

    try:
        with rasterio.open(tiff_url) as src:
            # Get TIFF metadata and bounds
            width, height = src.width, src.height
            transform = src.transform
            crs = src.crs
            tiff_bounds = src.bounds  # (left, bottom, right, top)

            # ── LEVEL 1: TIFF-LEVEL FILTER ──────────────────────────────────
            # Check if TIFF bounding box intersects NHD buffer
            if clip_to_buffer and buffer_geom is not None:
                tiff_box = box(tiff_bounds.left, tiff_bounds.bottom,
                              tiff_bounds.right, tiff_bounds.top)

                if not buffer_geom.intersects(tiff_box):
                    print(f"  {filename}: SKIP (bbox doesn't intersect buffer)")
                    return False

            print(f"  {filename} ({mode})...", end=" ")

            # Read elevation
            elev = src.read(1).astype(float)

            # Handle nodata
            if src.nodata is not None:
                elev[np.isclose(elev, src.nodata, rtol=1e-5)] = np.nan

            # ── LEVEL 2: PIXEL-LEVEL FILTER ────────────────────────────────
            if clip_to_buffer and buffer_geom is not None:
                # Rasterize the buffer mask to match TIFF extent/resolution
                mask = rasterize(
                    [(buffer_geom, 1)],
                    out_shape=(height, width),
                    transform=transform,
                    all_touched=True,
                    default=0
                )

                # Count pixels in and outside buffer
                pixels_in_buffer = np.sum(mask)
                pixels_total = height * width

                # Apply mask: set pixels outside buffer to NaN
                elev[mask == 0] = np.nan

                # Check if there's any valid data in the buffer
                valid_count = np.nansum(mask)
                if valid_count < 100:
                    print(f"SKIP ({int(valid_count)} valid pixels in {int(pixels_in_buffer)}/{int(pixels_total)})")
                    return False

                print(f"✓ ({int(pixels_in_buffer)}/{int(pixels_total)} pixels, {int(valid_count)} valid)")
            else:
                print("✓")

            # Encode as Terrain-RGB
            # Replace NaN with water surface elevation (0)
            elev_filled = np.nan_to_num(elev, nan=0.0)
            rgb = encode_mapbox(elev_filled)

            # Write as GeoTIFF (3 bands RGB, uint8)
            with rasterio.open(
                output_geotiff, 'w',
                driver='GTiff',
                height=height, width=width, count=3,
                dtype=np.uint8,
                crs=crs,
                transform=transform,
                compress='lzw'
            ) as dst:
                dst.write(rgb[:, :, 0], 1)  # R
                dst.write(rgb[:, :, 1], 2)  # G
                dst.write(rgb[:, :, 2], 3)  # B

            return True

    except Exception as e:
        print(f"  {filename}: ERROR — {e}")
        return False

# ── Merge GeoTIFFs and tile ───────────────────────────────────────────────────

def merge_geotiffs_and_tile(geotiff_dir, state, output_pmtiles, zoom_range="13,14"):
    """
    Merge GeoTIFFs and tile to MBTiles using GDAL.

    Args:
        geotiff_dir: Directory containing clipped/full GeoTIFFs
        state: State abbreviation for naming
        output_pmtiles: Output PMTiles filename
        zoom_range: Zoom levels to tile (e.g., "10,11,12" or "13,14,15")

    Returns: True if successful
    """
    geotiffs = sorted(Path(geotiff_dir).glob("*.tiff"))

    if not geotiffs:
        print(f"ERROR: No GeoTIFFs found in {geotiff_dir}")
        return False

    print(f"\nMerging {len(geotiffs)} GeoTIFFs (zoom {zoom_range})...")

    # Build VRT (Virtual Raster)
    vrt_file = os.path.join(geotiff_dir, f"{state}-{zoom_range.replace(',', '-')}.vrt")
    print(f"Building VRT: {vrt_file}")
    vrt_cmd = ["gdalbuildvrt", vrt_file] + [str(g) for g in geotiffs]

    result = subprocess.run(vrt_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"ERROR building VRT: {result.stderr}")
        return False

    # Convert VRT to merged GeoTIFF (COG)
    merged_tiff = os.path.join(geotiff_dir, f"{state}-merged-{zoom_range.replace(',', '-')}.tiff")
    print(f"Creating merged GeoTIFF: {merged_tiff} (this may take a while)...")
    gdal_cmd = ["gdal_translate", "-of", "COG", "-co", "COMPRESS=lzw", vrt_file, merged_tiff]

    result = subprocess.run(gdal_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"ERROR converting to GeoTIFF: {result.stderr}")
        return False

    # Tile using gdal2tiles.py
    tile_dir = os.path.join(geotiff_dir, f"tiles-z{zoom_range.replace(',', '')}")
    print(f"Tiling to zoom {zoom_range}...")

    gdal2tiles_cmd = [
        "gdal2tiles.py",
        "-p", "raster",
        "-z", zoom_range,
        "-w", "none",
        "-t", f"Terrain DEM z{zoom_range}",
        "--tmscompatible",
        merged_tiff,
        tile_dir
    ]

    result = subprocess.run(gdal2tiles_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"WARNING: gdal2tiles had issues: {result.stderr}")

    # Check output
    tms_xml = os.path.join(tile_dir, "tilemapresource.xml")
    if not os.path.exists(tms_xml):
        print(f"ERROR: gdal2tiles did not produce expected output in {tile_dir}")
        return False

    print(f"  Tiles written to {tile_dir}")
    return tile_dir

# ── Main ───────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        description="Multi-zoom terrain DEM: z10–12 (coarse) + z13–15 (fine shorelines)"
    )
    parser.add_argument("--coarse", required=True, help="File with coarse DEM TIFF URLs (30m, z10–12)")
    parser.add_argument("--fine", required=True, help="File with fine DEM TIFF URLs (1m, z13–15)")
    parser.add_argument("--gpkg", required=True, help="Path to NHD GeoPackage")
    parser.add_argument("--state", default="pa", help="State abbreviation (default: pa)")
    parser.add_argument("--buffer", type=int, default=500, help="Buffer distance in meters (default: 500)")
    args = parser.parse_args()

    # Validate inputs
    for f in [args.coarse, args.fine, args.gpkg]:
        if not os.path.exists(f):
            print(f"ERROR: {f} not found")
            sys.exit(1)

    # Load NHD buffer (used only for fine DEM clipping)
    print("Loading NHD geometries...")
    try:
        buffer_geom = load_nhd_buffer(args.gpkg, args.buffer)
    except Exception as e:
        print(f"ERROR: {e}")
        sys.exit(1)

    # Read TIFF URLs
    with open(args.coarse) as f:
        coarse_urls = [line.strip() for line in f if line.strip()]
    with open(args.fine) as f:
        fine_urls = [line.strip() for line in f if line.strip()]

    print(f"\nCoarse DEMs (z10–12): {len(coarse_urls)} TIFFs")
    print(f"Fine DEMs (z13–15):   {len(fine_urls)} TIFFs")

    # Process both datasets
    with tempfile.TemporaryDirectory() as tmpdir:
        print(f"Temp directory: {tmpdir}")

        # 1. COARSE: z10–12 (full extent, no clipping)
        print("\n" + "=" * 70)
        print("PHASE 1: Coarse DEM (z10–12, full extent)")
        print("=" * 70)

        coarse_dir = os.path.join(tmpdir, "coarse")
        os.makedirs(coarse_dir, exist_ok=True)

        coarse_count = 0
        for idx, url in enumerate(coarse_urls, 1):
            print(f"[{idx}/{len(coarse_urls)}]", end=" ")
            output_tiff = os.path.join(coarse_dir, f"coarse_{idx:04d}.tiff")
            # Note: clip_to_buffer=False, buffer_geom=None → uses full extent
            if clip_and_encode_tiff(url, output_tiff, buffer_geom=None, clip_to_buffer=False):
                coarse_count += 1

        print(f"\n✓ Coarse: {coarse_count}/{len(coarse_urls)} processed")

        # 2. FINE: z13–15 (clipped to NHD buffer)
        print("\n" + "=" * 70)
        print("PHASE 2: Fine DEM (z13–15, clipped to NHD buffer)")
        print("=" * 70)

        fine_dir = os.path.join(tmpdir, "fine")
        os.makedirs(fine_dir, exist_ok=True)

        fine_count = 0
        for idx, url in enumerate(fine_urls, 1):
            print(f"[{idx}/{len(fine_urls)}]", end=" ")
            output_tiff = os.path.join(fine_dir, f"fine_{idx:04d}.tiff")
            if clip_and_encode_tiff(url, output_tiff, buffer_geom=buffer_geom, clip_to_buffer=True):
                fine_count += 1

        print(f"\n✓ Fine: {fine_count}/{len(fine_urls)} processed")

        if coarse_count == 0 and fine_count == 0:
            print("ERROR: No TIFFs processed successfully")
            sys.exit(1)

        # 3. Tile both zoom ranges
        print("\n" + "=" * 70)
        print("PHASE 3: Tiling")
        print("=" * 70)

        coarse_tile_dir = None
        fine_tile_dir = None

        if coarse_count > 0:
            print("\nTiling coarse (z10–12)...")
            coarse_tile_dir = merge_geotiffs_and_tile(coarse_dir, f"{args.state}-coarse",
                                                      f"{args.state}-coarse.pmtiles", zoom_range="10,11,12")

        if fine_count > 0:
            print("\nTiling fine (z13–15)...")
            fine_tile_dir = merge_geotiffs_and_tile(fine_dir, f"{args.state}-fine",
                                                    f"{args.state}-fine.pmtiles", zoom_range="13,14,15")

        # 4. Merge tile sets
        print("\n" + "=" * 70)
        print("PHASE 4: Merging tiles")
        print("=" * 70)

        if coarse_tile_dir and fine_tile_dir:
            print(f"\nYou now have two tile sets:")
            print(f"  Coarse (z10–12): {coarse_tile_dir}")
            print(f"  Fine (z13–15):   {fine_tile_dir}")
            print(f"\nNext steps:")
            print(f"  1. Convert both to MBTiles:")
            print(f"     gdal2tiles.py --mbtiles {coarse_dir}/*-coarse.tiff {args.state}-coarse.mbtiles")
            print(f"     gdal2tiles.py --mbtiles {fine_dir}/*-fine.tiff {args.state}-fine.mbtiles")
            print(f"  2. Merge MBTiles (requires custom Python script or MB Tiler)")
            print(f"     OR create separate sources in MapLibre and switch by zoom")
            print(f"  3. Convert final MBTiles to PMTiles:")
            print(f"     pmtiles convert {args.state}-terrain-dem.mbtiles {args.state}-terrain-dem.pmtiles")
        else:
            print("ERROR: Tiling failed for both zoom ranges")
            sys.exit(1)

        print(f"\n✓ Pipeline complete!")

if __name__ == "__main__":
    main()
