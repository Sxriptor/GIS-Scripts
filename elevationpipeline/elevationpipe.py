#!/usr/bin/env python3
"""
elevationpipe.py

Reads USGS 1-meter elevation GeoTIFF files from S3 URLs, extracts elevation points,
and outputs elevation_points.json organized by z/x/y tile coordinates.

Usage:
    python elevationpipe.py PA.txt              # Single-threaded
    python elevationpipe.py PA.txt --workers 4  # 4 parallel workers
    → outputs PA-elevation_points.json

Input:
    - PA.txt: one USGS TIFF URL per line
    - e.g., https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/.../*.tif

Output:
    - PA-elevation_points.json: { "z/x/y": [{ "lon": ..., "lat": ..., "elev": ... }, ...] }

Requires:
    pip install rasterio numpy scipy

Note: Uses rasterio's S3 support (GDAL_DISABLE_READDIR_ON_OPEN=YES for faster S3 access)
"""

import argparse
import json
import math
import multiprocessing as mp
import os
import sys
from collections import defaultdict

import numpy as np
import rasterio
from rasterio.io import MemoryFile
try:
    from pyproj import Transformer
    HAS_PYPROJ = True
except ImportError:
    HAS_PYPROJ = False

# ── tuneable constants ────────────────────────────────────────────────────────
SAMPLE_RATE = 4  # Sample every Nth pixel to reduce point density (1 = every pixel, 4 = every 4th)
MIN_ZOOM = 4
MAX_ZOOM = 18    # Elevation tiles up to zoom 18 (tight detail for tilted 3D view)
# ─────────────────────────────────────────────────────────────────────────────


def latlon_to_tile(lat, lon, zoom):
    """Convert lat/lon to web mercator tile coordinates."""
    # Clamp latitude to avoid poles (which break web mercator)
    lat = max(-85.051129, min(85.051129, lat))

    n = 2.0 ** zoom
    x = int((lon + 180.0) / 360.0 * n)
    lat_rad = math.radians(lat)
    y = int((1.0 - math.log(math.tan(lat_rad) + (1.0 / math.cos(lat_rad))) / math.pi) / 2.0 * n)
    return x, y


def extract_elevation_points(tiff_url):
    """Read a TIFF from S3 and extract elevation points by tile. Returns dict."""
    points_dict = defaultdict(list)
    try:
        filename = tiff_url.split('/')[-1]
        print(f"  Reading {filename}...")
        with rasterio.open(tiff_url) as src:
            # Get geospatial info
            width, height = src.width, src.height
            transform = src.transform
            crs_str = str(src.crs) if src.crs else ""
            print(f"    Size: {width}x{height}, CRS: {crs_str}")

            # Setup CRS transformer
            needs_transform = False
            transformer = None
            if HAS_PYPROJ and src.crs and 'utm' in crs_str.lower():
                try:
                    print(f"    Creating transformer from {src.crs} to EPSG:4326...")
                    transformer = Transformer.from_crs(src.crs, "EPSG:4326", always_xy=True)
                    print(f"    Transformer created: {transformer}")
                    needs_transform = True
                    print(f"    Will transform UTM → WGS84")
                except Exception as e:
                    print(f"    Transform init FAILED: {e}")
                    print(f"    HAS_PYPROJ={HAS_PYPROJ}, src.crs={src.crs}")
            else:
                print(f"    No transform needed (not UTM or pyproj unavailable)")

            # Read elevation data
            elevation = src.read(1).astype(float)

            # Handle nodata values (use isclose for floating point comparison)
            if src.nodata is not None:
                elevation[np.isclose(elevation, src.nodata, rtol=1e-5)] = np.nan

            print(f"    Nodata: {src.nodata}, Min: {np.nanmin(elevation):.1f}, Max: {np.nanmax(elevation):.1f}")

            # Sample points
            sample_count = 0
            valid_count = 0
            for i in range(0, height, SAMPLE_RATE):
                for j in range(0, width, SAMPLE_RATE):
                    elev = elevation[i, j]

                    # Skip nodata/NaN
                    if np.isnan(elev):
                        continue

                    sample_count += 1

                    # Convert pixel to geo coordinates
                    x, y = transform * (j, i)

                    # Transform to WGS84 if needed
                    if needs_transform:
                        lon, lat = transformer.transform(x, y)
                    else:
                        lon, lat = x, y

                    # Debug: show first few transformed coords
                    if sample_count <= 3:
                        print(f"    DEBUG: UTM({x:.1f}, {y:.1f}) → WGS84({lon:.6f}, {lat:.6f})")

                    # Validate lat/lon
                    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                        continue

                    valid_count += 1

                    # For each zoom level, assign to tile
                    for zoom in range(MIN_ZOOM, MAX_ZOOM + 1):
                        try:
                            x, y = latlon_to_tile(lat, lon, zoom)
                            key = f"{zoom}/{x}/{y}"

                            if key not in points_dict:
                                points_dict[key] = []

                            points_dict[key].append({
                                "lon": float(lon),
                                "lat": float(lat),
                                "elev": float(elev)
                            })
                        except (ValueError, ZeroDivisionError):
                            continue

    except Exception as e:
        print(f"ERROR: {tiff_url.split('/')[-1]}: {e}")

    total_pts = sum(len(v) for v in points_dict.values())
    print(f"    Sampled: {sample_count}, Valid coords: {valid_count}, Extracted: {total_pts} points")
    return dict(points_dict)


