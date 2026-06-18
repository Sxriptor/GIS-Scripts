import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const defaultRoutesFile = path.join(__dirname, 'route-har-routes.json');

const args = new Map(
  process.argv
    .slice(2)
    .filter((arg) => arg.startsWith('--'))
    .map((arg) => {
      const [key, ...valueParts] = arg.slice(2).split('=');
      return [key, valueParts.length ? valueParts.join('=') : 'true'];
    }),
);

const routesFile = path.resolve(repoRoot, args.get('routes') || defaultRoutesFile);
const positionalArgs = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const command = positionalArgs.join(' ');
const BOUNDS_CAPTURE_ORDER = ['SW', 'NW', 'NE', 'SE'];
const ROUTE_PARTITION_COUNT = 8;
const MIN_BBOX_ZOOM = 7;
const MAX_BBOX_ZOOM = 14;
const TILE_MATCH_TEXT = 'app.gpsnauticalcharts.com/tiles_webclient';
const DEFAULT_TILE_WRITE_CONCURRENCY = 8;

function parseBooleanArg(value) {
  if (value === undefined) return null;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return null;
}

function shouldSaveTilesDuringScan() {
  const explicit = parseBooleanArg(args.get('saveTiles'));
  if (explicit !== null) return explicit;
  return true;
}

function shouldRunHeadless() {
  const explicitHeadless = parseBooleanArg(args.get('headless'));
  if (explicitHeadless !== null) return explicitHeadless;

  const explicitHeaded = parseBooleanArg(args.get('headed'));
  if (explicitHeaded !== null) return !explicitHeaded;
  if (args.has('headed')) return false;

  return false;
}

function assertHeadedDisplayAvailable() {
  if (headless || process.platform !== 'linux') return;
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return;

  throw new Error(
    [
      'Headed Chromium needs an X/Wayland display on Linux.',
      'Run this command under xvfb-run, for example:',
      'xvfb-run -a node scripts/route-har-recorder.mjs --part=1 --proxy=1',
      'Use --headless=true only for debugging; headless capture may miss map tiles.',
    ].join('\n'),
  );
}

const headless = shouldRunHeadless();

function slugify(value) {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'route';
}

