import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

// --- Arg parsing (same style as route-har-recorder.mjs) ---
const args = new Map(
  process.argv
    .slice(2)
    .filter((arg) => arg.startsWith('--'))
    .map((arg) => {
      const [key, ...valueParts] = arg.slice(2).split('=');
      return [key, valueParts.length ? valueParts.join('=') : 'true'];
    }),
);

const routesConfigPath = args.has('config')
  ? path.resolve(process.cwd(), args.get('config'))
  : path.join(repoRoot, 'scripts', 'route-har-routes.json');

function getProxyIndex() {
  const explicit = Number(args.get('proxy') || args.get('proxyIndex'));
  if (Number.isInteger(explicit) && explicit >= 1) return explicit;
  for (let i = 1; i <= 20; i++) {
    if (args.has(String(i))) return i;
  }
  return null;
}

function getProxyRange() {
  const raw = args.get('proxies');
  if (!raw) return null;
  const match = raw.match(/^(\d+)-(\d+)$/);
  if (!match) {
    const single = Number(raw);
    return Number.isInteger(single) && single >= 1 ? [single] : null;
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > end) return null;
  return Array.from({ length: end - start + 1 }, (_, i) => start + i);
}

function getStateCode() {
  const explicit = args.get('state');
  if (explicit) return explicit.toUpperCase();
  for (const [key] of args) {
    if (/^[A-Za-z]{2,4}$/.test(key)) return key.toUpperCase();
  }
  return null;
}

function parseTileCoords(url) {
  const primary = url.match(/\/tiles_webclient\/(\d+)\/(\d+)\/(\d+)\.pbf/);
  if (primary) return { z: primary[1], x: primary[2], y: primary[3] };
  const fallback = url.match(/\/(\d+)\/(\d+)\/(\d+)\.pbf/);
  if (fallback) return { z: fallback[1], x: fallback[2], y: fallback[3] };
  return null;
}

function parseHeaderBlock(headerText) {
  const headers = {};
  const lines = headerText.split('\r\n').slice(1);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    headers[key] = value;
  }
  return headers;
}

// Fetch a URL through an HTTP CONNECT proxy, returns Buffer
function fetchViaProxy(url, proxyHost, proxyPort, proxyAuth, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const targetHost = parsed.hostname;
    const targetPort = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);

    // Step 1: open TCP connection to proxy
    const socket = net.createConnection({ host: proxyHost, port: proxyPort });
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; socket.destroy(); reject(err); } };
    const timer = setTimeout(() => fail(new Error('Proxy connect timeout')), timeoutMs);

    socket.on('error', fail);
    socket.once('connect', () => {
      // Step 2: send HTTP CONNECT
      const connectReq = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        `Proxy-Authorization: Basic ${proxyAuth}`,
        'Proxy-Connection: Keep-Alive',
        '',
        '',
      ].join('\r\n');

      socket.write(connectReq);

      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('ascii');
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        socket.removeAllListeners('data');
        clearTimeout(timer);

        const statusLine = buf.split('\r\n')[0];
        if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
          return fail(new Error(`Proxy CONNECT failed: ${statusLine}`));
        }

        // Step 3: TLS handshake over the tunnel
        const tlsSocket = tls.connect({ socket, servername: targetHost }, () => {
          const reqPath = parsed.pathname + parsed.search;
          const reqHeaders = [
            `GET ${reqPath} HTTP/1.1`,
            `Host: ${targetHost}`,
            'Connection: close',
            'User-Agent: Mozilla/5.0',
            '',
            '',
          ].join('\r\n');

          tlsSocket.write(reqHeaders);

          const responseChunks = [];
          tlsSocket.on('data', (d) => responseChunks.push(d));
          tlsSocket.on('end', () => {
            const raw = Buffer.concat(responseChunks).toString('binary');
            const headerBodySplit = raw.indexOf('\r\n\r\n');
            if (headerBodySplit === -1) return fail(new Error('Malformed HTTP response'));
            const statusMatch = raw.match(/^HTTP\/1\.[01] (\d+)/);
            const statusCode = Number(statusMatch?.[1] || 0);
            if (!statusCode) {
              return fail(new Error(`HTTP ? from ${url}`));
            }
            const headerSection = raw.slice(0, headerBodySplit);
            const headers = parseHeaderBlock(headerSection);
            if (statusCode !== 200) {
              return fail(new Error(`HTTP ${statusCode} from ${url}`));
            }
            // Transfer-Encoding: chunked or plain body
            const isChunked = /transfer-encoding:\s*chunked/i.test(headerSection);
            const bodyBin = raw.slice(headerBodySplit + 4);
            let body;
            if (isChunked) {
              body = unchunk(bodyBin);
            } else {
              body = Buffer.from(bodyBin, 'binary');
            }
            settled = true;
            resolve({ statusCode, headers, body });
          });
          tlsSocket.on('error', fail);
        });
        tlsSocket.on('error', fail);
      });
    });
  });
}

