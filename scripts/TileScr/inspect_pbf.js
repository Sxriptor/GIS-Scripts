const fs = require("fs");
const zlib = require("zlib");
const { VectorTile } = require("@mapbox/vector-tile");

let Pbf = require("pbf");
Pbf = Pbf.default || Pbf;

const file = process.argv[2];

if (!file) {
  console.log("Usage: node inspect_pbf.js .\\tiles\\12\\1182\\1545.pbf");
  process.exit(1);
}

let data = fs.readFileSync(file);

// If gzipped, decompress first
if (data[0] === 0x1f && data[1] === 0x8b) {
  console.log("Detected gzip. Decompressing...");
  data = zlib.gunzipSync(data);
}

try {
  const tile = new VectorTile(new Pbf(data));

  const layers = Object.keys(tile.layers);
  console.log("Layers:", layers);

  for (const name of layers) {
    const layer = tile.layers[name];
    console.log(`\nLayer: ${name}`);
    console.log(`Features: ${layer.length}`);

    for (let i = 0; i < Math.min(layer.length, 5); i++) {
      const feature = layer.feature(i);
      console.log(feature.properties);
      console.log(feature.type);
      console.log(feature.loadGeometry().length);
    }
  }
} catch (err) {
  console.error("Failed to parse as Mapbox Vector Tile:");
  console.error(err.message);
}