function getZoomFromUrl(url) {
  const match = String(url).match(/#([0-9]+(?:\.[0-9]+)?)\//);
  return match?.[1] || 'unknown';
}

function parseHashPosition(url) {
  const match = String(url).match(/#([0-9]+(?:\.[0-9]+)?)\/(-?[0-9]+(?:\.[0-9]+)?)\/(-?[0-9]+(?:\.[0-9]+)?)/);
  if (!match) return null;
  return {
    zoom: Number(match[1]),
    lat: Number(match[2]),
    lon: Number(match[3]),
    hash: `#${match[1]}/${match[2]}/${match[3]}`,
    url,
  };
}

function resolveFromRepo(value) {
  return path.isAbsolute(value) ? value : path.resolve(repoRoot, value);
}

function getTileStateCode(route) {
  const candidates = [route.state, route.stateCode, route.name]
    .map((value) => String(value || '').trim().toUpperCase())
    .filter(Boolean);

  for (const candidate of candidates) {
    if (/^[A-Z]{2,4}$/.test(candidate)) return candidate;
  }

  return null;
}

function parseTileCoords(url) {
  const primary = String(url).match(/\/tiles_webclient\/(\d+)\/(\d+)\/(\d+)\.pbf/);
  if (primary) return { z: primary[1], x: primary[2], y: primary[3] };
  const fallback = String(url).match(/\/(\d+)\/(\d+)\/(\d+)\.pbf/);
  if (fallback) return { z: fallback[1], x: fallback[2], y: fallback[3] };
  return null;
}

function createTileCaptureManager(config) {
  const enabled = shouldSaveTilesDuringScan();
  const baseOutputDir = resolveFromRepo(args.get('tileOutputDir') || config.tileOutputDir || '.');
  const maxConcurrentWrites = Math.max(
    1,
    Number(args.get('tileWriteConcurrency') || config.tileWriteConcurrency || DEFAULT_TILE_WRITE_CONCURRENCY),
  );
  const stateEntries = new Map();
  const workerPromises = new Set();
  let activeWrites = 0;
  let fatalError = null;

  function getStateEntry(stateCode) {
    let entry = stateEntries.get(stateCode);
    if (entry) return entry;
    entry = {
      dir: path.join(baseOutputDir, `${stateCode}_tiles`),
      queued: 0,
      saved: 0,
      skipped: 0,
      failed: 0,
      seen: new Set(),
    };
    stateEntries.set(stateCode, entry);
    return entry;
  }

  async function writeTile(stateCode, url, body) {
    const entry = getStateEntry(stateCode);
    const coords = parseTileCoords(url);
    if (!coords) return;

    const tileId = `${coords.z}/${coords.x}/${coords.y}`;
    if (entry.seen.has(tileId)) {
      entry.skipped += 1;
      return;
    }
    entry.seen.add(tileId);
    entry.queued += 1;

    const destPath = path.join(entry.dir, coords.z, coords.x, `${coords.y}.pbf`);

    try {
      await fs.access(destPath);
      entry.skipped += 1;
      return;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await fs.writeFile(destPath, body);
    entry.saved += 1;
  }

  function schedule(task) {
    if (fatalError) return;

    const worker = (async () => {
      while (activeWrites >= maxConcurrentWrites) {
        await Promise.race(workerPromises);
      }

      activeWrites += 1;
      try {
        await task();
      } catch (error) {
        fatalError = error;
      } finally {
        activeWrites -= 1;
      }
    })();

    workerPromises.add(worker);
    worker.finally(() => workerPromises.delete(worker));
  }

  return {
    enabled,
    baseOutputDir,
    maxConcurrentWrites,
    attachToPage(page, route) {
      if (!enabled) return;
      const stateCode = getTileStateCode(route);
      if (!stateCode) {
        console.warn(`Skipping live tile capture for route without state code: ${route.name || route.url}`);
        return;
      }

      getStateEntry(stateCode);
      page.on('response', (response) => {
        const url = response.url();
        if (!url.includes(TILE_MATCH_TEXT)) return;

        const bodyPromise = response.body().catch(() => null);
        schedule(async () => {
          const body = await bodyPromise;
          if (!body) return;
          await writeTile(stateCode, url, body);
        });
      });
    },
    async flush() {
      await Promise.all([...workerPromises]);
      if (fatalError) throw fatalError;
    },
    logSummary() {
      if (!enabled || stateEntries.size === 0) return;
      for (const [stateCode, entry] of stateEntries) {
        console.log(
          `Live tiles ${stateCode}: saved ${entry.saved}, skipped ${entry.skipped}, failed ${entry.failed}, dir ${entry.dir}`,
        );
      }
    },
  };
}

function getStateFilter() {
  const state = args.get('state');
  if (!state) return null;
  return state.trim().toUpperCase();
}

function filterRoutesByState(routes, stateFilter) {
  if (!stateFilter) return routes;
  return routes.filter((route) => getTileStateCode(route) === stateFilter);
}

function getRoutePartition() {
  for (let partition = 1; partition <= ROUTE_PARTITION_COUNT; partition += 1) {
    if (args.has(String(partition))) return partition;
    if (process.env[`npm_config_${partition}`] === 'true') return partition;
  }
  const partition = Number(args.get('part') || args.get('partition'));
  if (Number.isInteger(partition) && partition >= 1 && partition <= ROUTE_PARTITION_COUNT) {
    return partition;
  }
  return null;
}

function getProxyRange() {
  const raw = args.get('proxies') || args.get('proxy');
  if (!raw) return null;
  const match = raw.match(/^(\d+)-(\d+)$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start > end) return null;
  return Array.from({ length: end - start + 1 }, (_, i) => start + i);
}

function getOnlyZoomsFilter() {
  const raw = args.get('onlyZooms');
  if (!raw) return null;
  return new Set(raw.split(',').map(Number).filter(Number.isFinite));
}

const onlyZoomsFilter = getOnlyZoomsFilter();

function getProxyIndex() {
  const proxyIndex = Number(args.get('proxy') || args.get('proxyIndex'));
  if (Number.isInteger(proxyIndex) && proxyIndex >= 1) {
    return proxyIndex;
  }
  return null;
}

function getProxyLaunchOptions(config, proxyIndex) {
  if (!proxyIndex) return {};
  const proxyConfig = config.proxy;
  if (!proxyConfig) {
    throw new Error(`Proxy index ${proxyIndex} requested, but no proxy config exists in ${routesFile}`);
  }

  const port = Number(proxyConfig.startPort) + proxyIndex - 1;
  return {
    proxy: {
      server: `http://${proxyConfig.serverHost}:${port}`,
      username: proxyConfig.username,
      password: proxyConfig.password,
    },
  };
}

function partitionRoutes(routes, partition, partitionCount = ROUTE_PARTITION_COUNT) {
  if (!partition) return routes;
  const start = Math.floor(((partition - 1) * routes.length) / partitionCount);
  const end = Math.floor((partition * routes.length) / partitionCount);
  return routes.slice(start, end);
}

function buildUrl(baseUrl, zoom, lat, lon) {
  return `${baseUrl.replace(/#.*$/, '')}#${zoom}/${lat.toFixed(5)}/${lon.toFixed(5)}`;
}

function generateRange(start, end, step) {
  const values = [];
  for (let value = start; value <= end + step / 2; value += step) {
    values.push(value);
  }
  return values;
}

function randomInt(min, max) {
  const lower = Math.ceil(min);
  const upper = Math.floor(max);
  return Math.floor(Math.random() * (upper - lower + 1)) + lower;
}

async function waitRandom(page, minMs, maxMs) {
  await page.waitForTimeout(randomInt(minMs, maxMs));
}

function generateBboxPoints(route, config, zoom) {
  const bboxConfig = {
    ...config.bboxScan,
    ...route.bboxScan,
  };
  const stepByZoom = {
    ...config.bboxScan?.stepByZoom,
    ...route.bboxScan?.stepByZoom,
  };
  const step = Number(stepByZoom[String(zoom)] ?? bboxConfig.stepDegrees);
  if (!Number.isFinite(step) || step <= 0) {
    throw new Error(`Missing positive bbox step for zoom ${zoom}`);
  }

  const { bounds } = route;
  const lats = generateRange(bounds.south, bounds.north, step).reverse();
  const lons = generateRange(bounds.west, bounds.east, step);
  const points = [];

  for (const [rowIndex, lat] of lats.entries()) {
    const rowLons = rowIndex % 2 === 0 ? lons : [...lons].reverse();
    for (const lon of rowLons) {
      points.push({ zoom, lat, lon });
    }
  }

  return points;
}

function keypressForSegment(from, to, keyMap) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? keyMap.right : keyMap.left;
  }
  return dy >= 0 ? keyMap.down : keyMap.up;
}

function keypressesForDistance(from, to, pixelsPerKeypress, keyMap) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const horizontal = dx === 0 ? null : dx > 0 ? keyMap.right : keyMap.left;
  const vertical = dy === 0 ? null : dy > 0 ? keyMap.down : keyMap.up;
  const horizontalCount = horizontal ? Math.max(1, Math.ceil(Math.abs(dx) / pixelsPerKeypress)) : 0;
  const verticalCount = vertical ? Math.max(1, Math.ceil(Math.abs(dy) / pixelsPerKeypress)) : 0;
  const count = Math.max(horizontalCount, verticalCount, 1);
  const keys = [];

  for (let index = 0; index < count; index += 1) {
    if (horizontal && index < horizontalCount) keys.push(horizontal);
    if (vertical && index < verticalCount) keys.push(vertical);
  }

  return keys;
}

async function focusMap(page, viewport) {
  await page.bringToFront();
  await page.keyboard.up('Control').catch(() => {});
  await page.mouse.click(Math.round(viewport.width / 2), Math.round(viewport.height / 2));
  await page.waitForTimeout(250);
}

async function pressRepeated(page, key, count, delayMs) {
  for (let index = 0; index < count; index += 1) {
    await page.keyboard.press(key);
    await page.waitForTimeout(delayMs);
  }
  return count;
}

async function runScanRoute(page, route, config) {
  const viewport = config.viewport || { width: 1440, height: 900 };
  const scan = {
    columns: 4,
    rows: 3,
    horizontalSteps: 8,
    verticalSteps: 6,
    settleMs: 1200,
    startDirection: 'right',
    ...config.scan,
    ...route.scan,
  };
  const stepDelayMs = route.stepDelayMs ?? config.stepDelayMs ?? 650;
  const keyMap = {
    right: 'ArrowRight',
    left: 'ArrowLeft',
    down: 'ArrowDown',
    up: 'ArrowUp',
    ...config.keyMap,
    ...route.keyMap,
  };
  let totalKeypresses = 0;
  let horizontalDirection = scan.startDirection === 'left' ? 'left' : 'right';

  await focusMap(page, viewport);
  console.log(
    `Scanning ${scan.columns} column(s) x ${scan.rows} row(s): ${scan.horizontalSteps} horizontal step(s), ${scan.verticalSteps} vertical step(s).`,
  );

  for (let row = 0; row < scan.rows; row += 1) {
    for (let column = 1; column < scan.columns; column += 1) {
      totalKeypresses += await pressRepeated(
        page,
        keyMap[horizontalDirection],
        scan.horizontalSteps,
        stepDelayMs,
      );
      await page.waitForTimeout(scan.settleMs);
    }

    if (row < scan.rows - 1) {
      totalKeypresses += await pressRepeated(page, keyMap.down, scan.verticalSteps, stepDelayMs);
      await page.waitForTimeout(scan.settleMs);
      horizontalDirection = horizontalDirection === 'right' ? 'left' : 'right';
    }
  }

  return totalKeypresses;
}

