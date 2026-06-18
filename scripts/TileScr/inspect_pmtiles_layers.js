const { PMTiles, FileSource } = require('pmtiles');
const fs = require('fs');

async function inspectLayers(filePath) {
  const file = fs.openSync(filePath, 'r');
  const source = new FileSource(fs.createReadStream(filePath));
  const pmtiles = new PMTiles(source);

  console.log(`Inspecting PMTiles: ${filePath}\n`);

  // Try to get header info
  const header = pmtiles.getHeader();
  console.log(`Min Zoom: ${header.minZoom}`);
  console.log(`Max Zoom: ${header.maxZoom}`);
  console.log(`Center: ${header.centerLon}, ${header.centerLat}\n`);

  // Read a tile from a middle zoom level to see what layers are available
  const testZoom = Math.floor((header.minZoom + header.maxZoom) / 2);
  const testX = Math.floor(Math.pow(2, testZoom) / 2);
  const testY = Math.floor(Math.pow(2, testZoom) / 2);

  console.log(`Reading test tile: z=${testZoom} x=${testX} y=${testY}\n`);

  try {
    const tileBuffer = await pmtiles.getZxy(testZoom, testX, testY);
    if (!tileBuffer) {
      console.log('Test tile not found, trying other coordinates...');
      return;
    }

    const { VectorTile } = require('@mapbox/vector-tile');
    const Pbf = require('pbf');

    const tile = new VectorTile(new Pbf(tileBuffer));

    console.log(`=== Available Layers ===`);
    const layers = Object.keys(tile.layers);
    layers.forEach((layer, idx) => {
      const layerObj = tile.layers[layer];
      console.log(`${idx + 1}. ${layer} (${layerObj.length} features)`);
    });
  } catch (e) {
    console.error('Error reading tile:', e.message);
  }
}

const pmtilesPath = process.argv[2] || './nhd_pa.pmtiles';

if (!fs.existsSync(pmtilesPath)) {
  console.error(`File not found: ${pmtilesPath}`);
  process.exit(1);
}

inspectLayers(pmtilesPath).catch(console.error);
