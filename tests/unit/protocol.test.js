import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeEventPair,
  parseFastlyPop,
  parseFastlyTimer,
  parseGlobalpingEvent,
  transformedTimeDifferenceSeconds
} from '../../web/protocol.js';

function measurement(overrides = {}) {
  return {
    id: 'measurement-1',
    measurementOptions: {
      protocol: 'HTTPS',
      request: { method: 'GET', path: '/spacetime-split/pulse.txt', query: 'attempt=1&round=abc' }
    },
    results: [{
      probe: {
        asn: 31898,
        city: 'Ashburn',
        country: 'US',
        latitude: 39.04,
        longitude: -77.49,
        network: 'Oracle',
        tags: ['oci-us-ashburn-1', 'oci']
      },
      result: {
        headers: {
          date: 'Wed, 15 Jan 2027 08:00:00 GMT',
          'x-fastly-request-id': 'request-1',
          'x-served-by': 'cache-iad-test-IAD',
          'x-timer': 'S1800000001.975000,VS0,VE1'
        },
        rawBody: 'Spacetime Split timing target',
        status: 'finished',
        statusCode: 200,
        tls: { authorized: true },
        truncated: false
      }
    }],
    status: 'finished',
    target: 'dvelton.github.io',
    type: 'http',
    ...overrides
  };
}

const expected = {
  label: 'Virginia edge',
  latitude: 39.0438,
  longitude: -77.4874,
  measurementId: 'measurement-1',
  path: '/spacetime-split/pulse.txt',
  popCodes: ['IAD'],
  positionUncertaintyM: 50_000,
  probeTag: 'oci-us-ashburn-1',
  pulseMarker: 'Spacetime Split timing target',
  query: 'attempt=1&round=abc',
  roundId: 'abc',
  target: 'dvelton.github.io',
  timerBoundaryGuardMs: 1
};

test('Fastly timestamps above the half-second boundary are corrected', () => {
  const timer = parseFastlyTimer(
    'S1800000001.975000,VS0,VE1',
    new Date(1_800_000_000_000).toUTCString()
  );
  assert.equal(timer.observedAtMs, 1_800_000_000_975);
  assert.equal(timer.correctionApplied, true);

  const uncorrected = parseFastlyTimer(
    'S1800000000.125000,VS0,VE1',
    new Date(1_800_000_000_000).toUTCString()
  );
  assert.equal(uncorrected.observedAtMs, 1_800_000_000_125);
  assert.equal(uncorrected.correctionApplied, false);

  const literalUpperHalf = parseFastlyTimer(
    'S1800000000.975000,VS0,VE1',
    new Date(1_800_000_000_000).toUTCString()
  );
  assert.equal(literalUpperHalf.observedAtMs, 1_800_000_000_975);
  assert.equal(literalUpperHalf.correctionApplied, false);
});

test('Fastly timestamps near the rounding boundary are rejected', () => {
  assert.throws(
    () => parseFastlyTimer(
      'S1800000000.500500,VS0,VE1',
      new Date(1_800_000_000_000).toUTCString(),
      1
    ),
    /rounding boundary/u
  );
});

test('Fastly timestamps without matching HTTP timing evidence are rejected', () => {
  assert.throws(
    () => parseFastlyTimer(
      'S1800000001.995000,VS0,VE13',
      new Date(1_800_000_001_000).toUTCString()
    ),
    /corroborated/u
  );
  assert.throws(
    () => parseFastlyTimer(
      'S1800000001.125000,VS0,VE1',
      new Date(1_800_000_003_000).toUTCString()
    ),
    /corroborated/u
  );
});

test('Fastly POP parsing rejects ambiguous multi-cache responses', () => {
  assert.deepEqual(parseFastlyPop('cache-iad-test-IAD'), { code: 'IAD', servedBy: 'cache-iad-test-IAD' });
  assert.throws(() => parseFastlyPop('cache-iad-test-IAD, cache-syd-test-SYD'), /ambiguous/u);
});

test('Globalping evidence is bound to the requested probe, target, round, and POP', () => {
  const event = parseGlobalpingEvent(measurement(), expected);
  assert.equal(event.observedAtMs, 1_800_000_000_975);
  assert.equal(event.node.popCode, 'IAD');
  assert.equal(event.roundId, 'abc');

  assert.throws(
    () => parseGlobalpingEvent(measurement({ target: 'example.com' }), expected),
    /target or round challenge/u
  );
});