async function runBboxZoomRoute(page, route, config) {
  const bboxScan = {
    ...config.bboxScan,
    ...route.bboxScan,
  };
  const pointSettleMinMs = bboxScan.pointSettleMinMs ?? bboxScan.pointSettleMs ?? 1800;
  const pointSettleMaxMs = bboxScan.pointSettleMaxMs ?? bboxScan.pointSettleMs ?? pointSettleMinMs;
  const extraPauseMinMs = bboxScan.extraPauseMinMs ?? 0;
  const extraPauseMaxMs = bboxScan.extraPauseMaxMs ?? extraPauseMinMs;
  const points = route.generatedPoints || [];
  if (!points.length) {
    throw new Error(`No generated bbox points for ${route.name}`);
  }

  console.log(`Generated ${points.length} center URL(s) for zoom ${route.zoom}.`);
  console.log(
    `Waits: ${pointSettleMinMs}-${pointSettleMaxMs}ms per center, plus ${extraPauseMinMs}-${extraPauseMaxMs}ms extra pause.`,
  );
  for (const [index, point] of points.entries()) {
    const url = buildUrl(route.baseUrl, point.zoom, point.lat, point.lon);
    const attempts = Math.max(1, (route.bboxScan?.gotoRetries ?? bboxScan.gotoRetries ?? 0) + 1);
    let loaded = false;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: route.bboxScan?.gotoTimeoutMs ?? bboxScan.gotoTimeoutMs ?? route.gotoTimeoutMs ?? config.gotoTimeoutMs ?? 90000,
        });
        loaded = true;
        break;
      } catch (error) {
        console.warn(`Navigation failed (${attempt}/${attempts}) for ${url}: ${error.message}`);
      }
    }

    if (loaded) {
      await waitRandom(page, pointSettleMinMs, pointSettleMaxMs);
      if (extraPauseMaxMs > 0) {
        await waitRandom(page, extraPauseMinMs, extraPauseMaxMs);
      }
    }

    if ((index + 1) % 25 === 0 || index === points.length - 1) {
      console.log(`Visited ${index + 1}/${points.length} center URL(s).`);
    }
  }

  return points.length;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

async function gotoWithRetries(page, url, route, config, bboxScan) {
  const attempts = Math.max(1, (route.bboxScan?.gotoRetries ?? bboxScan.gotoRetries ?? 0) + 1);
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: route.bboxScan?.gotoTimeoutMs ?? bboxScan.gotoTimeoutMs ?? route.gotoTimeoutMs ?? config.gotoTimeoutMs ?? 90000,
      });
      return true;
    } catch (error) {
      console.warn(`Navigation failed (${attempt}/${attempts}) for ${url}: ${error.message}`);
    }
  }
  return false;
}

async function dragMap(page, direction, bboxScan, viewport) {
  const margin = 80;
  const centerX = Math.round(viewport.width / 2);
  const centerY = Math.round(viewport.height / 2);
  const halfX = Math.round((bboxScan.dragPixelsX ?? 1050) / 2);
  const halfY = Math.round((bboxScan.dragPixelsY ?? 650) / 2);
  let startX = centerX;
  let startY = centerY;
  let endX = centerX;
  let endY = centerY;

  if (direction === 'east') {
    startX = clamp(centerX + halfX, margin, viewport.width - margin);
    endX = clamp(centerX - halfX, margin, viewport.width - margin);
  } else if (direction === 'west') {
    startX = clamp(centerX - halfX, margin, viewport.width - margin);
    endX = clamp(centerX + halfX, margin, viewport.width - margin);
  } else if (direction === 'south') {
    startY = clamp(centerY + halfY, margin, viewport.height - margin);
    endY = clamp(centerY - halfY, margin, viewport.height - margin);
  } else if (direction === 'north') {
    startY = clamp(centerY - halfY, margin, viewport.height - margin);
    endY = clamp(centerY + halfY, margin, viewport.height - margin);
  }

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: bboxScan.dragSteps ?? 16 });
  await page.mouse.up();
  if (bboxScan.clickAfterDrag !== false) {
    await waitRandom(page, bboxScan.clickAfterDragDelayMinMs ?? 15, bboxScan.clickAfterDragDelayMaxMs ?? 35);
    await page.mouse.click(endX, endY);
  }
}

