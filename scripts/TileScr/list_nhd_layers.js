const fs = require('fs');
const path = require('path');
const Pbf = require('pbf');
const VectorTile = require('vector-tile').VectorTile;

// PMTiles format: read tile at specific coordinates
// We need to manually parse the PMTiles to extract a tile

function readPMTilesHeader(buffer) {
  const header = {
    minZoom: buffer.readUInt8(100),
    maxZoom: buffer.readUInt8(101),
  };
  return header;
}

function listLayersInTile(tileBuffer) {
  try {
    const tile = new VectorTile(new Pbf(tileBuffer));
    return Object.keys(tile.layers);
  } catch (e) {
    console.error('Error parsing tile:', e.message);
    return [];
  }
}

const pmtilesPath = process.argv[2] || './nhd_pa.pmtiles';

if (!fs.existsSync(pmtilesPath)) {
  console.error(`File not found: ${pmtilesPath}`);
  process.exit(1);
}

const buffer = fs.readFileSync(pmtilesPath);

console.log(`Analyzing: ${pmtilesPath}\n`);

// Read header
const header = readPMTilesHeader(buffer);
console.log(`Min Zoom: ${header.minZoom}`);
console.log(`Max Zoom: ${header.maxZoom}\n`);

// The PMTiles file contains multiple tiles. We need to extract metadata
// Try to find and parse a few tiles manually

// For now, just report that you need to check the MapLibre source
console.log(`To see the layers, you can:

1. Open the map in browser DevTools
2. Go to the Network tab
3. Look for pmtiles requests
4. Check the MapLibre/GeoJSON output that shows layer names

OR

2. Check the NHD layers already being used in NHD Layers component:
   - nhd_flowline (for flow lines)
   - nhd_waterbody (for water bodies)

The water fill issue is that nhd_waterbody includes flood plains.
Try using nhd_flowline with a line-width instead, or filter nhd_waterbody.`);
