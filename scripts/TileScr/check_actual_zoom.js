const fs = require("fs");

const file = process.argv[2];
if (!file) { console.log("Usage: node check_actual_zoom.js <file.pmtiles>"); process.exit(1); }

const buf = fs.readFileSync(file);

// PMTiles v3 header
const metaOffset = Number(buf.readBigUInt64LE(32));
const metaLen = buf.readUInt32LE(40);
const rootOffset = Number(buf.readBigUInt64LE(48));
const rootLen = buf.readUInt32LE(56);
const leafOffset = Number(buf.readBigUInt64LE(64));
const leafLen = buf.readUInt32LE(72);

const minZoomHeader = buf.readUInt8(16);
const maxZoomHeader = buf.readUInt8(17);
console.log(`Header min/max zoom: ${minZoomHeader} / ${maxZoomHeader}`);

// Parse directory entries to find actual tile zoom levels
function parseDir(dirBuf) {
  let pos = 0;
  const entries = [];
  const numEntries = readVarint(dirBuf, pos);
  pos = numEntries.next;

  let lastId = 0;
  const ids = [];
  for (let i = 0; i < numEntries.val; i++) {
    const delta = readVarint(dirBuf, pos);
    pos = delta.next;
    lastId += delta.val;
    ids.push(lastId);
  }

  // Just extract zoom from tileId: zoom = first bits
  const zooms = new Set();
  for (const id of ids) {
    // tile_id encodes z/x/y; z is determined by range
    // Simple approach: z=0 id=0, z=1 ids 1-4, z=2 ids 5-20, etc.
    let z = 0, base = 0;
    while (base + (1 << (2 * (z + 1))) <= id) {
      base += (1 << (2 * z));
      z++;
      if (z > 20) break;
    }
    zooms.add(z);
  }
  return zooms;
}

function readVarint(buf, pos) {
  let result = 0, shift = 0;
  while (true) {
    const b = buf.readUInt8(pos++);
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return { val: result, next: pos };
}

// Read root directory
const rootBuf = buf.slice(rootOffset, rootOffset + rootLen);
const rootZooms = parseDir(rootBuf);
console.log(`Root directory zoom levels: ${[...rootZooms].sort((a,b)=>a-b).join(", ")}`);

// Also read leaf directories to get full picture
if (leafLen > 0) {
  const leafBuf = buf.slice(leafOffset, leafOffset + Math.min(leafLen, 500000));
  const leafZooms = parseDir(leafBuf);
  console.log(`Leaf directory zoom levels: ${[...leafZooms].sort((a,b)=>a-b).join(", ")}`);
  const all = new Set([...rootZooms, ...leafZooms]);
  console.log(`\nAll zoom levels with tiles: ${[...all].sort((a,b)=>a-b).join(", ")}`);
  console.log(`Actual max zoom: ${Math.max(...all)}`);
} else {
  console.log(`\nActual max zoom: ${Math.max(...rootZooms)}`);
}
