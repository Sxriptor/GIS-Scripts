#!/usr/bin/env python3
"""
NHD PMTiles batch builder

Processes all NHD_H_*_State_GPKG folders in batches of 6.

Usage:
    python3 build-nhd-batch.py        # Show help
    python3 build-nhd-batch.py --1    # Process batch 1
    python3 build-nhd-batch.py --2    # Process batch 2
"""

import os
import sys
import subprocess
import glob
from pathlib import Path

def get_state_code(folder_name):
    """Extract state code from folder name: NHD_H_Pennsylvania_State_GPKG -> pa"""
    state = folder_name.replace("NHD_H_", "").replace("_State_GPKG", "")
    return state.lower().replace("_", "")

def run_build(gpkg_path, state_name, output_dir):
    """Run the build-nhd-pmtiles.ps1 script"""
    script_dir = Path(__file__).parent
    build_script = script_dir / "build-nhd-pmtiles.ps1"

    if not build_script.exists():
        print(f"ERROR: build-nhd-pmtiles.ps1 not found at {build_script}")
        return False

    try:
        # For cross-platform, try PowerShell on Windows, fallback to shell on Mac/Linux
        if sys.platform == "win32":
            cmd = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                   "-File", str(build_script), "-GpkgPath", gpkg_path,
                   "-OutputDir", output_dir]
        else:
            # Mac/Linux - would need to implement ogr2ogr + tippecanoe directly
            print(f"⚠ Mac/Linux support: Please run manually on Windows for now")
            print(f"  Windows: powershell -File build-nhd-pmtiles.ps1 -GpkgPath '{gpkg_path}'")
            return False

        result = subprocess.run(cmd, check=False)
        return result.returncode == 0

    except Exception as e:
        print(f"ERROR running build script: {e}")
        return False

def main():
    batch_num = 0
    if len(sys.argv) > 1:
        try:
            batch_num = int(sys.argv[1].lstrip("-"))
        except ValueError:
            print("Usage: python3 build-nhd-batch.py --1")
            sys.exit(1)

    # Find nhdpipeline directory (search up from current dir)
    search_dir = Path.cwd()
    nhdpipeline_dir = None

    for i in range(5):  # Search up 5 levels
        candidate = search_dir / "nhdpipeline"
        if candidate.exists():
            nhdpipeline_dir = candidate
            break
        search_dir = search_dir.parent

    if not nhdpipeline_dir:
        print(f"ERROR: nhdpipeline directory not found")
        print(f"Make sure you're in or near the watrways directory")
        sys.exit(1)

    nhd_folders = sorted([d.name for d in nhdpipeline_dir.iterdir()
                         if d.is_dir() and d.name.startswith("NHD_H_")
                         and d.name.endswith("_State_GPKG")])

    if not nhd_folders:
        print(f"No NHD folders found in {nhdpipeline_dir}")
        sys.exit(1)

    print(f"Found {len(nhd_folders)} NHD state folders\n")

    if batch_num == 0:
        total_batches = (len(nhd_folders) + 5) // 6
        print("Usage: python3 build-nhd-batch.py --1")
        print("       python3 build-nhd-batch.py --2")
        print("       python3 build-nhd-batch.py --3")
        print(f"\nTotal batches: {total_batches}")
        print(f"\nStates: {', '.join([s.replace('NHD_H_', '').replace('_State_GPKG', '') for s in nhd_folders])}")
        sys.exit(0)

    batch_size = 6
    start_idx = (batch_num - 1) * batch_size
    end_idx = start_idx + batch_size
    batch_folders = nhd_folders[start_idx:end_idx]

    if not batch_folders:
        total_batches = (len(nhd_folders) + 5) // 6
        print(f"ERROR: Batch {batch_num} out of range (1-{total_batches})")
        sys.exit(1)

    print(f"Batch {batch_num} ({len(batch_folders)} states)\n")

    success_count = 0
    for folder in batch_folders:
        gpkg_path = str(nhdpipeline_dir / folder / f"{folder}.gpkg")
        state_name = folder.replace("NHD_H_", "").replace("_State_GPKG", "").replace("_", " ")
        state_code = get_state_code(folder)

        if not os.path.exists(gpkg_path):
            print(f"⚠ Skipping {state_name} - GPKG not found")
            continue

        print(f"Building NHD PMTiles for {state_name}...")

        output_dir = str(Path(__file__).parent.parent.parent / "nhd_tiles")
        if run_build(gpkg_path, state_name, output_dir):
            success_count += 1
            print(f"✓ Done with {state_name}\n")
        else:
            print(f"✗ Error processing {state_name}\n")

    total_batches = (len(nhd_folders) + 5) // 6
    print(f"\n{'='*70}")
    print(f"Batch {batch_num}/{total_batches}: Processed {success_count}/{len(batch_folders)} states")
    if batch_num < total_batches:
        print(f"Next: python3 build-nhd-batch.py --{batch_num + 1}")
    print(f"{'='*70}")

if __name__ == "__main__":
    main()
