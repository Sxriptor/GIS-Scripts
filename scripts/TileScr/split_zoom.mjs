import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const args = process.argv.slice(2);
const stateArg = args.find((a) => /^--?[A-Za-z]{2,4}$/.test(a));
const zoomArg = args.find((a) => /^--?zoom=\d+$/.test(a)) || args.find((a) => /^--?\d+$/.test(a) && !/^--?[A-Za-z]/.test(a));

if (!stateArg) {
  console.error('Usage: node split_zoom.mjs --PA [--zoom=14] [--inputDir=PATH]');
  console.error('  Defaults to zoom 14 if not specified.');
  process.exit(1);
}

const stateCode = stateArg.replace(/^--?/, '').toUpperCase();
const zoom = zoomArg
  ? Number(zoomArg.replace(/^--?(zoom=)?/, ''))
  : 14;

const inputDirArg = args.find((a) => a.startsWith('--inputDir='));
const inputDir = inputDirArg
  ? path.resolve(inputDirArg.split('=')[1])
  : path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));

const inputFile = path.join(inputDir, `${stateCode}_input.txt`);
const zoomFile = path.join(inputDir, `${stateCode}_z${zoom}urls.txt`);

let raw;
try {
  raw = await fs.readFile(inputFile, 'utf8');
} catch {
  console.error(`Could not read: ${inputFile}`);
  process.exit(1);
}

const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
const zoomPattern = new RegExp(`/(?:tiles_webclient/)?${zoom}/\\d+/\\d+\\.pbf`);

const matched = [];
const remaining = [];

for (const line of lines) {
  if (zoomPattern.test(line)) {
    matched.push(line);
  } else {
    remaining.push(line);
  }
}

await fs.writeFile(zoomFile, matched.join('\n') + (matched.length ? '\n' : ''));
await fs.writeFile(inputFile, remaining.join('\n') + (remaining.length ? '\n' : ''));

console.log(`State:     ${stateCode}`);
console.log(`Zoom:      ${zoom}`);
console.log(`Extracted: ${matched.length} URLs → ${zoomFile}`);
console.log(`Remaining: ${remaining.length} URLs → ${inputFile}`);
