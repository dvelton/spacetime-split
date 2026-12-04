import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('../web/', import.meta.url)));
const port = Number.parseInt(process.env.PORT ?? '43173', 10);
const measurements = new Map();
const limitChecks = new Map();
const createCounts = new Map();
const roundCreateCounts = new Map();
const finishedCounts = new Map();
let nextMeasurementId = 1;
let createRequestCount = 0;
let createThrottleCount = 0;
let measurementGetCount = 0;
let releaseStaleLimit = null;
let releaseSlowPreflight = null;
let releaseSlowStartup = null;
let releaseEarlyPoll = null;
let earlyPollHeld = false;
let releaseEarlyBody = null;
let earlyBodyHeld = false;

function incrementCount(map, key) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Mock gate timed out.');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const nodes = {
  'oci-us-ashburn-1': {
    asn: 31898,
    city: 'Ashburn',
    country: 'US',
    latitude: 39.04,
    longitude: -77.49,
    network: 'Oracle',
    pop: 'IAD',
    servedBy: 'cache-iad-test-IAD'
  },
  'oci-ap-sydney-1': {
    asn: 31898,
    city: 'Sydney',
    country: 'AU',
    latitude: -33.77,
    longitude: 150.9,
    network: 'Oracle',
    pop: 'WSI',
    servedBy: 'cache-wsi-test-WSI'
  }
};

const contentTypes = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8']
]);

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    'access-control-allow-headers': '*',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    ...headers
  });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function formatFastlyTimer(actualSeconds) {
  const integer = Math.floor(actualSeconds);
  const fraction = actualSeconds - integer;
  const displayedInteger = integer + (fraction > 0.5 ? 1 : 0);
  return `S${displayedInteger}.${String(Math.round(fraction * 1_000_000)).padStart(6, '0')},VS0,VE1`;
}

function eventSecond(sample, tag) {
  const virginia = [1_800_000_001.91, 1_800_000_001.93, 1_800_000_001.95, 1_800_000_001.97];
  const sydney = [1_800_000_001.918, 1_800_000_001.946, 1_800_000_001.982, 1_800_000_002.025];
  return (tag === 'oci-us-ashburn-1' ? virginia : sydney)[sample - 1];
}

function finishedMeasurement(record) {
  const node = nodes[record.tag];
  const actualSeconds = eventSecond(record.sample, record.tag);
  const responseDate = new Date(Math.floor(actualSeconds) * 1_000).toUTCString();
  const query = new URLSearchParams(record.request.measurementOptions.request.query);
  const rejectedSample = record.tag === 'oci-ap-sydney-1'
    && (record.sample === 4 || query.get('scenario') === 'fail-sydney');
  const echoedQuery = new URLSearchParams(record.request.measurementOptions.request.query);
  if (record.polls >= 3
      && record.tag === 'oci-us-ashburn-1'
      && record.sample === 1
      && query.get('scenario') === 'wrong-round-replay') {
    echoedQuery.set('round', 'different-round');
  }
  return {
    createdAt: '2027-01-15T08:00:00.000Z',
    id: record.id,
    limit: 1,
    locations: record.request.locations,
    measurementOptions: {
      ...record.request.measurementOptions,
      request: {
        ...record.request.measurementOptions.request,
        query: echoedQuery.toString()
      }
    },
    probesCount: 1,
    results: [{
      probe: {
        asn: node.asn,
        city: node.city,
        continent: node.country === 'US' ? 'NA' : 'OC',
        country: node.country,
        latitude: node.latitude,
        longitude: node.longitude,
        network: node.network,
        region: node.country === 'US' ? 'Northern America' : 'Australia and New Zealand',
        resolvers: ['private'],
        state: node.country === 'US' ? 'VA' : null,
        tags: [record.tag, 'oci', 'datacenter-network']
      },
      result: {
        headers: {
          date: responseDate,
          'x-fastly-request-id': `mock-${record.id}`,
          'x-served-by': node.servedBy,
          'x-timer': formatFastlyTimer(actualSeconds)
        },
        rawBody: 'Spacetime Split timing target',
        rawHeaders: '',
        rawOutput: '',
        resolvedAddress: '127.0.0.1',
        status: 'finished',
        statusCode: rejectedSample ? 404 : 200,
        statusCodeName: rejectedSample ? 'Not Found' : 'OK',
        timings: { dns: 1, download: 1, firstByte: 1, tcp: 1, tls: 1, total: 5 },
        tls: { authorized: true },
        truncated: false
      }
    }],
    status: 'finished',
    target: record.request.target,
    type: 'http',
    updatedAt: '2027-01-15T08:00:01.000Z'
  };
}

