import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

function findChrome() {
  const executableNames = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    ...String(process.env.PATH ?? '').split(path.delimiter).flatMap((directory) => (
      executableNames.map((name) => path.join(directory, name))
    ))
  ].filter(Boolean);
  const chrome = candidates.find((candidate) => existsSync(candidate));
  if (!chrome) {
    throw new Error('Chrome or Chromium is required for the dependency-free browser test. Set CHROME_PATH if needed.');
  }
  return chrome;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForUrl(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return response;
      }
    } catch {
      // The process may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CdpClient {
  constructor(webSocketUrl) {
    this.eventWaiters = new Map();
    this.nextId = 1;
    this.pending = new Map();
    this.socket = new WebSocket(webSocketUrl);
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', reject, { once: true });
    });
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.method && this.eventWaiters.has(message.method)) {
        const waiter = this.eventWaiters.get(message.method).shift();
        clearTimeout(waiter.timer);
        waiter.resolve(message.params);
        if (this.eventWaiters.get(message.method).length === 0) {
          this.eventWaiters.delete(message.method);
        }
      }
      if (!message.id || !this.pending.has(message.id)) {
        return;
      }
      const { reject, resolve } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) {
        reject(new Error(message.error.message));
      } else {
        resolve(message.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { reject, resolve });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      awaitPromise: true,
      expression,
      returnByValue: true
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text);
    }
    return result.result.value;
  }

  waitForEvent(method, timeoutMs = 12_000) {
    return new Promise((resolve, reject) => {
      const waiter = {
        reject,
        resolve,
        timer: setTimeout(() => {
          const waiters = this.eventWaiters.get(method) ?? [];
          const index = waiters.indexOf(waiter);
          if (index >= 0) {
            waiters.splice(index, 1);
          }
          reject(new Error(`Timed out waiting for CDP event ${method}`));
        }, timeoutMs)
      };
      const waiters = this.eventWaiters.get(method) ?? [];
      waiters.push(waiter);
      this.eventWaiters.set(method, waiters);
    });
  }

  close() {
    this.socket.close();
  }
}

async function reloadAndWait(client, trigger) {
  const loaded = client.waitForEvent('Page.loadEventFired');
  await trigger();
  await loaded;
}