async function readMapPosition(page) {
  return parseHashPosition(page.url()) || (await page.evaluate(() => {
    const match = window.location.href.match(/#([0-9]+(?:\.[0-9]+)?)\/(-?[0-9]+(?:\.[0-9]+)?)\/(-?[0-9]+(?:\.[0-9]+)?)/);
    if (!match) return null;
    return {
      zoom: Number(match[1]),
      lat: Number(match[2]),
      lon: Number(match[3]),
      hash: `#${match[1]}/${match[2]}/${match[3]}`,
      url: window.location.href,
    };
  }));
}

function movedEnough(previous, next, direction) {
  if (!previous || !next) return true;
  const deltaLat = next.lat - previous.lat;
  const deltaLon = next.lon - previous.lon;
  if (direction === 'east') return deltaLon > 0.00001;
  if (direction === 'west') return deltaLon < -0.00001;
  if (direction === 'south') return deltaLat < -0.00001;
  if (direction === 'north') return deltaLat > 0.00001;
  return true;
}

function isHorizontalDone(position, direction, bounds, overscan) {
  if (!position) return false;
  return direction === 'east'
    ? position.lon >= bounds.east + overscan
    : position.lon <= bounds.west - overscan;
}

async function dragAndRead(page, direction, bboxScan, viewport) {
  const before = await readMapPosition(page);
  await dragMap(page, direction, bboxScan, viewport);
  await waitRandom(page, bboxScan.pointSettleMinMs ?? bboxScan.pointSettleMs ?? 400, bboxScan.pointSettleMaxMs ?? bboxScan.pointSettleMs ?? 600);
  if ((bboxScan.extraPauseMaxMs ?? 0) > 0) {
    await waitRandom(page, bboxScan.extraPauseMinMs ?? 0, bboxScan.extraPauseMaxMs);
  }
  const after = await readMapPosition(page);
  return {
    before,
    after,
    moved: movedEnough(before, after, direction),
  };
}

async function runBboxDragZoomRoute(page, route, config, zoom) {
  const bboxScan = {
    ...config.bboxScan,
    ...route.bboxScan,
  };
  const viewport = config.viewport || { width: 1440, height: 900 };
  const rowStep = Number(route.bboxScan?.stepByZoom?.[String(zoom)] ?? config.bboxScan?.stepByZoom?.[String(zoom)] ?? 0.1);
  const overscan = Number(bboxScan.edgeOverscanDegrees ?? rowStep);
  const startUrl = buildUrl(route.baseUrl, zoom, route.bounds.north, route.bounds.west);
  const loaded = await gotoWithRetries(page, startUrl, route, config, bboxScan);
  if (!loaded) return 0;

  // Wait for the site's loading overlay to clear before interacting.
  const initialLoadMinMs = bboxScan.initialLoadMinMs ?? 1000;
  const initialLoadMaxMs = bboxScan.initialLoadMaxMs ?? 2000;
  await waitRandom(page, initialLoadMinMs, initialLoadMaxMs);
  await waitRandom(page, bboxScan.pointSettleMinMs ?? 400, bboxScan.pointSettleMaxMs ?? 600);
  let totalDrags = 0;
  let row = 0;
  let direction = 'east';
  let position = await readMapPosition(page);
  const maxRows = bboxScan.maxRowsPerZoom ?? Math.ceil((route.bounds.north - route.bounds.south + overscan * 2) / rowStep) + 20;

  console.log(`Drag scanning ${route.name} zoom ${zoom}. Row step ${rowStep}, overscan ${overscan}, max rows ${maxRows}.`);

  while (position && position.lat >= route.bounds.south - overscan && row < maxRows) {
    let horizontalDrags = 0;
    let stuck = 0;

    while (!isHorizontalDone(position, direction, route.bounds, overscan) && horizontalDrags < (bboxScan.maxHorizontalDragsPerRow ?? 500)) {
      const result = await dragAndRead(page, direction, bboxScan, viewport);
      totalDrags += 1;
      horizontalDrags += 1;
      position = result.after || position;
      if (position && Math.abs(position.zoom - zoom) > 0.01) {
        console.warn(`${route.name}: zoom drifted to ${position.zoom}; resetting to ${zoom}.`);
        await gotoWithRetries(page, buildUrl(route.baseUrl, zoom, position.lat, position.lon), route, config, bboxScan);
        position = await readMapPosition(page);
      }
      stuck = result.moved ? 0 : stuck + 1;
      if (stuck >= (bboxScan.stuckLimit ?? 4)) {
        console.warn(`${route.name} z${zoom} row ${row + 1}: horizontal drag appears stuck; moving to next row.`);
        break;
      }
    }

    console.log(`${route.name} z${zoom}: row ${row + 1} complete after ${horizontalDrags} horizontal drag(s). Center ${position?.hash || 'unknown'}.`);

    if (!position || position.lat < route.bounds.south - overscan) break;

    const targetLat = position.lat - rowStep;
    let verticalDrags = 0;
    stuck = 0;
    while (position.lat > targetLat && position.lat >= route.bounds.south - overscan && verticalDrags < (bboxScan.maxVerticalDragsPerRow ?? 20)) {
      const result = await dragAndRead(page, 'south', bboxScan, viewport);
      totalDrags += 1;
      verticalDrags += 1;
      position = result.after || position;
      if (position && Math.abs(position.zoom - zoom) > 0.01) {
        console.warn(`${route.name}: zoom drifted to ${position.zoom}; resetting to ${zoom}.`);
        await gotoWithRetries(page, buildUrl(route.baseUrl, zoom, position.lat, position.lon), route, config, bboxScan);
        position = await readMapPosition(page);
      }
      stuck = result.moved ? 0 : stuck + 1;
      if (stuck >= (bboxScan.stuckLimit ?? 4)) {
        console.warn(`${route.name} z${zoom} row ${row + 1}: vertical drag appears stuck; ending zoom.`);
        return totalDrags;
      }
    }

    row += 1;
    direction = direction === 'east' ? 'west' : 'east';
  }

  return totalDrags;
}

function getBboxZooms(route) {
  return (route.zooms || [])
    .filter((zoom) => zoom >= MIN_BBOX_ZOOM && zoom <= MAX_BBOX_ZOOM)
    .filter((zoom) => !onlyZoomsFilter || onlyZoomsFilter.has(zoom));
}

async function runBboxRoute(page, route, config, onlyZoom = null) {
  const method = route.bboxScan?.method ?? config.bboxScan?.method ?? 'drag';
  let totalActions = 0;

  const zooms = onlyZoom === null ? getBboxZooms(route) : [onlyZoom];
  for (const zoom of zooms) {
    if (method === 'url') {
      const points = generateBboxPoints(route, config, zoom);
      totalActions += await runBboxZoomRoute(page, { ...route, zoom, generatedPoints: points }, config);
    } else {
      totalActions += await runBboxDragZoomRoute(page, route, config, zoom);
    }
  }

  return totalActions;
}

async function installRouteDrawer(page, options) {
  await page.evaluate(({ drawMode, routePointSpacingPx }) => {
    document.querySelector('[data-watrways-route-drawer]')?.remove();
    document.querySelector('[data-watrways-route-canvas]')?.remove();

    const state = {
      points: [],
      drawing: false,
      ctrlActive: false,
      resolver: null,
      rejecter: null,
    };

    const canvas = document.createElement('canvas');
    canvas.dataset.watrwaysRouteCanvas = 'true';
    canvas.style.cssText = [
      'position: fixed',
      'inset: 0',
      'z-index: 2147483646',
      'pointer-events: none',
      'cursor: default',
      'touch-action: none',
    ].join(';');

    const toolbar = document.createElement('div');
    toolbar.dataset.watrwaysRouteDrawer = 'true';
    toolbar.style.cssText = [
      'position: fixed',
      'left: 16px',
      'top: 16px',
      'z-index: 2147483647',
      'display: flex',
      'gap: 8px',
      'align-items: center',
      'padding: 10px 12px',
      'border-radius: 10px',
      'background: rgba(10, 14, 22, 0.92)',
      'color: white',
      'font: 13px/1.4 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'box-shadow: 0 10px 30px rgba(0, 0, 0, 0.32)',
    ].join(';');

    const label = document.createElement('span');
    label.textContent = 'Ctrl-click route dots. Release Ctrl to move the map. Enter = finish.';

    const finishButton = document.createElement('button');
    finishButton.textContent = 'Finish route';

    const clearButton = document.createElement('button');
    clearButton.textContent = 'Clear';

    for (const button of [finishButton, clearButton]) {
      button.type = 'button';
      button.style.cssText = [
        'border: 0',
        'border-radius: 8px',
        'padding: 6px 10px',
        'background: #f6d365',
        'color: #10141f',
        'font-weight: 700',
        'cursor: pointer',
      ].join(';');
    }

    clearButton.style.background = '#d7e0ea';
    toolbar.append(label, finishButton, clearButton);
    document.body.append(canvas, toolbar);

    const context = canvas.getContext('2d');

    function resize() {
      const ratio = window.devicePixelRatio || 1;
      canvas.width = Math.round(window.innerWidth * ratio);
      canvas.height = Math.round(window.innerHeight * ratio);
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      draw();
    }

    function draw() {
      context.clearRect(0, 0, window.innerWidth, window.innerHeight);
      context.lineWidth = 4;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.strokeStyle = '#ff4d2d';
      context.fillStyle = '#ffef8a';

      if (state.points.length > 1) {
        context.beginPath();
        context.moveTo(state.points[0].x, state.points[0].y);
        for (const point of state.points.slice(1)) {
          context.lineTo(point.x, point.y);
        }
        context.stroke();
      }

      for (const point of state.points) {
        context.beginPath();
        context.arc(point.x, point.y, 4, 0, Math.PI * 2);
        context.fill();
      }
    }

    function setCtrlActive(active) {
      state.ctrlActive = active;
      canvas.style.pointerEvents = active ? 'auto' : 'none';
      canvas.style.cursor = active ? 'crosshair' : 'default';
      label.textContent = active
        ? `Route edit enabled. Ctrl-click dots. Dots: ${state.points.length}. Enter = finish, Backspace = undo.`
        : `Release Ctrl to move the map. Dots: ${state.points.length}. Enter = finish.`;
    }

    function addPoint(event, force = false) {
      const last = state.points.at(-1);
      const point = { x: Math.round(event.clientX), y: Math.round(event.clientY) };
      if (force || !last || Math.hypot(point.x - last.x, point.y - last.y) >= routePointSpacingPx) {
        state.points.push(point);
        setCtrlActive(state.ctrlActive);
        draw();
      }
    }

    function finish() {
      if (state.points.length < 2) {
        label.textContent = 'Draw at least two points before finishing.';
        return;
      }

      const payload = {
        points: state.points,
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio || 1,
        },
      };

      canvas.remove();
      toolbar.remove();
      window.removeEventListener('resize', resize);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      state.resolver?.(payload);
    }

    function clear() {
      state.points = [];
      setCtrlActive(state.ctrlActive);
      draw();
    }

    function undo() {
      state.points.pop();
      setCtrlActive(state.ctrlActive);
      draw();
    }

    function cancel() {
      canvas.remove();
      toolbar.remove();
      window.removeEventListener('resize', resize);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      state.rejecter?.(new Error('Route drawing cancelled by user.'));
    }

    function onKeyDown(event) {
      if (event.key === 'Control') {
        setCtrlActive(true);
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        finish();
      }
      if (event.key === 'Backspace') {
        event.preventDefault();
        undo();
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        cancel();
      }
    }

    function onKeyUp(event) {
      if (event.key === 'Control') {
        state.drawing = false;
        setCtrlActive(false);
      }
    }

    canvas.addEventListener('pointerdown', (event) => {
      if (!state.ctrlActive && !event.ctrlKey) return;
      event.preventDefault();
      if (drawMode === 'waypoints') {
        addPoint(event, true);
        return;
      }
      state.drawing = true;
      addPoint(event);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (drawMode === 'waypoints') return;
      if (!state.drawing) return;
      event.preventDefault();
      addPoint(event);
    });
    canvas.addEventListener('pointerup', (event) => {
      if (drawMode === 'waypoints') return;
      event.preventDefault();
      state.drawing = false;
      addPoint(event);
    });
    canvas.addEventListener('pointerleave', () => {
      state.drawing = false;
    });
    window.addEventListener(
      'wheel',
      (event) => {
        if (!state.ctrlActive) return;
        event.preventDefault();
      },
      { passive: false },
    );
    finishButton.addEventListener('click', finish);
    clearButton.addEventListener('click', clear);
    window.addEventListener('resize', resize);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    resize();
    setCtrlActive(false);

    window.__watrwaysRouteCapture = {
      waitForRoute() {
        return new Promise((resolve, reject) => {
          state.resolver = resolve;
          state.rejecter = reject;
        });
      },
    };
  }, options);
}