def main():
    parser = argparse.ArgumentParser(
        description="Convert USGS elevation TIFFs to elevation_points.json"
    )
    parser.add_argument("input_urls", help="File with one TIFF URL per line (e.g., PA.txt)")
    parser.add_argument("--workers", type=int, default=1, help="Number of parallel workers (default: 1)")
    args = parser.parse_args()

    # Auto-generate output filename from input (PA.txt → PA-elevation_points.json)
    state = args.input_urls.replace(".txt", "")
    output_json = f"{state}-elevation_points.json"

    # Enable S3 access in GDAL
    os.environ["GDAL_DISABLE_READDIR_ON_OPEN"] = "YES"
    os.environ["CPL_VSIL_CURL_ALLOWED_EXTENSIONS"] = ".tif"

    # Read URLs
    if not os.path.exists(args.input_urls):
        print(f"ERROR: {args.input_urls} not found")
        sys.exit(1)

    with open(args.input_urls) as f:
        urls = [line.strip() for line in f if line.strip()]

    print(f"Found {len(urls)} TIFF URLs")
    if args.workers > 1:
        print(f"Using {args.workers} workers")

    # Merge function for combining dicts
    def merge_dicts(dicts_list):
        merged = defaultdict(list)
        for d in dicts_list:
            for key, points in d.items():
                merged[key].extend(points)
        return dict(merged)

    # Process TIFFs
    points_dict = defaultdict(list)
    try:
        if args.workers == 1:
            # Single-threaded
            for idx, url in enumerate(urls, 1):
                print(f"[{idx}/{len(urls)}]", end=" ", flush=True)
                result = extract_elevation_points(url)
                for key, points in result.items():
                    points_dict[key].extend(points)

                # Checkpoint every 10 files
                if idx % 10 == 0:
                    with open(output_json, "w") as f:
                        json.dump(dict(points_dict), f, indent=None)
                    print(f" [checkpoint]")
        else:
            # Multi-threaded
            with mp.Pool(args.workers) as pool:
                for idx, result in enumerate(pool.imap_unordered(extract_elevation_points, urls), 1):
                    print(f"[{idx}/{len(urls)}]", end=" ", flush=True)
                    for key, points in result.items():
                        points_dict[key].extend(points)

                    # Checkpoint every 10 files
                    if idx % 10 == 0:
                        with open(output_json, "w") as f:
                            json.dump(dict(points_dict), f, indent=None)
                        print(f" [checkpoint]")

    except KeyboardInterrupt:
        print("\n\nInterrupted by user. Saving progress...")

    # Write final JSON
    print(f"\nWriting {output_json}...")
    points_dict = dict(points_dict)
    with open(output_json, "w") as f:
        json.dump(points_dict, f, indent=None)

    # Summary
    total_points = sum(len(pts) for pts in points_dict.values())
    print(f"Done: {len(points_dict)} tiles, {total_points} elevation points")
    print(f"\nNext step:")
    print(f"  python build_dem.py {output_json} {state}-elevation-dem.mbtiles")


if __name__ == "__main__":
    main()