async function waitForExpression(client, expression, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await client.evaluate(expression)) {
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Browser condition timed out: ${expression}${lastError ? ` (${lastError.message})` : ''}`);
}

async function stopProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill('SIGTERM');
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    new Promise((resolve) => setTimeout(() => resolve(false), 2_000))
  ]);
  if (exited) {
    return;
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000))
    ]);
  }
}

const webPort = await freePort();
const debugPort = await freePort();
const userDataDirectory = await mkdtemp(path.join(os.tmpdir(), 'spacetime-split-chrome-'));
let server;
let chrome;
let client;

try {
  server = spawn(process.execPath, ['scripts/test-harness.js'], {
    cwd: projectRoot,
    env: { ...process.env, PORT: String(webPort) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverErrors = '';
  server.stderr.on('data', (chunk) => {
    serverErrors += chunk;
  });
  await waitForUrl(`http://127.0.0.1:${webPort}/healthz`);

  chrome = spawn(findChrome(), [
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-gpu',
    '--headless=new',
    '--no-first-run',
    '--no-sandbox',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDataDirectory}`
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeErrors = '';
  chrome.stderr.on('data', (chunk) => {
    chromeErrors += chunk;
  });
  await waitForUrl(`http://127.0.0.1:${debugPort}/json/version`);

  const tabResponse = await fetch(
    `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${webPort}/`)}`,
    { method: 'PUT' }
  );
  const tab = await tabResponse.json();
  client = new CdpClient(tab.webSocketDebuggerUrl);
  await client.connect();
  await Promise.all([client.send('Page.enable'), client.send('Runtime.enable')]);
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");

  assert.equal(await client.evaluate('document.title'), 'Spacetime Split');
  assert.match(await client.evaluate("document.querySelector('#status-copy').textContent"), /Globalping probes are ready/u);

  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'measuring'");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), true);
  await client.evaluate("document.querySelector('.header-link').click()");
  await waitForExpression(client, "location.hash === '#how-it-works'");
  await client.evaluate('history.back()');
  await waitForExpression(client, "location.hash === ''");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");
  await waitForExpression(client, "!document.querySelector('#split-button').disabled");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), false);
  assert.equal(await client.evaluate("document.querySelector('#result-title').textContent"), 'There is no universal first.');
  assert.match(await client.evaluate("document.querySelector('#margin-value').textContent"), /ms$/u);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).measurements.length"), 8);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).measurements.filter((item) => item.selected).length"), 2);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).measurements.filter((item) => item.accepted).length"), 7);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).failures[0].measurementId !== null"), true);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).rawMeasurements.length"), 8);
  assert.equal(await client.evaluate("document.querySelector('#raw-certificate').textContent.includes('\\\"correctionApplied\\\": true')"), true);

  await client.evaluate("document.querySelector('#tie-frame-button').click()");
  await waitForExpression(client, "document.querySelector('#observer-order').textContent.includes('simultaneous')");
  await client.evaluate(`(() => {
    const slider = document.querySelector('#velocity-slider');
    slider.value = '0.95';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(await client.evaluate("document.querySelector('#observer-order').textContent.includes('simultaneous')"), false);

  await reloadAndWait(client, () => client.evaluate(`(() => {
    const evidence = JSON.parse(document.querySelector('#raw-certificate').textContent);
    delete evidence.rawMeasurements;
    const bytes = new TextEncoder().encode(JSON.stringify(evidence));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
    location.hash = 'result=' + encoded;
    setTimeout(() => location.reload(), 0);
  })()`));
  await waitForExpression(client, "JSON.parse(document.querySelector('#raw-certificate').textContent).verification.status === 'mock-revalidated'");
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).rawMeasurements.length"), 8);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).measurements.filter((item) => item.accepted).length"), 7);
  const replayedRoundId = await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).roundId");

  await reloadAndWait(client, () => client.evaluate(`(() => {
    const evidence = JSON.parse(document.querySelector('#raw-certificate').textContent);
    delete evidence.rawMeasurements;
    const bytes = new TextEncoder().encode(JSON.stringify(evidence));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
    location.hash = 'result=' + encoded;
    setTimeout(() => location.reload(), 0);
  })()`));

  await waitForExpression(client, "!document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, `(() => {
    try {
      const evidence = JSON.parse(document.querySelector('#raw-certificate').textContent);
      return document.querySelector('#experiment-shell').dataset.state === 'success'
        && evidence.verification.status === 'mock-validated'
        && evidence.roundId !== ${JSON.stringify(replayedRoundId)}
        && evidence.analysis !== null
        && evidence.events.length === 2;
    } catch {
      return false;
    }
  })()`);
  assert.equal(await client.evaluate('location.hash'), '');
  const newRoundId = await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).roundId");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).roundId"), newRoundId);

  await reloadAndWait(client, () => client.evaluate(`(() => {
    const evidence = JSON.parse(document.querySelector('#raw-certificate').textContent);
    delete evidence.rawMeasurements;
    evidence.measurements[0].measurementId = 'missing-measurement';
    const bytes = new TextEncoder().encode(JSON.stringify(evidence));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
    location.hash = 'result=' + encoded;
    setTimeout(() => location.reload(), 0);
  })()`));
  await waitForExpression(client, "document.querySelector('#result-eyebrow').textContent === 'Unverified shared snapshot'");
  assert.equal(await client.evaluate("document.querySelector('#velocity-slider').disabled"), true);

  const failedRoundLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=fail-sydney` });
  await failedRoundLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'inconclusive'");
  assert.equal(await client.evaluate("document.querySelector('#result-title').textContent"), 'No usable cross-edge pair was returned.');
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).measurements.length"), 8);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).failures.length"), 4);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).rawMeasurements.length"), 8);

  const cleanPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/` });
  await cleanPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");

  const partialPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=partial-allocation` });
  await partialPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");
  assert.equal(await client.evaluate("document.querySelector('#share-button').disabled"), true);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).measurements.some((item) => item.measurementId === null)"), true);
  assert.equal(await client.evaluate("document.querySelector('#node-status').dataset.status"), 'limited');
  assert.equal(await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createCounts['partial-allocation:oci-us-ashburn-1'])"), 4);

  const pollThrottlePageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=poll-throttle` });
  await pollThrottlePageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).failures.some((item) => item.httpStatus === 429)"), false);

  const exactBalancePageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=exact-balance` });
  await exactBalancePageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");
  await waitForExpression(client, "document.querySelector('#node-status').dataset.status === 'limited'");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), true);
  assert.match(await client.evaluate("document.querySelector('#status-copy').textContent"), /temporarily exhausted/u);

  const quotaAfterRunPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=quota-after-run` });
  await quotaAfterRunPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");
  await waitForExpression(client, "!document.querySelector('#split-button').disabled");
  await waitForExpression(client, "fetch('/mock/test/state').then((response) => response.json()).then((state) => state.limitChecks['quota-after-run'] >= 3)");
  const preservedEvidence = await client.evaluate("document.querySelector('#raw-certificate').textContent");
  await client.evaluate(`(() => {
    const evidence = JSON.parse(document.querySelector('#raw-certificate').textContent);
    delete evidence.rawMeasurements;
    const bytes = new TextEncoder().encode(JSON.stringify(evidence));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
    history.replaceState(null, '', '#result=' + encoded);
  })()`);
  const preservedHash = await client.evaluate('location.hash');
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "fetch('/mock/test/state').then((response) => response.json()).then((state) => state.limitChecks['quota-after-run'] >= 4)");
  await waitForExpression(client, "document.querySelector('#node-status').dataset.status === 'limited'");
  assert.equal(await client.evaluate("document.querySelector('#raw-certificate').textContent"), preservedEvidence);
  assert.equal(await client.evaluate('location.hash'), preservedHash);
  assert.equal(await client.evaluate("document.querySelector('#result-panel').hidden"), false);
  await client.evaluate("location.hash = 'how-it-works'");
  await waitForExpression(client, "location.hash === '#how-it-works'");
  await waitForExpression(client, "document.querySelector('#node-status').dataset.capacityCheck === 'blocked-after-error'");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), true);
  assert.match(await client.evaluate("document.querySelector('#status-copy').textContent"), /temporarily exhausted/u);

  const slowPreflightPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=slow-preflight` });
  await slowPreflightPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click(); location.hash = 'how-it-works'");
  await waitForExpression(client, `fetch('/mock/test/state').then((response) => response.json()).then((state) => state.limitChecks['slow-preflight'] >= 2)`);
  await client.evaluate("fetch('/mock/test/release-slow-preflight', { method: 'POST' })");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'measuring'");
  assert.equal(await client.evaluate('location.hash'), '#how-it-works');
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");

  const shortQuotaPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=short-quota${preservedHash}` });
  await shortQuotaPageLoaded;
  await waitForExpression(client, "JSON.parse(document.querySelector('#raw-certificate').textContent).verification.status === 'mock-revalidated'");
  await waitForExpression(client, "document.querySelector('#node-status').dataset.status === 'limited'");
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(await client.evaluate("document.querySelector('#experiment-shell').dataset.state"), 'success');
  await client.evaluate("window.__clockBase = Date.now(); Date.now = () => window.__clockBase + 121_000");
  await waitForExpression(client, "!document.querySelector('#split-button').disabled");
  assert.equal(await client.evaluate("document.querySelector('#experiment-shell').dataset.state"), 'success');
  assert.equal(await client.evaluate("document.querySelector('#split-button-label').textContent"), 'Split spacetime again');
  assert.doesNotMatch(await client.evaluate("document.querySelector('#status-copy').textContent"), /Quota resets/u);

  const replayGetsBeforeSlowStartup = await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.measurementGetCount)");
  const slowStartupPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=slow-startup${preservedHash}` });
  await slowStartupPageLoaded;
  await waitForExpression(client, `fetch('/mock/test/state').then((response) => response.json()).then((state) => state.measurementGetCount >= ${replayGetsBeforeSlowStartup + 8})`);
  await client.evaluate("fetch('/mock/test/release-slow-startup', { method: 'POST' })");
  await waitForExpression(client, "document.querySelector('#node-status').dataset.capacityCheck === 'ready'");
  await waitForExpression(client, "JSON.parse(document.querySelector('#raw-certificate').textContent).verification.status === 'mock-revalidated'");
  assert.equal(await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.measurementGetCount)"), replayGetsBeforeSlowStartup + 8);

  const staleLimitsPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=stale-limits` });
  await staleLimitsPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");
  await waitForExpression(client, "!document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click(); location.hash = 'result=invalid'");
  await waitForExpression(client, `fetch('/mock/test/state').then((response) => response.json()).then((state) => state.limitChecks['stale-limits'] >= 5)`);
  await waitForExpression(client, "document.querySelector('#node-status').dataset.capacityCheck === 'ready'");
  const createCountBeforeRelease = await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createRequestCount)");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), true);
  await client.evaluate("fetch('/mock/test/release-stale-limit', { method: 'POST' })");
  await waitForExpression(client, "!document.querySelector('#split-button').disabled");
  assert.equal(await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createRequestCount)"), createCountBeforeRelease);
  assert.equal(await client.evaluate('location.hash'), '#result=invalid');

  const createThrottleBaseline = await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createThrottleCount)");
  const earlyCreateThrottlePageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=early-create-throttle` });
  await earlyCreateThrottlePageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, `fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createThrottleCount > ${createThrottleBaseline})`);
  await waitForExpression(client, "fetch('/mock/test/state').then((response) => response.json()).then((state) => state.earlyBodyHeld)");
  await waitForExpression(client, "document.querySelector('#node-status').dataset.createCooldown === 'recorded'");
  await waitForExpression(client, "fetch('/mock/test/state').then((response) => response.json()).then((state) => state.earlyPollHeld)");
  const createCountBeforeSupersedingRound = await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createRequestCount)");
  await client.evaluate(`location.hash = ${JSON.stringify(preservedHash.slice(1))}`);
  await waitForExpression(client, "document.querySelector('#node-status').dataset.capacityCheck === 'create-cooldown'");
  await client.evaluate("fetch('/mock/test/release-early-body', { method: 'POST' })");
  await client.evaluate("fetch('/mock/test/release-early-poll', { method: 'POST' })");
  await waitForExpression(client, "fetch('/mock/test/state').then((response) => response.json()).then((state) => state.finishedCounts['early-create-throttle'] >= 3)");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.runActive === 'false'");
  await waitForExpression(client, "JSON.parse(document.querySelector('#raw-certificate').textContent).verification.status === 'mock-revalidated'");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), true);
  assert.equal(await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createRequestCount)"), createCountBeforeSupersedingRound);
  assert.equal(await client.evaluate('location.hash'), preservedHash);

  const emptyCreatePageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=empty-create-throttle` });
  await emptyCreatePageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'rate-limited'");
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).failures.filter((item) => item.httpStatus === 429 && item.operation === 'create').length"), 1);
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).failures.filter((item) => item.localReason === 'create-cooldown' && item.httpStatus === null).length"), 4);
  assert.equal(await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createCounts['empty-create-throttle:oci-ap-sydney-1'])"), 4);
  assert.equal(await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createCounts['empty-create-throttle:oci-us-ashburn-1'] ?? 0)"), 0);
  assert.equal(await client.evaluate("document.querySelector('#node-status').dataset.status"), 'limited');
  const createCountDuringCooldown = await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createRequestCount)");
  await client.evaluate("location.hash = 'result=invalid'");
  await waitForExpression(client, "document.querySelector('#node-status').dataset.capacityCheck === 'create-cooldown'");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), true);
  assert.equal(await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createRequestCount)"), createCountDuringCooldown);

  const resetHeaderPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=reset-header-throttle` });
  await resetHeaderPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("window.__fixedNow = Date.now(); Date.now = () => window.__fixedNow");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'rate-limited'");
  assert.match(await client.evaluate("document.querySelector('#status-copy').textContent"), /30:00/u);
  const createCountBeforeCooldownReload = await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createRequestCount)");
  await reloadAndWait(client, () => client.send('Page.reload', { ignoreCache: true }));
  await waitForExpression(client, "document.querySelector('#node-status').dataset.status === 'limited'");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), true);
  assert.equal(await client.evaluate("fetch('/mock/test/state').then((response) => response.json()).then((state) => state.createRequestCount)"), createCountBeforeCooldownReload);

  const zeroResetPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=zero-reset-throttle` });
  await zeroResetPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("window.__fixedNow = Date.now(); Date.now = () => window.__fixedNow");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'rate-limited'");
  assert.match(await client.evaluate("document.querySelector('#status-copy').textContent"), /0:01/u);

  const emptyPollPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=empty-poll-throttle` });
  await emptyPollPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");

  const longPollPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=long-poll-throttle` });
  await longPollPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'inconclusive'");
  assert.equal(await client.evaluate("JSON.parse(document.querySelector('#raw-certificate').textContent).failures.every((item) => item.httpStatus === 429 && item.operation === 'poll')"), true);

  const wrongRoundPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=wrong-round-replay` });
  await wrongRoundPageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  await client.evaluate("document.querySelector('#split-button').click()");
  await waitForExpression(client, "document.querySelector('#experiment-shell').dataset.state === 'success'");
  await reloadAndWait(client, () => client.evaluate(`(() => {
    const evidence = JSON.parse(document.querySelector('#raw-certificate').textContent);
    delete evidence.rawMeasurements;
    const bytes = new TextEncoder().encode(JSON.stringify(evidence));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const encoded = btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
    location.hash = 'result=' + encoded;
    setTimeout(() => location.reload(), 0);
  })()`));
  await waitForExpression(client, "document.querySelector('#result-eyebrow').textContent === 'Unverified shared snapshot'");

  const limitedPageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/?scenario=rate-limited` });
  await limitedPageLoaded;
  await waitForExpression(client, "document.querySelector('#node-status').dataset.status === 'limited'");
  assert.equal(await client.evaluate("document.querySelector('#split-button').disabled"), true);
  assert.match(await client.evaluate("document.querySelector('#status-copy').textContent"), /temporarily exhausted/u);

  const mobilePageLoaded = client.waitForEvent('Page.loadEventFired');
  await client.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/` });
  await mobilePageLoaded;
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");

  await client.send('Emulation.setDeviceMetricsOverride', {
    deviceScaleFactor: 1,
    height: 844,
    mobile: true,
    width: 390
  });
  await reloadAndWait(client, () => client.send('Page.reload', { ignoreCache: true }));
  await waitForExpression(client, "document.readyState === 'complete' && !document.querySelector('#split-button').disabled");
  assert.equal(await client.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1'), true);
  assert.equal(await client.evaluate(`(() => {
    const rect = document.querySelector('#split-button').getBoundingClientRect();
    return rect.left >= 0 && rect.right <= window.innerWidth;
  })()`), true);

  process.stdout.write('Browser flow and mobile layout passed.\n');
} catch (error) {
  throw error;
} finally {
  client?.close();
  if (chrome) {
    await stopProcess(chrome);
  }
  if (server) {
    await stopProcess(server);
  }
  await rm(userDataDirectory, { force: true, maxRetries: 10, recursive: true, retryDelay: 100 });
}
