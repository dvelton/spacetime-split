import { config } from './config.js';
import {
  analyzeEventPair,
  base64UrlToBytes,
  bytesToBase64Url,
  EvidenceBindingError,
  parseGlobalpingEvent,
  transformedTimeDifferenceSeconds
} from './protocol.js';

const elements = {
  countdown: document.querySelector('#countdown'),
  countdownNumber: document.querySelector('#countdown-number'),
  countdownNote: document.querySelector('#countdown-note'),
  distanceValue: document.querySelector('#distance-value'),
  downloadButton: document.querySelector('#download-button'),
  experimentShell: document.querySelector('#experiment-shell'),
  experimentState: document.querySelector('#experiment-state'),
  marginValue: document.querySelector('#margin-value'),
  nodeALabel: document.querySelector('#node-a-label'),
  nodeARegion: document.querySelector('#node-a-region'),
  nodeBLabel: document.querySelector('#node-b-label'),
  nodeBRegion: document.querySelector('#node-b-region'),
  nodeStatus: document.querySelector('#node-status'),
  observerGap: document.querySelector('#observer-gap'),
  observerOrder: document.querySelector('#observer-order'),
  rawCertificate: document.querySelector('#raw-certificate'),
  resultEyebrow: document.querySelector('#result-eyebrow'),
  resultPanel: document.querySelector('#result-panel'),
  resultSummary: document.querySelector('#result-summary'),
  resultTitle: document.querySelector('#result-title'),
  shareButton: document.querySelector('#share-button'),
  signatureValue: document.querySelector('#signature-value'),
  splitButton: document.querySelector('#split-button'),
  splitButtonLabel: document.querySelector('#split-button-label'),
  statusCopy: document.querySelector('#status-copy'),
  tieFrameButton: document.querySelector('#tie-frame-button'),
  timeGapValue: document.querySelector('#time-gap-value'),
  velocityOutput: document.querySelector('#velocity-output'),
  velocitySlider: document.querySelector('#velocity-slider')
};

let currentEvidence = null;
let renderGeneration = 0;
let quotaBlocked = false;
let quotaTimer = null;
let quotaResetAtMs = 0;
const createCooldownStorageKey = `spacetime-split:create-cooldown:${config.testScenario ?? 'live'}`;
let createCooldownUntilMs = readStoredCreateCooldown();
let capacityGeneration = 0;
let activeRun = false;
let activeReplayGeneration = null;

class RequestError extends Error {
  constructor(message, { operation, retryAfter, status }) {
    super(message);
    this.name = 'RequestError';
    this.operation = operation;
    this.retryAfter = retryAfter;
    this.status = status;
  }
}

class LocalCooldownError extends Error {
  constructor(retryAfter) {
    super('Globalping is still cooling down new measurements.');
    this.name = 'LocalCooldownError';
    this.localReason = 'create-cooldown';
    this.operation = 'create';
    this.retryAfter = retryAfter;
  }
}

function readStoredCreateCooldown() {
  try {
    const stored = Number(sessionStorage.getItem(createCooldownStorageKey));
    if (Number.isFinite(stored) && stored > Date.now()) {
      return stored;
    }
    sessionStorage.removeItem(createCooldownStorageKey);
    return 0;
  } catch {
    return 0;
  }
}

function persistCreateCooldown() {
  try {
    if (createCooldownUntilMs > Date.now()) {
      sessionStorage.setItem(createCooldownStorageKey, String(createCooldownUntilMs));
    } else {
      sessionStorage.removeItem(createCooldownStorageKey);
    }
  } catch {
    // The in-memory deadline still protects this page when storage is unavailable.
  }
}

function formatNumber(value, maximumFractionDigits = 2) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits }).format(value);
}

