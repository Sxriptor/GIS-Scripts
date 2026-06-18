#!/usr/bin/env python3
"""
merge_elevation_points.py

Merges multiple elevation_points.json files into one.

Usage:
    python merge_elevation_points.py PA1-elevation_points.json PA2-elevation_points.json PA3-elevation_points.json PA4-elevation_points.json PA-elevation_points.json

Input:
    - Multiple PA1, PA2, PA3, PA4 -elevation_points.json files

Output:
    - PA-elevation_points.json (merged)
"""

import json
import sys
from collections import defaultdict

def main():
    if len(sys.argv) < 3:
        print("Usage: python merge_elevation_points.py input1.json input2.json ... output.json")
        sys.exit(1)

    input_files = sys.argv[1:-1]
    output_file = sys.argv[-1]

    merged = defaultdict(list)

    for input_file in input_files:
        print(f"Reading {input_file}...")
        try:
            with open(input_file) as f:
                data = json.load(f)

            for tile_key, points in data.items():
                merged[tile_key].extend(points)

        except Exception as e:
            print(f"  ERROR: {e}")
            sys.exit(1)

    # Convert to regular dict
    merged = dict(merged)

    # Write merged
    print(f"\nWriting {output_file}...")
    with open(output_file, "w") as f:
        json.dump(merged, f, indent=None)

    total_points = sum(len(pts) for pts in merged.values())
    print(f"Done: {len(merged)} tiles, {total_points} elevation points")
    print(f"\nNext step:")
    print(f"  python build_dem.py {output_file} PA-elevation-dem.mbtiles")


if __name__ == "__main__":
    main()