async function installManualRecorder(page) {
  await page.evaluate(() => {
    document.querySelector('[data-watrways-manual-recorder]')?.remove();

    const state = {
      startedAt: Date.now(),
      keys: [],
      resolver: null,
      rejecter: null,
    };

    const toolbar = document.createElement('div');
    toolbar.dataset.watrwaysManualRecorder = 'true';
    toolbar.style.cssText = [
      'position: fixed',
      'left: 16px',
      'top: 16px',
      'z-index: 2147483647',
      'display: flex',
      'gap: 8px',
      'align-items: center',
      'padding: 10px 12px',
      'border-radius: 10px',
      'background: rgba(10, 14, 22, 0.92)',
      'color: white',
      'font: 13px/1.4 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'box-shadow: 0 10px 30px rgba(0, 0, 0, 0.32)',
    ].join(';');

    const label = document.createElement('span');
    label.textContent = 'Manual HAR recording. Move the map with arrow keys, then click Finish.';

    const count = document.createElement('span');
    count.textContent = 'Keys: 0';
    count.style.cssText = 'opacity: 0.8';

    const finishButton = document.createElement('button');
    finishButton.type = 'button';
    finishButton.textContent = 'Finish recording';
    finishButton.style.cssText = [
      'border: 0',
      'border-radius: 8px',
      'padding: 6px 10px',
      'background: #f6d365',
      'color: #10141f',
      'font-weight: 700',
      'cursor: pointer',
    ].join(';');

    toolbar.append(label, count, finishButton);
    document.body.append(toolbar);

    function cleanup() {
      toolbar.remove();
      window.removeEventListener('keydown', onKeyDown, true);
    }

    function finish() {
      cleanup();
      state.resolver?.({
        startedAt: state.startedAt,
        finishedAt: Date.now(),
        keys: state.keys,
      });
    }

    function onKeyDown(event) {
      if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
      state.keys.push({
        key: event.key,
        elapsedMs: Date.now() - state.startedAt,
      });
      count.textContent = `Keys: ${state.keys.length}`;
    }

    finishButton.addEventListener('click', finish);
    window.addEventListener('keydown', onKeyDown, true);

    window.__watrwaysManualRecorder = {
      waitForFinish() {
        return new Promise((resolve, reject) => {
          state.resolver = resolve;
          state.rejecter = reject;
        });
      },
    };
  });
}

