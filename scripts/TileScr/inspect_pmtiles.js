const fs = require('fs');
const path = require('path');

// Read PMTiles header and metadata
function inspectPMTiles(filePath) {
  const buffer = fs.readFileSync(filePath);

  // PMTiles header is first 512 bytes
  // Metadata starts after the directory

  // Read the specVersion from header
  const specVersion = buffer.readUInt8(7);
  console.log(`PMTiles Spec Version: ${specVersion}`);

  // Read root directory offset and length
  const rootOffset = Number(buffer.readBigUInt64LE(48));
  const rootLen = buffer.readUInt32LE(56);

  console.log(`Root Directory Offset: ${rootOffset}`);
  console.log(`Root Directory Length: ${rootLen}`);

  // Try to find metadata
  // In PMTiles v3, metadata is in JSON
  const metadataOffset = Number(buffer.readBigUInt64LE(32));
  const metadataLen = buffer.readUInt32LE(40);

  console.log(`\nMetadata Offset: ${metadataOffset}`);
  console.log(`Metadata Length: ${metadataLen}`);

  if (metadataLen > 0 && metadataLen < 100000) {
    try {
      const metadataBuffer = buffer.slice(metadataOffset, metadataOffset + metadataLen);
      const metadata = JSON.parse(metadataBuffer.toString('utf-8'));

      console.log(`\n=== Metadata ===`);
      console.log(JSON.stringify(metadata, null, 2));

      if (metadata.layers) {
        console.log(`\n=== Available Layers ===`);
        metadata.layers.forEach((layer, idx) => {
          console.log(`${idx + 1}. ${layer.id} - ${layer.description || 'no description'}`);
        });
      }
    } catch (e) {
      console.log('Could not parse metadata:', e.message);
    }
  }
}

const pmtilesPath = process.argv[2] || './nhd_pa.pmtiles';

if (!fs.existsSync(pmtilesPath)) {
  console.error(`File not found: ${pmtilesPath}`);
  process.exit(1);
}

console.log(`Inspecting: ${pmtilesPath}\n`);
inspectPMTiles(pmtilesPath);
