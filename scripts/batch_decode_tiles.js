// Bump libuv thread pool before any I/O starts
process.env.UV_THREADPOOL_SIZE = '128';

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');

const KEY = Buffer.from([0xF2, 0x69, 0x2C, 0x94, 0xEF, 0x25, 0x99, 0xEF]);

function decodeBuffer(buf) {
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) {
    out[i] = buf[i] ^ KEY[i & 7];
  }
  return out;
}

// ─── Worker thread ────────────────────────────────────────────────────────────
if (!isMainThread) {
  const { files, inputDir, outputDir, concurrency } = workerData;

  async function processFile(inputPath) {
    const relative = path.relative(inputDir, inputPath);
    const outputPath = path.join(outputDir, relative);

    try { await fsp.access(outputPath); parentPort.postMessage({ t: 's' }); return; } catch {}

    const data = await fsp.readFile(inputPath);
    if (data.length === 0) { parentPort.postMessage({ t: 's' }); return; }

    await fsp.mkdir(path.dirname(outputPath), { recursive: true });
    await fsp.writeFile(outputPath, decodeBuffer(data));
    parentPort.postMessage({ t: 'd', size: data.length });
  }

  (async () => {
    const running = new Set();
    for (const file of files) {
      const p = processFile(file).catch((err) => {
        parentPort.postMessage({ t: 'e', msg: `${file}: ${err.message}` });
      }).finally(() => running.delete(p));
      running.add(p);
      if (running.size >= concurrency) await Promise.race(running);
    }
    await Promise.all([...running]);
    parentPort.postMessage({ t: 'done' });
  })();

  return;
}

// ─── Main thread ──────────────────────────────────────────────────────────────
function parseArgs() {
  const map = {};
  for (const arg of process.argv.slice(2)) {
    if (!arg.startsWith('--')) continue;
    const [k, ...v] = arg.slice(2).split('=');
    map[k] = v.length ? v.join('=') : 'true';
  }
  return map;
}

function walkDir(dir) {
  const files = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith('.pbf')) files.push(full);
    }
  }
  return files;
}

async function decodeState(state, inputBase, numWorkers, concurrency) {
  const inputDir  = path.resolve(inputBase, `${state}_tiles`);
  const oldDir    = path.resolve(inputBase, `${state}_old_tiles`);
  const outputDir = path.resolve(inputBase, `${state}_tiles_new`);

  console.log(`\n── ${state} ──────────────────────────`);
  console.log(`Scanning ${inputDir}...`);

  let allFiles;
  try {
    allFiles = walkDir(inputDir);
  } catch {
    console.log(`  Skipped — ${inputDir} not found`);
    return;
  }

  if (!allFiles.length) { console.log('  No .pbf files found.'); return; }

  // Abort if old_tiles already exists — don't risk overwriting a previous backup
  try {
    await fsp.access(oldDir);
    console.error(`  ABORTED — ${state}_old_tiles already exists. Remove or rename it first.`);
    return;
  } catch {}

  console.log(`Found      ${allFiles.length} .pbf files`);
  console.log(`Output     ${outputDir}`);

  // Clean up any leftover partial output from a previous interrupted run
  try { await fsp.rm(outputDir, { recursive: true, force: true }); } catch {}
  await fsp.mkdir(outputDir, { recursive: true });

  const chunkSize = Math.ceil(allFiles.length / numWorkers);
  const chunks = Array.from({ length: numWorkers }, (_, i) =>
    allFiles.slice(i * chunkSize, (i + 1) * chunkSize),
  ).filter((c) => c.length > 0);

  const startTime = Date.now();
  let done = 0; let skipped = 0; let errors = 0; let totalBytes = 0;
  const total = allFiles.length;

  const workers = chunks.map((files, wi) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, {
      workerData: { files, inputDir, outputDir, concurrency },
    });
    w.on('message', (msg) => {
      if (msg.t === 'd') { done++; totalBytes += msg.size; if (done % 1000 === 0) { const sec = (Date.now() - startTime) / 1000; console.log(`  ${done}/${total}  ${(done/sec).toFixed(0)} files/s`); } }
      else if (msg.t === 's') skipped++;
      else if (msg.t === 'e') { errors++; console.error(`  [ERR] ${msg.msg}`); }
      else if (msg.t === 'done') resolve();
    });
    w.on('error', reject);
    w.on('exit', (code) => { if (code !== 0) reject(new Error(`Worker ${wi+1} exited ${code}`)); });
  }));

  await Promise.all(workers);

  const sec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`Done  ${done} decoded  ${skipped} skipped  ${errors} errors  ${(totalBytes/1024/1024).toFixed(1)}MB  ${sec}s  ${(done/sec).toFixed(0)} files/s`);

  // Don't rename if there were errors — decoded output may be incomplete
  if (errors > 0) {
    console.error(`  SKIPPED rename — ${errors} error(s) during decode. Fix errors and re-run.`);
    console.error(`  Decoded output is in ${state}_tiles_new — original ${state}_tiles is untouched.`);
    return;
  }

  // Verify decoded count matches input (skipped = already existed, so done+skipped should = total non-empty)
  if (done + skipped < allFiles.length) {
    console.error(`  SKIPPED rename — only ${done + skipped}/${allFiles.length} files accounted for. Original untouched.`);
    return;
  }

  // Safe to rename: encrypted → old, decoded → tiles
  try {
    await fsp.rename(inputDir, oldDir);
    await fsp.rename(outputDir, inputDir);
    console.log(`  ✓ ${state}_tiles       ← decoded tiles (ready to use)`);
    console.log(`  ✓ ${state}_old_tiles   ← original encrypted tiles (safe to delete when verified)`);
  } catch (err) {
    console.error(`  RENAME FAILED: ${err.message}`);
    console.error(`  Decoded tiles are in ${state}_tiles_new — original ${state}_tiles is untouched.`);
  }
}

