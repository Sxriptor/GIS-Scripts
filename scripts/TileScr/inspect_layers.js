const fs = require("fs");
const Pbf = require("pbf");
const VectorTile = require("vector-tile").VectorTile;

const key = [0xF2, 0x69, 0x2C, 0x94, 0xEF, 0x25, 0x99, 0xEF];

function decodeBuffer(buffer) {
  const decoded = Buffer.from(buffer);
  for (let i = 0; i < decoded.length; i++) {
    decoded[i] ^= key[i % key.length];
  }
  return decoded;
}

const tilePath = process.argv[2];
if (!tilePath) {
  console.log("Usage: node inspect_layers.js <path-to-pbf>");
  process.exit(1);
}

const raw = fs.readFileSync(tilePath);
const decoded = decodeBuffer(raw);
const tile = new VectorTile(new Pbf(decoded));

console.log(`\n=== Inspecting ${tilePath} ===\n`);

for (const layerName of Object.keys(tile.layers)) {
  const layer = tile.layers[layerName];
  console.log(`\n▶ ${layerName}`);
  console.log(`  Features: ${layer.length}`);

  if (layer.length > 0) {
    const feature = layer.feature(0);
    console.log(`  Sample feature properties:`);

    if (feature.properties) {
      Object.entries(feature.properties).forEach(([key, value]) => {
        console.log(`    - ${key}: ${value} (${typeof value})`);
      });
    }

    // Show geometry type and details
    if (feature.type === 1) {
      console.log(`  Geometry: Point`);
    } else if (feature.type === 2) {
      console.log(`  Geometry: LineString`);
    } else if (feature.type === 3) {
      console.log(`  Geometry: Polygon`);
    }
  }
}

console.log(`\n=== Summary ===`);
const summary = {};
for (const layerName of Object.keys(tile.layers)) {
  const layer = tile.layers[layerName];
  summary[layerName] = layer.length;
}
console.log(JSON.stringify(summary, null, 2));