async function installBoundsCapture(page) {
  await page.evaluate((captureOrder) => {
    document.querySelector('[data-watrways-bounds-capture]')?.remove();

    const state = {
      captures: [],
      resolver: null,
      stateInput: null,
      savedEntries: [],
    };

    const toolbar = document.createElement('div');
    toolbar.dataset.watrwaysBoundsCapture = 'true';
    toolbar.style.cssText = [
      'position: fixed',
      'left: 16px',
      'top: 16px',
      'z-index: 2147483647',
      'display: flex',
      'flex-direction: column',
      'gap: 8px',
      'align-items: flex-start',
      'padding: 10px 12px',
      'border-radius: 10px',
      'background: rgba(10, 14, 22, 0.92)',
      'color: white',
      'font: 13px/1.4 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'box-shadow: 0 10px 30px rgba(0, 0, 0, 0.32)',
    ].join(';');

    const label = document.createElement('span');
    const instructions = document.createElement('strong');
    instructions.textContent = 'Bounds capture: pan to SW, NW, NE, SE in that order. Press Ctrl at each corner.';
    instructions.style.cssText = 'font-size: 14px';

    const row = document.createElement('div');
    row.style.cssText = 'display: flex; gap: 8px; align-items: center; flex-wrap: wrap';

    const stateLabel = document.createElement('label');
    stateLabel.textContent = 'State initials:';

    const stateInput = document.createElement('input');
    stateInput.type = 'text';
    stateInput.maxLength = 4;
    stateInput.placeholder = 'ME';
    stateInput.style.cssText = [
      'width: 64px',
      'border: 1px solid rgba(255,255,255,0.25)',
      'border-radius: 7px',
      'padding: 5px 7px',
      'background: rgba(255,255,255,0.08)',
      'color: white',
      'font: inherit',
      'text-transform: uppercase',
      'outline: none',
    ].join(';');

    const finishButton = document.createElement('button');
    finishButton.type = 'button';
    finishButton.textContent = 'Save bounds';
    finishButton.disabled = true;
    finishButton.style.cssText = [
      'border: 0',
      'border-radius: 8px',
      'padding: 6px 10px',
      'background: #f6d365',
      'color: #10141f',
      'font-weight: 700',
      'cursor: pointer',
      'opacity: 0.55',
    ].join(';');

    const doneButton = document.createElement('button');
    doneButton.type = 'button';
    doneButton.textContent = 'Done';
    doneButton.style.cssText = [
      'border: 1px solid rgba(255,255,255,0.24)',
      'border-radius: 8px',
      'padding: 6px 10px',
      'background: rgba(255,255,255,0.08)',
      'color: white',
      'font-weight: 700',
      'cursor: pointer',
    ].join(';');

    const updateLabel = () => {
      const next = captureOrder[state.captures.length];
      const savedText = state.savedEntries.length ? ` Saved this session: ${state.savedEntries.length}.` : '';
      label.textContent = next
        ? `Pan map to ${next}, then press Ctrl. Captured ${state.captures.length}/4.${savedText}`
        : `All 4 corners captured. Enter state initials and click Save bounds.${savedText}`;
      finishButton.disabled = state.captures.length !== captureOrder.length || !stateInput.value.trim();
      finishButton.style.opacity = finishButton.disabled ? '0.55' : '1';
    };

    row.append(stateLabel, stateInput, finishButton, doneButton);
    toolbar.append(instructions, label, row);
    document.body.append(toolbar);

    function cleanup() {
      toolbar.remove();
      window.removeEventListener('keydown', onKeyDown, true);
      stateInput.removeEventListener('input', onStateInput);
    }

    function onKeyDown(event) {
      if (event.target === stateInput) return;
      if (event.key !== 'Control' || event.repeat) return;
      const corner = captureOrder[state.captures.length];
      if (!corner) return;
      state.captures.push({
        corner,
        url: window.location.href,
        capturedAt: new Date().toISOString(),
      });
      updateLabel();
    }

    function onStateInput() {
      stateInput.value = stateInput.value.toUpperCase();
      updateLabel();
    }

    function saveCurrent() {
      const stateInitials = stateInput.value.trim().toUpperCase();
      if (state.captures.length !== captureOrder.length || !stateInitials) return;
      state.savedEntries.push({
        stateInitials,
        captures: state.captures,
      });
      state.captures = [];
      updateLabel();
    }

    function finishAll() {
      cleanup();
      state.resolver?.(state.savedEntries);
    }

    finishButton.addEventListener('click', saveCurrent);
    doneButton.addEventListener('click', finishAll);
    stateInput.addEventListener('input', onStateInput);
    window.addEventListener('keydown', onKeyDown, true);
    updateLabel();
    stateInput.focus();

    window.__watrwaysBoundsCapture = {
      waitForCapture() {
        return new Promise((resolve) => {
          state.resolver = resolve;
        });
      },
    };
  }, BOUNDS_CAPTURE_ORDER);
}