async function handleMockApi(request, response, url) {
  if (request.method === 'OPTIONS') {
    sendJson(response, 204, null);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/mock/v1/limits') {
    const scenario = url.searchParams.get('scenario');
    const check = (limitChecks.get(scenario) ?? 0) + 1;
    limitChecks.set(scenario, check);
    if (scenario === 'stale-limits' && check === 4) {
      await new Promise((resolve) => {
        releaseStaleLimit = resolve;
      });
      releaseStaleLimit = null;
    }
    if (scenario === 'slow-preflight' && check === 2) {
      await new Promise((resolve) => {
        releaseSlowPreflight = resolve;
      });
      releaseSlowPreflight = null;
    }
    if (scenario === 'slow-startup' && check === 1) {
      await new Promise((resolve) => {
        releaseSlowStartup = resolve;
      });
      releaseSlowStartup = null;
    }
    if (scenario === 'quota-after-run' && check >= 5) {
      sendJson(response, 503, { error: 'Capacity service unavailable.' });
      return;
    }
    const limited = scenario === 'rate-limited'
      || (scenario === 'short-quota' && check === 1)
      || (scenario === 'quota-after-run' && check >= 4)
      || (scenario === 'exact-balance' && check >= 3);
    sendJson(response, 200, {
      rateLimit: {
        measurements: {
          create: {
            limit: 250,
            remaining: limited ? 0 : (scenario === 'exact-balance' ? 8 : 250),
            reset: limited ? 120 : 3_600,
            type: 'ip'
          }
        }
      }
    });
    return;
  }

  if (request.method === 'POST' && url.pathname === '/mock/v1/measurements') {
    createRequestCount += 1;
    const body = await readJson(request);
    const tag = body.locations?.[0]?.tags?.[0];
    if (!nodes[tag]) {
      sendJson(response, 422, { error: 'Unknown mock probe.' });
      return;
    }
    const query = new URLSearchParams(body.measurementOptions?.request?.query);
    const scenario = query.get('scenario');
    const round = query.get('round');
    incrementCount(createCounts, `${scenario}:${tag}`);
    incrementCount(roundCreateCounts, `${scenario}:${round}:${tag}`);
    if (query.get('scenario') === 'partial-allocation'
        && tag === 'oci-ap-sydney-1'
        && Number(query.get('sample')) === 4) {
      await waitUntil(() => (roundCreateCounts.get(`partial-allocation:${round}:oci-us-ashburn-1`) ?? 0) === 4);
      sendJson(response, 429, { error: 'The gate is purple.' }, { 'retry-after': '60' });
      createThrottleCount += 1;
      return;
    }
    if (['early-create-throttle', 'empty-create-throttle', 'reset-header-throttle', 'zero-reset-throttle'].includes(scenario)
        && tag === 'oci-ap-sydney-1'
        && Number(query.get('sample')) === 4) {
      response.writeHead(429, {
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
        ...(scenario === 'reset-header-throttle'
          ? { 'x-ratelimit-reset': '1800' }
          : scenario === 'zero-reset-throttle'
            ? { 'x-ratelimit-reset': '0' }
            : { 'retry-after': '60' })
      });
      createThrottleCount += 1;
      if (scenario === 'early-create-throttle') {
        response.flushHeaders();
        earlyBodyHeld = true;
        await new Promise((resolve) => {
          releaseEarlyBody = resolve;
        });
        releaseEarlyBody = null;
        earlyBodyHeld = false;
      }
      response.end();
      return;
    }
    const id = `mock-measurement-${nextMeasurementId}`;
    nextMeasurementId += 1;
    measurements.set(id, {
      id,
      pollThrottled: false,
      polls: 0,
      request: body,
      sample: Number(query.get('sample')),
      tag
    });
    sendJson(response, 202, { id, probesCount: 1 });
    return;
  }

  const match = /^\/mock\/v1\/measurements\/([^/]+)$/u.exec(url.pathname);
  if (request.method === 'GET' && match) {
    measurementGetCount += 1;
    const record = measurements.get(match[1]);
    if (!record) {
      sendJson(response, 404, { error: 'Measurement not found.' });
      return;
    }
    const scenario = new URLSearchParams(record.request.measurementOptions.request.query).get('scenario');
    if (scenario === 'early-create-throttle' && record.sample === 1 && !record.earlyPollReleased) {
      earlyPollHeld = true;
      await new Promise((resolve) => {
        releaseEarlyPoll = resolve;
      });
      releaseEarlyPoll = null;
      earlyPollHeld = false;
      record.earlyPollReleased = true;
    }
    if (scenario === 'empty-poll-throttle' && !record.pollThrottled) {
      record.pollThrottled = true;
      response.writeHead(429, {
        'access-control-allow-origin': '*',
        'cache-control': 'no-store'
      });
      response.end();
      return;
    }
    if (scenario === 'long-poll-throttle' && !record.pollThrottled) {
      record.pollThrottled = true;
      sendJson(response, 429, { error: 'Please wait.' }, { 'retry-after': '3600' });
      return;
    }
    if (scenario === 'poll-throttle' && !record.pollThrottled) {
      record.pollThrottled = true;
      sendJson(response, 429, { error: 'The moon is temporarily unavailable.' }, { 'retry-after': '1' });
      return;
    }
    record.polls += 1;
    if (record.polls === 1) {
      sendJson(response, 200, {
        createdAt: '2027-01-15T08:00:00.000Z',
        id: record.id,
        probesCount: 1,
        results: [],
        status: 'in-progress',
        target: record.request.target,
        type: 'http',
        updatedAt: '2027-01-15T08:00:00.000Z'
      });
      return;
    }
    if (record.polls >= 3) {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
    incrementCount(finishedCounts, scenario);
    sendJson(response, 200, finishedMeasurement(record));
    return;
  }

  sendJson(response, 404, { error: 'Mock endpoint not found.' });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  try {
    if (url.pathname === '/healthz') {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/mock/test/state') {
      sendJson(response, 200, {
        createRequestCount,
        createThrottleCount,
        earlyPollHeld,
        createCounts: Object.fromEntries(createCounts),
        earlyBodyHeld,
        finishedCounts: Object.fromEntries(finishedCounts),
        limitChecks: Object.fromEntries(limitChecks),
        measurementGetCount
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/mock/test/release-stale-limit') {
      releaseStaleLimit?.();
      sendJson(response, 200, { released: releaseStaleLimit !== null });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/mock/test/release-slow-preflight') {
      releaseSlowPreflight?.();
      sendJson(response, 200, { released: releaseSlowPreflight !== null });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/mock/test/release-slow-startup') {
      releaseSlowStartup?.();
      sendJson(response, 200, { released: releaseSlowStartup !== null });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/mock/test/release-early-poll') {
      releaseEarlyPoll?.();
      sendJson(response, 200, { released: releaseEarlyPoll !== null });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/mock/test/release-early-body') {
      releaseEarlyBody?.();
      sendJson(response, 200, { released: releaseEarlyBody !== null });
      return;
    }
    if (url.pathname.startsWith('/mock/')) {
      await handleMockApi(request, response, url);
      return;
    }

    const relativePath = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const filePath = path.resolve(root, relativePath);
    if (!filePath.startsWith(`${root}${path.sep}`)) {
      sendJson(response, 403, { error: 'Forbidden' });
      return;
    }

    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) {
      throw new Error('Not a file');
    }
    response.writeHead(200, {
      'cache-control': 'no-store',
      'content-type': contentTypes.get(path.extname(filePath)) ?? 'application/octet-stream'
    });
    createReadStream(filePath).pipe(response);
  } catch (error) {
    if (!response.headersSent) {
      sendJson(response, 404, { error: error instanceof SyntaxError ? 'Invalid JSON.' : 'Not found.' });
    } else {
      response.destroy(error);
    }
  }
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`Spacetime Split test harness listening on http://127.0.0.1:${port}\n`);
});

function stop() {
  server.close(() => process.exit(0));
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
