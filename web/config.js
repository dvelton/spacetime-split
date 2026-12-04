const local = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
const testScenario = local ? new URLSearchParams(location.search).get('scenario') : null;

export const config = {
  apiBaseUrl: local ? `${location.origin}/mock/v1` : 'https://api.globalping.io/v1',
  dispatchDelayMs: 60,
  measurementTimeoutMs: 25_000,
  minimumClockSkewToleranceMs: 20,
  mode: local ? 'mock' : 'live',
  pollIntervalMs: 550,
  pulseMarker: 'Spacetime Split timing target',
  requestPath: '/spacetime-split/pulse.txt',
  requiredTestsPerRun: 8,
  target: local ? '127.0.0.1' : 'dvelton.github.io',
  testScenario,
  timerBoundaryGuardMs: 1,
  waitForCreateCooldownBeforeSecondEdge: [
    'early-create-throttle',
    'empty-create-throttle',
    'reset-header-throttle',
    'zero-reset-throttle'
  ].includes(testScenario),
  samplesPerEdge: 4,
  nodes: [
    {
      altitudeM: 0,
      label: 'Virginia edge',
      latitude: 39.0438,
      longitude: -77.4874,
      popCodes: ['IAD'],
      positionUncertaintyM: 50_000,
      probeTag: 'oci-us-ashburn-1',
      region: 'Ashburn probe to Fastly IAD'
    },
    {
      altitudeM: 0,
      label: 'Sydney edge',
      latitude: -33.8688,
      longitude: 151.2093,
      popCodes: ['WSI', 'SYD'],
      positionUncertaintyM: 75_000,
      probeTag: 'oci-ap-sydney-1',
      region: 'Sydney probe to Fastly WSI/SYD'
    }
  ]
};