function formatMilliseconds(value) {
  return `${formatNumber(Math.abs(value), 3)} ms`;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function formatCountdown(totalSeconds) {
  const seconds = Math.max(0, Math.ceil(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function setExperimentState(state, label) {
  elements.experimentShell.dataset.state = state;
  elements.experimentState.textContent = label;
}

function createRoundId() {
  return crypto.randomUUID();
}

async function fetchJson(url, options = {}, timeoutMs = config.measurementTimeoutMs, operation = 'request') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, cache: 'no-store', signal: controller.signal });
    const retryAfterHeader = response.headers.get('retry-after');
    const retryAfter = retryAfterHeader === null ? null : Number(retryAfterHeader);
    const normalizedRetryAfter = Number.isFinite(retryAfter) ? retryAfter : null;
    const rateLimitResetHeader = response.headers.get('x-ratelimit-reset');
    const rateLimitReset = rateLimitResetHeader === null ? null : Number(rateLimitResetHeader);
    const normalizedRateLimitReset = Number.isFinite(rateLimitReset) ? rateLimitReset : null;
    const hasCreateReset = normalizedRetryAfter !== null || normalizedRateLimitReset !== null;
    const createCooldownSeconds = hasCreateReset
      ? Math.max(normalizedRetryAfter ?? 0, normalizedRateLimitReset ?? 0)
      : 60;
    if (response.status === 429 && operation === 'create') {
      recordCreateCooldown(createCooldownSeconds);
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      if (!response.ok) {
        body = null;
      } else {
        throw new Error(`The public measurement service returned unreadable data (${response.status}).`);
      }
    }
    if (response.ok && body === null) {
      throw new Error(`The public measurement service returned unreadable data (${response.status}).`);
    }
    if (!response.ok) {
      const message = body?.error?.message ?? body?.error ?? `Request failed with status ${response.status}.`;
      if (response.status === 429) {
        const effectiveRetryAfter = operation === 'create' ? createCooldownSeconds : normalizedRetryAfter;
        throw new RequestError(
          `${message}${effectiveRetryAfter !== null ? ` Retry in ${effectiveRetryAfter} seconds.` : ''}`,
          { operation, retryAfter: effectiveRetryAfter, status: response.status }
        );
      }
      throw new RequestError(message, { operation, retryAfter: null, status: response.status });
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function clearQuotaTimer() {
  if (quotaTimer !== null) {
    clearInterval(quotaTimer);
    quotaTimer = null;
  }
}

function activeCooldownUntilMs() {
  return Math.max(quotaResetAtMs, createCooldownUntilMs);
}

function activeReplayOwnsUi() {
  return activeReplayGeneration !== null && activeReplayGeneration === renderGeneration;
}

function clearExpiredCooldowns() {
  const now = Date.now();
  if (quotaResetAtMs <= now) {
    quotaResetAtMs = 0;
  }
  if (createCooldownUntilMs <= now) {
    createCooldownUntilMs = 0;
    persistCreateCooldown();
  }
}

function recordCreateCooldown(resetSeconds) {
  createCooldownUntilMs = Math.max(
    createCooldownUntilMs,
    Date.now() + Math.max(1, resetSeconds) * 1_000
  );
  persistCreateCooldown();
  elements.nodeStatus.dataset.createCooldown = 'recorded';
}

function showQuotaCountdown(preserveExperimentState = false) {
  clearQuotaTimer();
  clearExpiredCooldowns();
  const resetAtMs = activeCooldownUntilMs();
  const initialRemaining = Math.max(0, (resetAtMs - Date.now()) / 1_000);
  if (initialRemaining <= 0) {
    return false;
  }
  quotaBlocked = true;
  elements.splitButton.disabled = true;
  elements.splitButtonLabel.textContent = currentEvidence ? 'Split spacetime again' : 'Split spacetime';
  elements.nodeStatus.dataset.status = 'limited';
  elements.nodeStatus.dataset.capacityCheck = 'blocked';
  const render = (remaining) => {
    const countdown = formatCountdown(remaining);
    elements.statusCopy.textContent = `Globalping's anonymous allowance is temporarily exhausted. Try again in ${countdown}.`;
    const hasVerifiedVerdict = Boolean(currentEvidence?.analysis && verificationIsTrusted(currentEvidence));
    if (!preserveExperimentState && !hasVerifiedVerdict) {
      setExperimentState('rate-limited', `Quota resets in ${countdown}`);
    }
  };
  const update = () => {
    const remaining = Math.max(0, (activeCooldownUntilMs() - Date.now()) / 1_000);
    if (remaining <= 0) {
      clearQuotaTimer();
      clearExpiredCooldowns();
      refreshCapacity({ preserveExperimentState }).catch(() => {});
      return;
    }
    render(remaining);
  };
  render(initialRemaining);
  quotaTimer = setInterval(update, 1_000);
  return true;
}

function showQuotaLimit(resetSeconds, preserveExperimentState = false) {
  const resetAtMs = Date.now() + Math.max(1, resetSeconds) * 1_000;
  quotaResetAtMs = resetAtMs;
  return showQuotaCountdown(preserveExperimentState);
}

async function refreshCapacity({ enableButton = true, preserveExperimentState = false } = {}) {
  const capacityRequest = ++capacityGeneration;
  elements.nodeStatus.dataset.capacityCheck = 'checking';
  const limitsUrl = new URL(`${config.apiBaseUrl}/limits`);
  if (config.testScenario) {
    limitsUrl.searchParams.set('scenario', config.testScenario);
  }
  try {
    const limits = await fetchJson(limitsUrl, {}, 5_000, 'limits');
    if (capacityRequest !== capacityGeneration) {
      return null;
    }
    const capacity = limits.rateLimit?.measurements?.create;
    if (!capacity || !Number.isFinite(capacity.remaining) || !Number.isFinite(capacity.reset)) {
      throw new Error('Globalping did not return its anonymous capacity.');
    }
    if (capacity.remaining < config.requiredTestsPerRun) {
      if (!showQuotaLimit(capacity.reset, preserveExperimentState)) {
        queueMicrotask(() => refreshCapacity({ preserveExperimentState }).catch(() => {}));
      }
      return false;
    }
    const wasQuotaBlocked = quotaBlocked;
    quotaResetAtMs = 0;
    if (createCooldownUntilMs > Date.now() && showQuotaCountdown(preserveExperimentState)) {
      elements.nodeStatus.dataset.capacityCheck = 'create-cooldown';
      return false;
    }
    clearQuotaTimer();
    quotaBlocked = false;
    elements.nodeStatus.dataset.status = 'ready';
    elements.nodeStatus.dataset.capacityCheck = 'ready';
    elements.statusCopy.textContent = `Anonymous Globalping probes are ready · ${capacity.remaining} tests remain this hour`;
    if (enableButton && !activeRun) {
      elements.splitButton.disabled = false;
      elements.splitButtonLabel.textContent = currentEvidence ? 'Split spacetime again' : 'Split spacetime';
      if (!activeReplayOwnsUi() && currentEvidence === null) {
        setExperimentState('idle', 'Standing by');
      } else if (wasQuotaBlocked && !activeReplayOwnsUi() && elements.experimentShell.dataset.state === 'rate-limited') {
        setExperimentState(currentEvidence ? 'inconclusive' : 'idle', currentEvidence ? 'Previous window incomplete' : 'Standing by');
      }
    }
    return true;
  } catch (error) {
    if (capacityRequest !== capacityGeneration) {
      return null;
    }
    if (activeCooldownUntilMs() > Date.now() && showQuotaCountdown(preserveExperimentState)) {
      elements.nodeStatus.dataset.capacityCheck = 'blocked-after-error';
      return false;
    }
    quotaBlocked = false;
    elements.nodeStatus.dataset.status = 'error';
    elements.nodeStatus.dataset.capacityCheck = 'error';
    elements.statusCopy.textContent = `Could not check Globalping capacity: ${error.message}`;
    if (enableButton && !activeRun) {
      elements.splitButton.disabled = false;
      elements.splitButtonLabel.textContent = currentEvidence ? 'Split spacetime again' : 'Split spacetime';
      if (!activeReplayOwnsUi() && currentEvidence === null) {
        setExperimentState('idle', 'Capacity unknown');
      } else if (!activeReplayOwnsUi() && elements.experimentShell.dataset.state === 'rate-limited') {
        setExperimentState('inconclusive', 'Previous window incomplete');
      }
    }
    return true;
  }
}

function measurementRequest(node, query) {
  return {
    inProgressUpdates: true,
    limit: 1,
    locations: [{ tags: [node.probeTag] }],
    measurementOptions: {
      protocol: 'HTTPS',
      request: {
        method: 'GET',
        path: config.requestPath,
        query
      }
    },
    target: config.target,
    type: 'http'
  };
}

async function createMeasurement(node, query) {
  if (createCooldownUntilMs > Date.now()) {
    const retryAfter = Math.ceil((createCooldownUntilMs - Date.now()) / 1_000);
    throw new LocalCooldownError(retryAfter);
  }
  const response = await fetchJson(`${config.apiBaseUrl}/measurements`, {
    body: JSON.stringify(measurementRequest(node, query)),
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  }, config.measurementTimeoutMs, 'create');
  if (!response.id || response.probesCount !== 1) {
    throw new Error(`Globalping could not allocate the ${node.label} probe.`);
  }
  return response.id;
}

async function waitForMeasurement(measurementId) {
  const deadline = performance.now() + config.measurementTimeoutMs;
  while (performance.now() < deadline) {
    const remainingMs = deadline - performance.now();
    let measurement;
    try {
      measurement = await fetchJson(
        `${config.apiBaseUrl}/measurements/${measurementId}`,
        {},
        Math.max(1, Math.min(config.measurementTimeoutMs, remainingMs)),
        'poll'
      );
    } catch (error) {
      if (error instanceof RequestError && error.status === 429) {
        const retryMs = Math.max(config.pollIntervalMs, (error.retryAfter ?? 1) * 1_000);
        if (retryMs >= deadline - performance.now()) {
          throw error;
        }
        await sleep(retryMs);
        continue;
      }
      throw error;
    }
    if (measurement.status !== 'in-progress') {
      return measurement;
    }
    await sleep(config.pollIntervalMs);
  }
  throw new Error('Globalping did not finish the measurement in time.');
}

function showMeasurementWindow() {
  elements.countdown.hidden = false;
  elements.countdownNumber.textContent = String(config.samplesPerEdge * 2);
  elements.countdownNote.textContent = 'public edge requests';
}

function hideAttempt() {
  elements.countdown.hidden = true;
}

async function runMeasurement(node, roundId, sample) {
  const queryParameters = new URLSearchParams({ edge: node.popCodes[0], round: roundId, sample: String(sample) });
  if (config.testScenario) {
    queryParameters.set('scenario', config.testScenario);
  }
  const query = queryParameters.toString();
  let measurementId = null;
  let measurement = null;
  try {
    measurementId = await createMeasurement(node, query);
    measurement = await waitForMeasurement(measurementId);
    const event = parseGlobalpingEvent(measurement, {
      ...node,
      measurementId,
      path: config.requestPath,
      pulseMarker: config.pulseMarker,
      query,
      roundId,
      target: config.target,
      timerBoundaryGuardMs: config.timerBoundaryGuardMs
    });
    return { event, measurement, measurementId, node, query, sample, status: 'accepted' };
  } catch (error) {
    return {
      httpStatus: error.status ?? null,
      localReason: error.localReason ?? null,
      measurement,
      measurementId,
      node,
      operation: error.operation ?? null,
      query,
      rejectionReason: error.message,
      retryAfter: error.retryAfter ?? null,
      sample,
      status: 'rejected'
    };
  }
}

function startMeasurements(node, roundId) {
  return Array.from(
    { length: config.samplesPerEdge },
    (_, index) => runMeasurement(node, roundId, index + 1)
  );
}

function findClosestPair(virginiaRecords, sydneyRecords) {
  let best = null;
  for (const virginia of virginiaRecords) {
    for (const sydney of sydneyRecords) {
      const analysis = analyzeEventPair(
        virginia.event,
        sydney.event,
        config.minimumClockSkewToleranceMs
      );
      if (!best || analysis.clockSkewToleranceMs > best.analysis.clockSkewToleranceMs) {
        best = { analysis, records: [virginia, sydney] };
      }
    }
  }
  return best;
}

function orderForDelta(deltaSeconds, events) {
  if (Math.abs(deltaSeconds) < 0.000001) {
    return { gap: 'The transformed time gap is below 1 microsecond.', label: 'The events are simultaneous' };
  }
  const firstIndex = deltaSeconds > 0 ? 0 : 1;
  return {
    gap: `by ${formatMilliseconds(deltaSeconds * 1_000)} using the reported timestamps`,
    label: `${events[firstIndex].label} happened first`
  };
}

function updateObserver() {
  if (!currentEvidence) {
    return;
  }
  const velocity = Number(elements.velocitySlider.value);
  const { analysis, events } = currentEvidence;
  const transformed = transformedTimeDifferenceSeconds(
    analysis.deltaTimeSeconds,
    analysis.spatialDistanceM,
    velocity
  );
  const order = orderForDelta(transformed, events);

  elements.velocityOutput.value = `${velocity >= 0 ? '+' : ''}${velocity.toFixed(3)}c`;
  elements.velocityOutput.textContent = elements.velocityOutput.value;
  elements.observerOrder.textContent = order.label;
  elements.observerGap.textContent = order.gap;
}

function compactEvidence(evidence) {
  const { rawMeasurements, ...compact } = evidence;
  return compact;
}

function verificationIsTrusted(evidence) {
  return ['live-validated', 'live-revalidated', 'mock-validated', 'mock-revalidated']
    .includes(evidence.verification?.status);
}

function displayEvidence(evidence) {
  currentEvidence = evidence;
  if (!activeRun) {
    elements.splitButtonLabel.textContent = 'Split spacetime again';
  }
  const { analysis, events } = evidence;
  const earthOrder = orderForDelta(analysis.deltaTimeSeconds, events);

  elements.resultPanel.hidden = false;
  elements.velocitySlider.value = '0';
  elements.velocitySlider.disabled = false;
  const completeManifest = evidence.measurements?.length === config.samplesPerEdge * config.nodes.length
    && evidence.measurements.every((measurement) => Boolean(measurement.measurementId));
  elements.shareButton.disabled = !completeManifest;
  elements.distanceValue.textContent = `${formatNumber(analysis.spatialDistanceM / 1_000, 0)} km`;
  elements.timeGapValue.textContent = formatMilliseconds(analysis.reportedGapMs);
  elements.marginValue.textContent = analysis.clockSkewToleranceMs >= 0
    ? formatMilliseconds(analysis.clockSkewToleranceMs)
    : `${formatMilliseconds(-analysis.clockSkewToleranceMs)} deficit`;
  const acceptedCount = evidence.measurements?.filter((measurement) => measurement.accepted !== false).length ?? events.length;
  const totalCount = evidence.measurements?.length ?? events.length;
  elements.signatureValue.textContent = `${acceptedCount} of ${totalCount} records accepted; closest 2 shown`;
  elements.rawCertificate.textContent = JSON.stringify(evidence, null, 2);

  const maximumSliderVelocity = Number(elements.velocitySlider.max);
  const tieVelocity = Math.abs(analysis.simultaneousFrameVelocityFractionC);
  const tieAvailable = analysis.nominallySpacelike && tieVelocity <= maximumSliderVelocity;
  elements.tieFrameButton.disabled = !tieAvailable;
  elements.tieFrameButton.textContent = tieAvailable
    ? 'Find the frame where they tie'
    : analysis.nominallySpacelike ? 'Tie frame is too close to light speed' : 'No physical tie frame';

  if (analysis.strongResult) {
    elements.resultEyebrow.textContent = 'Clock-tolerance test passed';
    elements.resultTitle.textContent = 'There is no universal first.';
    elements.resultSummary.textContent = `${earthOrder.label} by the reported clocks. The events remain spacelike unless the two Fastly clocks disagree by more than ${formatMilliseconds(analysis.clockSkewToleranceMs)}.`;
    setExperimentState('success', 'Split found');
  } else {
    elements.resultEyebrow.textContent = 'Round inconclusive';
    elements.resultTitle.textContent = 'The edge events were too far apart in time.';
    elements.resultSummary.textContent = analysis.clockSkewToleranceMs >= 0
      ? `The closest pair left only ${formatMilliseconds(analysis.clockSkewToleranceMs)} of clock-error headroom. The site requires ${formatMilliseconds(config.minimumClockSkewToleranceMs)} before calling the result strong.`
      : `The reported time gap exceeded the conservative light-travel time by ${formatMilliseconds(-analysis.clockSkewToleranceMs)}.`;
    setExperimentState('inconclusive', 'No strong split');
  }

  updateObserver();
  elements.resultPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function displayUnverifiedSnapshot(snapshot, reason) {
  currentEvidence = {
    ...snapshot,
    verification: { reason, status: 'unverified-snapshot' }
  };
  if (!activeRun) {
    elements.splitButtonLabel.textContent = 'Split spacetime again';
  }
  elements.resultPanel.hidden = false;
  elements.resultEyebrow.textContent = 'Unverified shared snapshot';
  elements.resultTitle.textContent = 'The public records could not be rechecked.';
  elements.resultSummary.textContent = `${reason} The URL fragment is editable, so this snapshot is not presented as a measured result.`;
  elements.distanceValue.textContent = 'Unverified';
  elements.timeGapValue.textContent = 'Unverified';
  elements.marginValue.textContent = 'Unverified';
  elements.signatureValue.textContent = 'Snapshot only';
  elements.observerOrder.textContent = 'No verified ordering';
  elements.observerGap.textContent = 'Observer controls require validated public records.';
  elements.velocitySlider.disabled = true;
  elements.tieFrameButton.disabled = true;
  elements.tieFrameButton.textContent = 'Verification required';
  elements.shareButton.disabled = true;
  elements.rawCertificate.textContent = JSON.stringify(currentEvidence, null, 2);
  setExperimentState('inconclusive', 'Unverified replay');
  elements.resultPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function displayFailedRound(evidence, reason) {
  currentEvidence = evidence;
  if (!activeRun) {
    elements.splitButtonLabel.textContent = 'Split spacetime again';
  }
  elements.resultPanel.hidden = false;
  elements.resultEyebrow.textContent = 'Measurement window failed validation';
  elements.resultTitle.textContent = 'No usable cross-edge pair was returned.';
  elements.resultSummary.textContent = `${reason} The complete measurement ledger is available below.`;
  elements.distanceValue.textContent = 'No verdict';
  elements.timeGapValue.textContent = 'No verdict';
  elements.marginValue.textContent = 'No verdict';
  const acceptedCount = evidence.measurements.filter((measurement) => measurement.accepted).length;
  elements.signatureValue.textContent = `${acceptedCount} of ${evidence.measurements.length} records accepted`;
  elements.observerOrder.textContent = 'No validated event pair';
  elements.observerGap.textContent = 'Observer controls require one accepted event from each edge.';
  elements.velocitySlider.disabled = true;
  elements.tieFrameButton.disabled = true;
  elements.tieFrameButton.textContent = 'No event pair';
  elements.shareButton.disabled = true;
  elements.rawCertificate.textContent = JSON.stringify(evidence, null, 2);
  const createLimitFailures = evidence.failures.filter((failure) => (
    failure.httpStatus === 429 && failure.operation === 'create'
  ));
  const createCooldownActive = createLimitFailures.length > 0
    && createCooldownUntilMs > Date.now()
    && showQuotaCountdown(false);
  if (createCooldownActive) {
    elements.resultEyebrow.textContent = 'Anonymous quota reached';
    elements.resultTitle.textContent = 'Globalping needs a short reset.';
    elements.resultSummary.textContent = 'Globalping refused one or more new measurements. The complete attempt ledger is available below.';
  } else {
    setExperimentState('inconclusive', 'Validation failed');
  }
  elements.resultPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runExperiment() {
  if (activeRun) {
    return;
  }
  activeRun = true;
  elements.experimentShell.dataset.runActive = 'true';
  let generation = null;
  const resultHashAtClick = location.hash.startsWith('#result=') ? location.hash : null;
  elements.splitButton.disabled = true;
  elements.splitButtonLabel.textContent = 'Checking public capacity...';
  elements.nodeStatus.dataset.status = 'ready';

  try {
    const hasCapacity = await refreshCapacity({
      enableButton: false,
      preserveExperimentState: currentEvidence !== null
    });
    if (hasCapacity !== true) {
      elements.splitButtonLabel.textContent = currentEvidence ? 'Split spacetime again' : 'Split spacetime';
      return;
    }

    generation = ++renderGeneration;
    if (resultHashAtClick && location.hash === resultHashAtClick) {
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    }
    currentEvidence = null;
    elements.resultPanel.hidden = true;
    setExperimentState('measuring', 'Dispatching public probes');

    const roundId = createRoundId();
    showMeasurementWindow();
    elements.splitButtonLabel.textContent = 'Opening the edge-event window...';
    const sydneyRuns = startMeasurements(config.nodes[1], roundId);
    await sleep(config.dispatchDelayMs);
    if (config.waitForCreateCooldownBeforeSecondEdge) {
      while (createCooldownUntilMs <= Date.now()) {
        await sleep(10);
      }
    }
    const virginiaRuns = startMeasurements(config.nodes[0], roundId);
    const outcomes = await Promise.all([...virginiaRuns, ...sydneyRuns]);
    if (generation !== renderGeneration) {
      return;
    }
    const records = outcomes.filter((outcome) => outcome.status === 'accepted');
    const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
    const virginiaRecords = records.filter((record) => record.event.label === config.nodes[0].label);
    const sydneyRecords = records.filter((record) => record.event.label === config.nodes[1].label);
    const measurementLedger = outcomes.map((outcome) => ({
      accepted: outcome.status === 'accepted',
      edge: outcome.node.label,
      measurementId: outcome.measurementId,
      observedAtMs: outcome.event?.observedAtMs ?? null,
      popCode: outcome.event?.node.popCode ?? null,
      query: outcome.query,
      rejectionReason: outcome.rejectionReason ?? null,
      httpStatus: outcome.httpStatus ?? null,
      localReason: outcome.localReason ?? null,
      operation: outcome.operation ?? null,
      retryAfter: outcome.retryAfter ?? null,
      sample: outcome.sample,
      selected: false
    }));
    const baseEvidence = {
      assumptions: {
        claim: 'The pair is spacelike if the relative Fastly POP clock error is smaller than clockSkewToleranceMs.',
        fastlyAccuracyBoundPublished: false,
        timestampPrecision: 'microseconds'
      },
      createdAt: new Date().toISOString(),
      failures: failures.map((failure) => ({
        edge: failure.node.label,
        measurementId: failure.measurementId,
        httpStatus: failure.httpStatus,
        localReason: failure.localReason,
        operation: failure.operation,
        query: failure.query,
        reason: failure.rejectionReason,
        retryAfter: failure.retryAfter,
        sample: failure.sample
      })),
      measurements: measurementLedger,
      rawMeasurements: outcomes.filter((outcome) => outcome.measurement).map((outcome) => outcome.measurement),
      roundId,
      schema: 'spacetime-split/evidence/v2',
      sources: {
        fastlyTimer: 'https://www.fastly.com/documentation/reference/http/http-headers/X-Timer/',
        globalping: 'https://globalping.io/docs/api.globalping.io'
      },
      verification: { status: `${config.mode}-validated`, validatedAt: new Date().toISOString() }
    };
    if (virginiaRecords.length === 0 || sydneyRecords.length === 0) {
      hideAttempt();
      displayFailedRound({
        ...baseEvidence,
        analysis: null,
        events: [],
        selection: null
      }, `The measurement window did not return usable events from both edges${failures[0] ? `: ${failures[0].rejectionReason}` : '.'}`);
      return;
    }
    const best = findClosestPair(virginiaRecords, sydneyRecords);
    if (!best) {
      throw new Error('No usable event pair was returned.');
    }

    hideAttempt();
    const selectedIds = best.records.map((record) => record.event.measurementId);
    const evidence = {
      ...baseEvidence,
      analysis: best.analysis,
      events: best.records.map((record) => record.event),
      measurements: measurementLedger.map((measurement) => ({
        ...measurement,
        selected: measurement.measurementId !== null && selectedIds.includes(measurement.measurementId)
      })),
      selection: {
        method: 'Closest cross-edge pair from one eight-measurement window',
        measurementIds: selectedIds
      }
    };
    displayEvidence(evidence);
    const createLimitFailures = failures.filter((failure) => (
      failure.httpStatus === 429 && failure.operation === 'create'
    ));
    if (createLimitFailures.length > 0 && createCooldownUntilMs > Date.now()) {
      showQuotaCountdown(true);
    }
  } catch (error) {
    if (generation !== renderGeneration) {
      return;
    }
    hideAttempt();
    setExperimentState('error', 'Experiment failed');
    elements.statusCopy.textContent = error.name === 'AbortError' ? 'The public measurement service timed out.' : error.message;
    elements.nodeStatus.dataset.status = 'error';
  } finally {
    activeRun = false;
    elements.experimentShell.dataset.runActive = 'false';
    if (generation !== null && generation === renderGeneration && !quotaBlocked) {
      elements.splitButtonLabel.textContent = 'Split spacetime again';
      if (currentEvidence) {
        await refreshCapacity({ preserveExperimentState: true });
      } else {
        elements.splitButton.disabled = false;
      }
    } else if (!quotaBlocked) {
      await refreshCapacity();
    }
  }
}

function evidenceToHash(evidence) {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(compactEvidence(evidence))));
}

function evidenceFromHash(hash) {
  const match = hash.match(/^#result=([A-Za-z0-9_-]+)$/u);
  if (!match) {
    return null;
  }
  const evidence = JSON.parse(new TextDecoder().decode(base64UrlToBytes(match[1])));
  if (evidence?.schema !== 'spacetime-split/evidence/v2' || evidence.events?.length !== 2) {
    throw new Error('The shared result is not a valid Spacetime Split snapshot.');
  }
  return evidence;
}

async function revalidateSharedEvidence(snapshot) {
  if (!snapshot.roundId
      || snapshot.measurements?.length !== config.samplesPerEdge * config.nodes.length) {
    throw new Error('The shared snapshot is missing its complete measurement manifest.');
  }

  const manifest = [];
  const measurementIds = new Set();
  for (const node of config.nodes) {
    for (let sample = 1; sample <= config.samplesPerEdge; sample += 1) {
      const matches = snapshot.measurements.filter((entry) => entry.edge === node.label && entry.sample === sample);
      if (matches.length !== 1 || !matches[0].measurementId || measurementIds.has(matches[0].measurementId)) {
        throw new Error('The shared snapshot has an incomplete or duplicate measurement manifest.');
      }
      const entry = matches[0];
      const queryParameters = new URLSearchParams(entry.query);
      if (queryParameters.get('round') !== snapshot.roundId
          || queryParameters.get('edge') !== node.popCodes[0]
          || Number(queryParameters.get('sample')) !== sample) {
        throw new Error('The shared snapshot does not match its cited measurement round.');
      }
      measurementIds.add(entry.measurementId);
      manifest.push({ ...entry, node, sample });
    }
  }

  const outcomes = await Promise.all(manifest.map(async (entry) => {
    const measurement = await fetchJson(
      `${config.apiBaseUrl}/measurements/${entry.measurementId}`,
      {},
      config.measurementTimeoutMs,
      'replay'
    );
    try {
      const event = parseGlobalpingEvent(measurement, {
        ...entry.node,
        measurementId: entry.measurementId,
        path: config.requestPath,
        pulseMarker: config.pulseMarker,
        query: entry.query,
        roundId: snapshot.roundId,
        target: config.target,
        timerBoundaryGuardMs: config.timerBoundaryGuardMs
      });
      return { ...entry, event, measurement, status: 'accepted' };
    } catch (error) {
      if (error instanceof EvidenceBindingError) {
        throw error;
      }
      return { ...entry, measurement, rejectionReason: error.message, status: 'rejected' };
    }
  }));
  const accepted = outcomes.filter((outcome) => outcome.status === 'accepted');
  const virginiaRecords = accepted.filter((record) => record.event.label === config.nodes[0].label);
  const sydneyRecords = accepted.filter((record) => record.event.label === config.nodes[1].label);
  const best = findClosestPair(virginiaRecords, sydneyRecords);
  const selectedIds = best?.records.map((record) => record.event.measurementId) ?? [];
  const baseEvidence = {
    assumptions: {
      claim: 'The pair is spacelike if the relative Fastly POP clock error is smaller than clockSkewToleranceMs.',
      fastlyAccuracyBoundPublished: false,
      timestampPrecision: 'microseconds'
    },
    createdAt: snapshot.createdAt,
    failures: outcomes.filter((outcome) => outcome.status === 'rejected').map((outcome) => ({
      edge: outcome.node.label,
      measurementId: outcome.measurementId,
      query: outcome.query,
      reason: outcome.rejectionReason,
      sample: outcome.sample
    })),
    measurements: outcomes.map((outcome) => ({
      accepted: outcome.status === 'accepted',
      edge: outcome.node.label,
      measurementId: outcome.measurementId,
      observedAtMs: outcome.event?.observedAtMs ?? null,
      popCode: outcome.event?.node.popCode ?? null,
      query: outcome.query,
      rejectionReason: outcome.rejectionReason ?? null,
      sample: outcome.sample,
      selected: selectedIds.includes(outcome.measurementId)
    })),
    rawMeasurements: outcomes.map((outcome) => outcome.measurement),
    roundId: snapshot.roundId,
    schema: 'spacetime-split/evidence/v2',
    sources: {
      fastlyTimer: 'https://www.fastly.com/documentation/reference/http/http-headers/X-Timer/',
      globalping: 'https://globalping.io/docs/api.globalping.io'
    },
    verification: { status: `${config.mode}-revalidated`, validatedAt: new Date().toISOString() }
  };
  if (!best) {
    return { ...baseEvidence, analysis: null, events: [], selection: null };
  }
  return {
    ...baseEvidence,
    analysis: best.analysis,
    events: best.records.map((record) => record.event),
    selection: {
      method: 'Closest cross-edge pair revalidated from the complete eight-measurement window',
      measurementIds: selectedIds
    }
  };
}

function downloadEvidence() {
  if (!currentEvidence) {
    return;
  }
  const blob = new Blob([`${JSON.stringify(currentEvidence, null, 2)}\n`], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `spacetime-split-${currentEvidence.roundId}.json`;
  link.click();
  URL.revokeObjectURL(link.href);
}

async function copyShareLink() {
  if (!currentEvidence) {
    return;
  }
  const url = new URL(location.href);
  url.hash = `result=${evidenceToHash(currentEvidence)}`;
  await navigator.clipboard.writeText(url.toString());
  const original = elements.shareButton.textContent;
  elements.shareButton.textContent = 'Copied';
  setTimeout(() => {
    elements.shareButton.textContent = original;
  }, 1_500);
}

elements.splitButton.addEventListener('click', runExperiment);
elements.velocitySlider.addEventListener('input', updateObserver);
elements.tieFrameButton.addEventListener('click', () => {
  if (!currentEvidence || elements.tieFrameButton.disabled || !verificationIsTrusted(currentEvidence)) {
    return;
  }
  elements.velocitySlider.value = currentEvidence.analysis.simultaneousFrameVelocityFractionC.toFixed(7);
  updateObserver();
});
elements.downloadButton.addEventListener('click', downloadEvidence);
elements.shareButton.addEventListener('click', () => copyShareLink().catch(() => {
  elements.shareButton.textContent = 'Copy failed';
}));

async function loadSharedResult(generation) {
  activeReplayGeneration = generation;
  try {
    const saved = evidenceFromHash(location.hash);
    if (!saved) {
      return;
    }
    elements.statusCopy.textContent = 'Revalidating all eight public records...';
    const evidence = await revalidateSharedEvidence(saved);
    if (generation !== renderGeneration) {
      return;
    }
    elements.statusCopy.textContent = 'Shared public records revalidated';
    if (evidence.analysis) {
      displayEvidence(evidence);
    } else {
      displayFailedRound(evidence, 'The revalidated window has no accepted event pair.');
    }
  } catch (error) {
    if (generation !== renderGeneration) {
      return;
    }
    let saved = {};
    try {
      saved = evidenceFromHash(location.hash) ?? {};
    } catch {
      // The unverified display below reports the original validation error.
    }
    displayUnverifiedSnapshot(saved, error.message);
  } finally {
    if (activeReplayGeneration === generation) {
      activeReplayGeneration = null;
      if (currentEvidence) {
        elements.splitButtonLabel.textContent = 'Split spacetime again';
      }
    }
  }
}

async function initialize() {
  const [virginia, sydney] = config.nodes;
  elements.nodeALabel.textContent = virginia.label;
  elements.nodeARegion.textContent = virginia.region;
  elements.nodeBLabel.textContent = sydney.label;
  elements.nodeBRegion.textContent = sydney.region;
  elements.statusCopy.textContent = 'Checking anonymous Globalping capacity...';
  elements.nodeStatus.dataset.status = 'ready';
  elements.splitButton.disabled = true;
  setExperimentState('idle', 'Checking capacity');
  const capacityCheck = refreshCapacity();
  if (location.hash.startsWith('#result=')) {
    const generation = ++renderGeneration;
    loadSharedResult(generation);
  }
  await capacityCheck;
}

initialize();

window.addEventListener('hashchange', (event) => {
  const oldHash = new URL(event.oldURL).hash;
  const newHash = new URL(event.newURL).hash;
  const oldIsResult = oldHash.startsWith('#result=');
  const newIsResult = newHash.startsWith('#result=');
  if (!oldIsResult && !newIsResult) {
    return;
  }
  const generation = ++renderGeneration;
  currentEvidence = null;
  hideAttempt();
  elements.splitButton.disabled = true;
  elements.splitButtonLabel.textContent = 'Split spacetime';
  if (newIsResult) {
    elements.resultPanel.hidden = true;
    setExperimentState('verifying', 'Revalidating shared records');
    refreshCapacity().catch(() => {});
    loadSharedResult(generation);
    return;
  }
  elements.resultPanel.hidden = true;
  refreshCapacity().catch(() => {});
  setExperimentState('idle', 'Standing by');
});