function unchunk(text) {
  const chunks = [];
  let i = 0;
  while (i < text.length) {
    const lineEnd = text.indexOf('\r\n', i);
    if (lineEnd === -1) break;
    const size = parseInt(text.slice(i, lineEnd), 16);
    if (isNaN(size) || size === 0) break;
    const chunk = text.slice(lineEnd + 2, lineEnd + 2 + size);
    chunks.push(Buffer.from(chunk, 'binary'));
    i = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(chunks);
}

// Fetch without proxy, returns Buffer
function fetchDirect(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: timeoutMs }, (res) => {
      const headers = Object.fromEntries(
        Object.entries(res.headers).map(([key, value]) => [String(key).toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value ?? '')]),
      );
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ statusCode: 200, headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Request timeout')); });
  });
}

async function downloadWithRetry(url, destPath, proxy, retries, timeoutMs, delayMinMs, delayMaxMs) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const result = proxy
        ? await fetchViaProxy(url, proxy.host, proxy.port, proxy.auth, timeoutMs)
        : await fetchDirect(url, timeoutMs);
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await fs.writeFile(destPath, result.body);
      // Polite delay between requests
      const delay = delayMinMs + Math.floor(Math.random() * (delayMaxMs - delayMinMs + 1));
      await new Promise((r) => setTimeout(r, delay));
      return { ok: true };
    } catch (err) {
      if (attempt === retries) return { ok: false, error: err.message };
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

async function asyncPool(concurrency, items, fn) {
  const executing = new Set();
  const results = [];
  for (const item of items) {
    const p = Promise.resolve().then(() => fn(item)).finally(() => executing.delete(p));
    executing.add(p);
    results.push(p);
    if (executing.size >= concurrency) await Promise.race(executing);
  }
  return Promise.all(results);
}

async function main() {
  const stateCode = getStateCode();
  const proxyIndex = getProxyIndex();
  const concurrency = Number(args.get('concurrency') || args.get('c') || '8');
  const timeoutMs = Number(args.get('timeout') || '30000');
  const retries = Number(args.get('retries') || '3');
  const delayMinMs = Number(args.get('delayMin') || args.get('delay') || '30');
  const delayMaxMs = Number(args.get('delayMax') || args.get('delay') || '100');
  const proxyRange = getProxyRange();
  const workerCount = Number(args.get('workers') || (proxyRange ? proxyRange.length : 0));
  const workerLabel = args.get('workerLabel') || '';
  const log = (msg) => console.log(workerLabel ? `[${workerLabel}] ${msg}` : msg);
  const logErr = (msg) => console.error(workerLabel ? `[${workerLabel}] ${msg}` : msg);

  if (!stateCode) {
    console.error('Usage: node scripts/TileScr/download_tiles.mjs --PA [--1] [options]');
    console.error('');
    console.error('  --PA, --CA, ...    State code — reads {STATE}_input.txt from script dir');
    console.error('  --1 to --20        Proxy index (port = startPort + index - 1)');
    console.error('  --proxy=N          Alternative proxy index syntax');
    console.error('  --concurrency=N    Parallel downloads (default: 8)');
    console.error('  --outputDir=PATH   Tile output directory (default: tiles/ next to script)');
    console.error('  --inputDir=PATH    Directory with STATE_input.txt (default: script dir)');
    console.error('  --retries=N        Retry attempts per tile (default: 3)');
    console.error('  --timeout=MS       Request timeout ms (default: 30000)');
    console.error('  --delay=MS         Fixed delay between downloads (overrides min/max)');
    console.error('  --delayMin=MS      Min random delay ms (default: 30)');
    console.error('  --delayMax=MS      Max random delay ms (default: 100)');
    process.exitCode = 1;
    return;
  }

  const inputDir = args.get('inputDir') ? path.resolve(args.get('inputDir')) : __dirname;
  const outputDir = args.get('outputDir') ? path.resolve(args.get('outputDir')) : path.join(process.cwd(), `${stateCode}_tiles`);
  const inputFile = args.get('inputFile')
    ? path.resolve(process.cwd(), args.get('inputFile'))
    : path.join(inputDir, `${stateCode}_input.txt`);

  let proxy = null;
  if (proxyIndex !== null) {
    let config;
    try {
      config = JSON.parse(await fs.readFile(routesConfigPath, 'utf8'));
    } catch {
      logErr(`Could not read proxy config from ${routesConfigPath}`);
      process.exitCode = 1;
      return;
    }
    if (!config.proxy) {
      logErr(`No "proxy" key in ${routesConfigPath}`);
      process.exitCode = 1;
      return;
    }
    const { serverHost, startPort, username, password } = config.proxy;
    const port = Number(startPort) + proxyIndex - 1;
    proxy = {
      host: serverHost,
      port,
      auth: Buffer.from(`${username}:${password}`).toString('base64'),
      label: `${serverHost}:${port}`,
    };
    log(`Proxy: ${proxy.label} (index ${proxyIndex})`);
  }

  let rawUrls;
  try {
    rawUrls = (await fs.readFile(inputFile, 'utf8')).split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    logErr(`Could not read input file: ${inputFile}`);
    process.exitCode = 1;
    return;
  }

  const tiles = [];
  let unparseable = 0;
  const seen = new Set();
  for (const url of rawUrls) {
    const coords = parseTileCoords(url);
    if (!coords) { unparseable++; continue; }
    const key = `${coords.z}/${coords.x}/${coords.y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tiles.push({ url, ...coords });
  }

  log(`State:       ${stateCode}`);
  log(`Input:       ${inputFile}`);
  log(`Output:      ${outputDir}`);
  log(`URLs:        ${rawUrls.length} total → ${tiles.length} unique tiles${unparseable ? `, ${unparseable} unparseable` : ''}`);

  // --- Multi-worker launcher ---
  if (workerCount > 1) {
    const n = workerCount;
    const chunkSize = Math.ceil(tiles.length / n);
    const chunks = Array.from({ length: n }, (_, i) => tiles.slice(i * chunkSize, (i + 1) * chunkSize));

    // Assign bidirectionally: workers 0..half-1 go forward, workers half..n-1 go backward
    const half = Math.ceil(n / 2);
    const assignments = [
      ...Array.from({ length: half }, (_, i) => i),
      ...Array.from({ length: n - half }, (_, i) => n - 1 - i),
    ];

    const proxyLabel = proxyRange ? `proxies ${proxyRange[0]}-${proxyRange[proxyRange.length - 1]}` : 'single proxy';
    log(`Spawning ${n} workers (${half} forward, ${n - half} backward) using ${proxyLabel}...`);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `dl_tiles_${stateCode}_`));
    // Strip launcher-only args so workers don't re-enter launcher mode
    const baseArgs = process.argv.slice(2).filter((a) =>
      !a.startsWith('--workers') &&
      !a.startsWith('--proxies') &&
      !a.startsWith('--proxy=') &&
      !/^--\d+$/.test(a),
    );

    const workers = [];
    for (let wi = 0; wi < n; wi++) {
      const chunk = chunks[assignments[wi]];
      if (!chunk || chunk.length === 0) continue;
      const tmpFile = path.join(tmpDir, `w${wi}.txt`);
      await fs.writeFile(tmpFile, chunk.map((t) => t.url).join('\n'));
      const workerProxy = proxyRange ? proxyRange[wi % proxyRange.length] : proxyIndex;
      const proxyArg = workerProxy != null ? [`--proxy=${workerProxy}`] : [];
      const child = spawn(
        process.execPath,
        [process.argv[1], ...baseArgs, ...proxyArg, `--inputFile=${tmpFile}`, `--workerLabel=W${wi + 1}`],
        { stdio: 'inherit' },
      );
      workers.push(child);
    }

    await Promise.all(workers.map((w) => new Promise((res) => w.on('close', res))));
    await fs.rm(tmpDir, { recursive: true, force: true });
    return;
  }

  log(`Concurrency: ${concurrency}  Retries: ${retries}  Timeout: ${timeoutMs}ms  Delay: ${delayMinMs}-${delayMaxMs}ms`);
  log('');

  await fs.mkdir(outputDir, { recursive: true });

  let downloaded = 0;
  let skipped = 0;
  let failed = 0;
  const startTime = Date.now();

  await asyncPool(concurrency, tiles, async ({ url, z, x, y }) => {
    const destPath = path.join(outputDir, z, x, `${y}.pbf`);
    const tileId = `${z}/${x}/${y}`;

    try {
      await fs.access(destPath);
      skipped++;
      log(`[SKIP]  ${tileId} (already existed)`);
    } catch {
      log(`[GET]   ${tileId}`);
      const result = await downloadWithRetry(url, destPath, proxy, retries, timeoutMs, delayMinMs, delayMaxMs);
      if (result.ok) {
        downloaded++;
        log(`[OK]    ${tileId}`);
      } else {
        failed++;
        logErr(`[FAIL]  ${tileId} — ${result.error}`);
      }
    }
  });

  const totalSec = ((Date.now() - startTime) / 1000).toFixed(1);
  log('\n=== Complete ===');
  log(`Downloaded:  ${downloaded}`);
  log(`Skipped:     ${skipped} (already existed)`);
  log(`Failed:      ${failed}`);
  log(`Time:        ${totalSec}s`);
  log(`Output:      ${outputDir}`);

  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