async function main() {
  const args = parseArgs();
  const numWorkers  = Number(args.workers     || os.cpus().length);
  const concurrency = Number(args.concurrency || 64);
  const inputBase   = path.resolve(args.inputBase || args.base || process.cwd());

  console.log(`Workers    ${numWorkers}`);
  console.log(`Concurr.   ${concurrency} per worker (${numWorkers * concurrency} total parallel I/O)`);
  console.log(`Base dir   ${inputBase}`);

  // --states=AL,AR,AZ  or  --state=AL  or  --input/--output (legacy)
  if (args.states || args.state) {
    const states = (args.states || args.state).toUpperCase().split(',').map(s => s.trim()).filter(Boolean);
    console.log(`States     ${states.join(', ')}`);
    for (const state of states) {
      await decodeState(state, inputBase, numWorkers, concurrency);
    }
    return;
  }

  // Legacy single --input/--output mode
  const inputDir  = path.resolve(args.input  || 'tiles');
  const outputDir = path.resolve(args.output || 'decoded_tiles');

  console.log(`Scanning ${inputDir}...`);
  const allFiles = walkDir(inputDir);

  if (!allFiles.length) { console.log('No .pbf files found.'); return; }

  console.log(`Found      ${allFiles.length} .pbf files`);
  console.log(`Output     ${outputDir}\n`);

  await fsp.mkdir(outputDir, { recursive: true });

  const chunkSize = Math.ceil(allFiles.length / numWorkers);
  const chunks = Array.from({ length: numWorkers }, (_, i) =>
    allFiles.slice(i * chunkSize, (i + 1) * chunkSize),
  ).filter((c) => c.length > 0);

  const startTime = Date.now();
  let done = 0;
  let skipped = 0;
  let errors = 0;
  let totalBytes = 0;
  const total = allFiles.length;

  const workers = chunks.map((files, wi) => new Promise((resolve, reject) => {
    const w = new Worker(__filename, {
      workerData: { files, inputDir, outputDir, concurrency },
    });

    w.on('message', (msg) => {
      if (msg.t === 'd') {
        done++;
        totalBytes += msg.size;
        if (done % 1000 === 0) {
          const sec = (Date.now() - startTime) / 1000;
          console.log(`  ${done}/${total}  ${(done / sec).toFixed(0)} files/s  ${sec.toFixed(1)}s`);
        }
      } else if (msg.t === 's') {
        skipped++;
      } else if (msg.t === 'e') {
        errors++;
        console.error(`  [ERR] ${msg.msg}`);
      } else if (msg.t === 'done') {
        resolve();
      }
    });

    w.on('error', reject);
    w.on('exit', (code) => { if (code !== 0) reject(new Error(`Worker ${wi + 1} exited ${code}`)); });
  }));

  await Promise.all(workers);

  const sec = ((Date.now() - startTime) / 1000).toFixed(1);
  const rate = (done / sec).toFixed(0);

  console.log(`\n=== Done ===`);
  console.log(`Decoded   ${done} files`);
  console.log(`Skipped   ${skipped} (already existed or empty)`);
  console.log(`Errors    ${errors}`);
  console.log(`Size      ${(totalBytes / 1024 / 1024).toFixed(1)} MB`);
  console.log(`Time      ${sec}s`);
  console.log(`Rate      ${rate} files/sec`);
}

main().catch(console.error);