test('Globalping evidence requires authenticated TLS, HTTP 200, and the pulse marker', () => {
  const base = measurement();
  assert.throws(
    () => parseGlobalpingEvent({
      ...base,
      results: [{ ...base.results[0], result: { ...base.results[0].result, tls: { authorized: false } } }]
    }, expected),
    /authenticate/u
  );
  assert.throws(
    () => parseGlobalpingEvent({
      ...base,
      results: [{ ...base.results[0], result: { ...base.results[0].result, statusCode: 404 } }]
    }, expected),
    /HTTP 404/u
  );
  assert.throws(
    () => parseGlobalpingEvent({
      ...base,
      results: [{ ...base.results[0], result: { ...base.results[0].result, rawBody: 'wrong file' } }]
    }, expected),
    /pulse marker/u
  );
});

test('Globalping evidence rejects host and routing overrides', () => {
  const base = measurement();
  for (const measurementOptions of [
    { ...base.measurementOptions, request: { ...base.measurementOptions.request, host: 'example.com' } },
    { ...base.measurementOptions, port: 8443 },
    { ...base.measurementOptions, protocol: 'HTTP' },
    { ...base.measurementOptions, resolver: '8.8.8.8' },
    { ...base.measurementOptions, request: { ...base.measurementOptions.request, headers: { authorization: 'x' } } }
  ]) {
    assert.throws(
      () => parseGlobalpingEvent({ ...base, measurementOptions }, expected),
      /target or round challenge/u
    );
  }
});

test('a close Virginia-Sydney pair exposes a large conditional clock budget', () => {
  const base = {
    observedAtMs: 1_800_000_000_000,
    node: { altitudeM: 0, positionUncertaintyM: 50_000 }
  };
  const analysis = analyzeEventPair(
    { ...base, node: { ...base.node, latitude: 39.0438, longitude: -77.4874 } },
    {
      ...base,
      observedAtMs: base.observedAtMs + 6,
      node: { ...base.node, latitude: -33.8688, longitude: 151.2093, positionUncertaintyM: 75_000 }
    },
    20
  );

  assert.equal(analysis.conditionallySpacelike, true);
  assert.equal(analysis.strongResult, true);
  assert.ok(analysis.clockSkewToleranceMs > 30);
  assert.ok(analysis.conservativeLightTimeMs > 39);
});

test('a wide reported gap is inconclusive', () => {
  const base = {
    observedAtMs: 1_800_000_000_000,
    node: { altitudeM: 0, latitude: 39.0438, longitude: -77.4874, positionUncertaintyM: 50_000 }
  };
  const analysis = analyzeEventPair(
    base,
    {
      observedAtMs: base.observedAtMs + 55,
      node: { altitudeM: 0, latitude: -33.8688, longitude: 151.2093, positionUncertaintyM: 75_000 }
    },
    20
  );
  assert.equal(analysis.conditionallySpacelike, false);
  assert.equal(analysis.strongResult, false);
});

test('nominal and conservative tie-frame tests remain distinct', () => {
  const base = {
    observedAtMs: 1_800_000_000_000,
    node: { altitudeM: 0, latitude: 39.0438, longitude: -77.4874, positionUncertaintyM: 50_000 }
  };
  const analysis = analyzeEventPair(
    base,
    {
      observedAtMs: base.observedAtMs + 40,
      node: { altitudeM: 0, latitude: -33.8688, longitude: 151.2093, positionUncertaintyM: 75_000 }
    },
    20
  );
  assert.equal(analysis.conditionallySpacelike, false);
  assert.equal(analysis.nominallySpacelike, true);
  assert.ok(Math.abs(analysis.simultaneousFrameVelocityFractionC) < 1);
});

test('observer motion reverses the nominal event order', () => {
  const earthDelta = 0.006;
  const distance = 12_000_000;
  const simultaneousFraction = 299_792_458 * earthDelta / distance;

  assert.ok(transformedTimeDifferenceSeconds(earthDelta, distance, simultaneousFraction - 0.02) > 0);
  assert.ok(transformedTimeDifferenceSeconds(earthDelta, distance, simultaneousFraction + 0.02) < 0);
});