async function appendJsonArray(filePath, entry) {
  let existing = [];
  try {
    existing = JSON.parse(await fs.readFile(filePath, 'utf8'));
    if (!Array.isArray(existing)) {
      throw new Error(`${filePath} must contain a JSON array.`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  existing.push(entry);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(existing, null, 2)}\n`);
}

function buildBoundsEntry(stateInitials, captures) {
  const parsedCorners = captures.map((capture) => {
    const parsed = parseHashPosition(capture.url);
    if (!parsed) {
      throw new Error(`Could not parse map hash from ${capture.corner} URL: ${capture.url}`);
    }
    return {
      corner: capture.corner,
      ...parsed,
      capturedAt: capture.capturedAt,
    };
  });

  const lats = parsedCorners.map((corner) => corner.lat);
  const lons = parsedCorners.map((corner) => corner.lon);
  const zooms = [...new Set(parsedCorners.map((corner) => corner.zoom))];

  return {
    state: stateInitials.toUpperCase(),
    capturedAt: new Date().toISOString(),
    order: BOUNDS_CAPTURE_ORDER,
    zooms,
    corners: Object.fromEntries(parsedCorners.map((corner) => [corner.corner, corner])),
    bounds: {
      north: Math.max(...lats),
      south: Math.min(...lats),
      west: Math.min(...lons),
      east: Math.max(...lons),
    },
  };
}

async function captureBounds(config) {
  const routes = Array.isArray(config.routes) ? config.routes : [];
  const firstRoute = routes[0] || {};
  const initialUrl =
    args.get('url') ||
    firstRoute.url ||
    buildUrl(firstRoute.baseUrl, firstRoute.zooms?.[0] || 10, firstRoute.bounds?.south || 43.2413, firstRoute.bounds?.west || -70.986);
  const boundsFile = resolveFromRepo(args.get('boundsFile') || config.boundsFile || 'scripts/route-bounds.json');
  assertHeadedDisplayAvailable();
  const browser = await chromium.launch({ headless });

  try {
    const context = await browser.newContext({
      viewport: config.viewport || { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(initialUrl, {
      waitUntil: 'domcontentloaded',
      timeout: config.gotoTimeoutMs || 90000,
    });
    await page.waitForTimeout(config.settleMs || 3500);
    await installBoundsCapture(page);

    console.log('Bounds capture is ready in the browser overlay.');
    const captureResults = await page.evaluate(() => window.__watrwaysBoundsCapture.waitForCapture());
    if (!captureResults.length) {
      console.log('No bounds captured.');
      await context.close();
      return;
    }

    const entries = captureResults.map((captureResult) =>
      buildBoundsEntry(captureResult.stateInitials, captureResult.captures),
    );
    for (const entry of entries) {
      await appendJsonArray(boundsFile, entry);
    }
    await context.close();
    console.log(`Saved ${entries.length} bounds entr${entries.length === 1 ? 'y' : 'ies'} to ${boundsFile}`);
    for (const entry of entries) {
      console.log(`${entry.state}: ${JSON.stringify(entry.bounds)}`);
    }
  } finally {
    await browser.close();
  }
}

async function followRoute(page, routeCapture, options) {
  const { points } = routeCapture;
  const stepDelayMs = options.stepDelayMs ?? 180;
  const segmentDelayMs = options.segmentDelayMs ?? 0;
  const centerDelayMs = options.centerDelayMs ?? stepDelayMs;
  const centerStepPx = options.centerStepPx ?? 48;
  const keyMap = {
    right: 'ArrowRight',
    left: 'ArrowLeft',
    down: 'ArrowDown',
    up: 'ArrowUp',
    ...options.keyMap,
  };
  let totalKeypresses = 0;

  await focusMap(page, routeCapture.viewport);

  if (options.centerBeforeRoute !== false && points.length > 0) {
    const viewportCenter = {
      x: Math.round(routeCapture.viewport.width / 2),
      y: Math.round(routeCapture.viewport.height / 2),
    };
    const centeringKeys = keypressesForDistance(viewportCenter, points[0], centerStepPx, keyMap);
    console.log(`Centering on first route dot with ${centeringKeys.length} arrow-key press(es)...`);
    for (const key of centeringKeys) {
      await page.keyboard.press(key);
      totalKeypresses += 1;
      await page.waitForTimeout(centerDelayMs);
    }
    await page.waitForTimeout(segmentDelayMs);
  }

  for (let index = 1; index < points.length; index += 1) {
    const key = keypressForSegment(points[index - 1], points[index], keyMap);
    await page.keyboard.press(key);
    totalKeypresses += 1;
    await page.waitForTimeout(stepDelayMs);
    if (segmentDelayMs > 0) {
      await page.waitForTimeout(segmentDelayMs);
    }
  }

  return totalKeypresses;
}

async function main() {
  const config = JSON.parse(await fs.readFile(routesFile, 'utf8'));
  const tileCapture = createTileCaptureManager(config);
  if (command === 'capture bounds' || command === 'bounds' || command === 'capture-bounds') {
    await captureBounds(config);
    return;
  }

  const allRoutes = Array.isArray(config.routes) ? config.routes : [];
  const stateFilter = getStateFilter();
  const stateRoutes = filterRoutesByState(allRoutes, stateFilter);
  const routePartition = getRoutePartition();
  const proxyIndex = getProxyIndex();

  // Strip support: worker receives --stripIndex=N --stripCount=M and covers only
  // that horizontal slice of each route's bbox (north-south split)
  const stripIndex = Number(args.get('stripIndex') ?? -1);
  const stripCount = Number(args.get('stripCount') ?? 1);

  let routes = partitionRoutes(stateRoutes, routePartition);
  if (!routes.length) {
    const stateDesc = stateFilter ? ` for state ${stateFilter}` : '';
    const partDesc = routePartition ? ` partition ${routePartition}` : '';
    throw new Error(`No routes configured in ${routesFile}${stateDesc}${partDesc}`);
  }

  if (stripIndex >= 0 && stripCount > 1) {
    routes = routes.map((r) => {
      if (!r.bounds) return r;
      const { north, south } = r.bounds;
      const h = (north - south) / stripCount;
      return {
        ...r,
        bounds: {
          ...r.bounds,
          north: north - stripIndex * h,
          south: north - (stripIndex + 1) * h,
        },
      };
    });
  }

  // --- Multi-worker pool launcher ---
  const proxyRange = getProxyRange();
  const workerCount = Number(args.get('workers') || (proxyRange ? proxyRange.length : 0));

  if (workerCount > 1 && !args.has('workerLabel')) {
    const n = workerCount;

    // Unique zooms across all routes, sorted ascending
    const uniqueZooms = [...new Set(routes.flatMap((r) => r.mode === 'bbox' ? getBboxZooms(r) : []))].sort((a, b) => a - b);
    if (!uniqueZooms.length) throw new Error('No bbox zooms found to distribute across workers.');

    // Interleave zooms from both ends: [7,14,8,13,9,12,10,11]
    const zoomOrder = [];
    let lo = 0;
    let hi = uniqueZooms.length - 1;
    while (lo <= hi) {
      zoomOrder.push(uniqueZooms[lo++]);
      if (lo <= hi) zoomOrder.push(uniqueZooms[hi--]);
    }

    // Each zoom gets N strip tasks — all N strips of the same zoom are grouped together
    // so all workers can pile onto the same zoom simultaneously
    const tasks = zoomOrder.flatMap((zoom) =>
      Array.from({ length: n }, (_, si) => ({ zoom, stripIndex: si, stripCount: n })),
    );

    console.log(`Worker pool: ${n} concurrent workers, ${tasks.length} tasks (${uniqueZooms.length} zoom(s) × ${n} strip(s))`);
    console.log(`Zoom order: [${zoomOrder.join(', ')}]`);
    console.log(`Proxies: ${proxyRange ? proxyRange.join(', ') : proxyIndex ?? 'none'}`);

    const baseArgs = process.argv.slice(2).filter((a) =>
      !a.startsWith('--workers') &&
      !a.startsWith('--proxies') &&
      !a.startsWith('--stripIndex') &&
      !a.startsWith('--stripCount') &&
      !/^--proxy=\d+-\d+$/.test(a),
    );

    let taskIndex = 0;
    let proxySlot = 0;
    const running = new Set();

    function spawnNext() {
      if (taskIndex >= tasks.length) return;
      const { zoom, stripIndex: si, stripCount: sc } = tasks[taskIndex];
      const label = `W${taskIndex + 1}(z${zoom}-s${si + 1}/${sc})`;
      const workerProxy = proxyRange ? proxyRange[proxySlot % proxyRange.length] : proxyIndex;
      const proxyArg = workerProxy != null ? [`--proxy=${workerProxy}`] : [];
      taskIndex += 1;
      proxySlot += 1;

      console.log(`[${label}] Starting${workerProxy != null ? ` proxy ${workerProxy}` : ''}`);
      const child = spawn(
        process.execPath,
        [process.argv[1], ...baseArgs, ...proxyArg,
          `--onlyZooms=${zoom}`,
          `--stripIndex=${si}`,
          `--stripCount=${sc}`,
          `--workerLabel=${label}`],
        { stdio: 'inherit' },
      );

      const p = new Promise((res) => child.on('close', res)).then(() => {
        console.log(`[${label}] Done. Tasks remaining: ${tasks.length - taskIndex}`);
        running.delete(p);
        spawnNext();
      });
      running.add(p);
    }

    for (let i = 0; i < n; i++) spawnNext();
    while (running.size > 0) await Promise.race([...running]);
    return;
  }

  const outputDir = resolveFromRepo(args.get('outputDir') || config.outputDir || 'scripts/route-hars');
  await fs.mkdir(outputDir, { recursive: true });

  const proxyLaunchOptions = getProxyLaunchOptions(config, proxyIndex);
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  assertHeadedDisplayAvailable();
  const browser = await chromium.launch({
    headless,
    ...(executablePath ? { executablePath } : {}),
    ...proxyLaunchOptions,
  });
  const stateDesc = stateFilter ? ` [state=${stateFilter}]` : '';
  console.log(`Loaded ${routes.length} route(s) from ${routesFile}${stateDesc}`);
  if (stateFilter) {
    console.log(`State filter: ${stateFilter} matched ${stateRoutes.length}/${allRoutes.length} total route(s).`);
  }
  if (routePartition) {
    console.log(`Running partition ${routePartition}/${ROUTE_PARTITION_COUNT} from ${stateRoutes.length} route(s).`);
    console.log(`Partition routes: ${routes.map((route) => route.name).join(', ')}`);
  }
  if (proxyIndex) {
    const proxyPort = Number(config.proxy.startPort) + proxyIndex - 1;
    console.log(`Using proxy ${proxyIndex}: ${config.proxy.serverHost}:${proxyPort}`);
  }
  console.log(`HAR output directory: ${outputDir}`);
  if (tileCapture.enabled) {
    console.log(
      `Live tile capture: enabled (${tileCapture.maxConcurrentWrites} concurrent write(s)) into ${tileCapture.baseOutputDir}\\{STATE}_tiles`,
    );
  }

  try {
    for (const [index, route] of routes.entries()) {
      const routeNumber = String(index + 1).padStart(2, '0');
      const firstBboxZoom = route.mode === 'bbox' ? route.zooms?.[0] : null;
      const zoom = route.zoom ?? firstBboxZoom ?? getZoomFromUrl(route.url);
      const name = slugify(route.name || `route-${routeNumber}-z${zoom}`);
      const keyLogPath = path.join(outputDir, `${routeNumber}-${name}-z${zoom}.keys.json`);

      console.log(`\n[${index + 1}/${routes.length}] Opening ${route.name || route.url}`);
      console.log(`Zoom from URL hash: ${zoom}`);

      if (route.mode === 'bbox') {
        const bboxZooms = getBboxZooms(route);
        for (const bboxZoom of bboxZooms) {
          const harPath = path.join(outputDir, `${name.toUpperCase()}_${bboxZoom}.har`);
          console.log(`\n[${index + 1}/${routes.length}] ${route.name} zoom ${bboxZoom}`);

          const context = await browser.newContext({
            viewport: config.viewport || { width: 1440, height: 900 },
            recordHar: {
              path: harPath,
              content: 'embed',
              mode: 'full',
            },
          });

          try {
            const page = await context.newPage();
            tileCapture.attachToPage(page, route);
            const totalActions = await runBboxRoute(page, route, config, bboxZoom);
            const actionLabel =
              route.bboxScan?.method === 'url' || config.bboxScan?.method === 'url'
                ? 'center URL visit(s)'
                : 'drag(s)';
            await page.waitForTimeout(route.afterRouteWaitMs || config.afterRouteWaitMs || 2500);
            await tileCapture.flush();
            console.log(`Completed ${totalActions} ${actionLabel}.`);
          } finally {
            await context.close();
            console.log(`Saved HAR: ${harPath}`);
          }
        }
        continue;
      }

      const harPath = path.join(outputDir, `${routeNumber}-${name}-z${zoom}.har`);

      const context = await browser.newContext({
        viewport: config.viewport || { width: 1440, height: 900 },
        recordHar: {
          path: harPath,
          content: 'embed',
          mode: 'full',
        },
      });

      try {
        const page = await context.newPage();
        tileCapture.attachToPage(page, route);
        const initialUrl =
          route.mode === 'bbox'
            ? buildUrl(route.baseUrl, route.zooms[0], route.bounds.north, route.bounds.west)
            : route.url;
        await page.goto(initialUrl, {
          waitUntil: 'domcontentloaded',
          timeout: route.gotoTimeoutMs || config.gotoTimeoutMs || 90000,
        });
        await page.waitForTimeout(route.settleMs || config.settleMs || 3500);

        let actionLabel = 'arrow-key press(es)';
        let totalKeypresses;
        if (route.mode === 'bbox') {
          totalKeypresses = await runBboxRoute(page, route, config);
          actionLabel = route.bboxScan?.method === 'url' || config.bboxScan?.method === 'url' ? 'center URL visit(s)' : 'drag(s)';
        } else if (route.mode === 'manual') {
          await focusMap(page, config.viewport || { width: 1440, height: 900 });
          await installManualRecorder(page);
          console.log('Manual mode: move the map yourself with arrow keys, then click "Finish recording".');
          const keyLog = await page.evaluate(() => window.__watrwaysManualRecorder.waitForFinish());
          await fs.writeFile(keyLogPath, JSON.stringify(keyLog, null, 2));
          totalKeypresses = keyLog.keys.length;
          console.log(`Saved key log: ${keyLogPath}`);
        } else if (route.mode === 'scan') {
          totalKeypresses = await runScanRoute(page, route, config);
        } else {
          await installRouteDrawer(page, {
            drawMode: route.drawMode ?? config.drawMode ?? 'waypoints',
            routePointSpacingPx: route.routePointSpacingPx ?? config.routePointSpacingPx ?? 36,
          });

          console.log('Ctrl-click route dots, then press Enter or click "Finish route".');
          const routeCapture = await page.evaluate(() => window.__watrwaysRouteCapture.waitForRoute());
          console.log(`Captured ${routeCapture.points.length} route points. Following with arrow keys...`);

          totalKeypresses = await followRoute(page, routeCapture, {
            stepDelayMs: route.stepDelayMs ?? config.stepDelayMs,
            segmentDelayMs: route.segmentDelayMs ?? config.segmentDelayMs,
            centerBeforeRoute: route.centerBeforeRoute ?? config.centerBeforeRoute,
            centerStepPx: route.centerStepPx ?? config.centerStepPx,
            centerDelayMs: route.centerDelayMs ?? config.centerDelayMs,
            keyMap: {
              ...config.keyMap,
              ...route.keyMap,
            },
          });
        }

        await page.waitForTimeout(route.afterRouteWaitMs || config.afterRouteWaitMs || 2500);
        await tileCapture.flush();
        console.log(`Completed ${totalKeypresses} ${actionLabel}.`);
      } finally {
        await context.close();
        console.log(`Saved HAR: ${harPath}`);
      }
    }
    tileCapture.logSummary();
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  process.exit(process.exitCode || 0);
});
