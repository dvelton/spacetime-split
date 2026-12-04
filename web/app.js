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

function formatNumber(value, maximumFractionDigits = 2) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits }).format(value);
}

function formatMilliseconds(value) {
  return `${formatNumber(Math.abs(value), 3)} ms`;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function setExperimentState(state, label) {
  elements.experimentShell.dataset.state = state;
  elements.experimentState.textContent = label;
}

function createRoundId() {
  return crypto.randomUUID();
}

async function fetchJson(url, options = {}, timeoutMs = config.measurementTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, cache: 'no-store', signal: controller.signal });
    let body;
    try {
      body = await response.json();
    } catch {
      throw new Error(`The public measurement service returned unreadable data (${response.status}).`);
    }
    if (!response.ok) {
      if (response.status === 429) {
        const retryAfter = response.headers.get('retry-after');
        throw new Error(`Globalping's anonymous rate limit was reached${retryAfter ? `; retry in ${retryAfter} seconds` : ''}.`);
      }
      throw new Error(body.error?.message ?? body.error ?? `Measurement request failed with status ${response.status}.`);
    }
    return body;
  } finally {
    clearTimeout(timer);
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
  const response = await fetchJson(`${config.apiBaseUrl}/measurements`, {
    body: JSON.stringify(measurementRequest(node, query)),
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  });
  if (!response.id || response.probesCount !== 1) {
    throw new Error(`Globalping could not allocate the ${node.label} probe.`);
  }
  return response.id;
}

async function waitForMeasurement(measurementId) {
  const deadline = performance.now() + config.measurementTimeoutMs;
  while (performance.now() < deadline) {
    const measurement = await fetchJson(`${config.apiBaseUrl}/measurements/${measurementId}`);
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
      measurement,
      measurementId,
      node,
      query,
      rejectionReason: error.message,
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
  setExperimentState('inconclusive', 'Validation failed');
  elements.resultPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runExperiment() {
  const generation = ++renderGeneration;
  if (location.hash) {
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  }
  currentEvidence = null;
  elements.splitButton.disabled = true;
  elements.splitButtonLabel.textContent = 'Opening the timing window...';
  elements.resultPanel.hidden = true;
  elements.nodeStatus.dataset.status = 'ready';
  setExperimentState('measuring', 'Dispatching public probes');

  const roundId = createRoundId();

  try {
    showMeasurementWindow();
    elements.splitButtonLabel.textContent = 'Opening the edge-event window...';
    const sydneyRuns = startMeasurements(config.nodes[1], roundId);
    await sleep(config.dispatchDelayMs);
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
        query: failure.query,
        reason: failure.rejectionReason,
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
  } catch (error) {
    if (generation !== renderGeneration) {
      return;
    }
    hideAttempt();
    setExperimentState('error', 'Experiment failed');
    elements.statusCopy.textContent = error.name === 'AbortError' ? 'The public measurement service timed out.' : error.message;
    elements.nodeStatus.dataset.status = 'error';
  } finally {
    if (generation === renderGeneration) {
      elements.splitButton.disabled = false;
      elements.splitButtonLabel.textContent = 'Split spacetime again';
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
    const measurement = await fetchJson(`${config.apiBaseUrl}/measurements/${entry.measurementId}`);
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
  }
}

function initialize() {
  const [virginia, sydney] = config.nodes;
  elements.nodeALabel.textContent = virginia.label;
  elements.nodeARegion.textContent = virginia.region;
  elements.nodeBLabel.textContent = sydney.label;
  elements.nodeBRegion.textContent = sydney.region;
  elements.statusCopy.textContent = 'Anonymous Globalping probes are ready';
  elements.nodeStatus.dataset.status = 'ready';
  elements.splitButton.disabled = false;
  setExperimentState('idle', 'Standing by');

  if (location.hash.startsWith('#result=')) {
    const generation = ++renderGeneration;
    loadSharedResult(generation);
  }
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
  elements.splitButton.disabled = false;
  elements.splitButtonLabel.textContent = 'Split spacetime';
  if (newIsResult) {
    elements.resultPanel.hidden = true;
    setExperimentState('verifying', 'Revalidating shared records');
    loadSharedResult(generation);
    return;
  }
  elements.resultPanel.hidden = true;
  elements.statusCopy.textContent = 'Anonymous Globalping probes are ready';
  setExperimentState('idle', 'Standing by');
});
