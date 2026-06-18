const fs = require("fs");
const Pbf = require("pbf");
const VectorTile = require("vector-tile").VectorTile;

const key = [
  0xF2,
  0x69,
  0x2C,
  0x94,
  0xEF,
  0x25,
  0x99,
  0xEF
];

const raw = fs.readFileSync(process.argv[2]);
const decoded = Buffer.from(raw);

for (let i = 0; i < decoded.length; i++) {
  decoded[i] ^= key[i % key.length];
}

fs.writeFileSync("decoded.pbf", decoded);

console.log("Decoded first bytes:", decoded.slice(0, 16).toString("hex"));

const tile = new VectorTile(new Pbf(decoded));

console.log("Layers:");
console.log(Object.keys(tile.layers));

for (const name of Object.keys(tile.layers)) {
  const layer = tile.layers[name];
  console.log(`\n▶ ${name}`);
  console.log(`  Features: ${layer.length}`);

  // Show first 5 features
  for (let i = 0; i < Math.min(5, layer.length); i++) {
    const feature = layer.feature(i);
    console.log(`\n  Feature ${i}:`);
    if (feature.properties) {
      Object.entries(feature.properties).forEach(([key, val]) => {
        console.log(`    - ${key}: ${val}`);
      });
    }
  }
}