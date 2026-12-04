const SPEED_OF_LIGHT_MPS = 299_792_458;
const EARTH_ROTATION_RAD_PER_SECOND = 7.2921151467e-5;
const WGS84_A = 6_378_137;
const WGS84_E2 = 6.69437999014e-3;

export class EvidenceBindingError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EvidenceBindingError';
  }
}

export function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function base64UrlToBytes(value) {
  const padding = '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/') + padding);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function parseFastlyTimer(value, responseDate, boundaryGuardMs = 1) {
  const match = /^S(\d+)\.(\d{1,9})(?:,|$)/u.exec(value ?? '');
  if (!match) {
    throw new Error('The response did not contain a valid Fastly X-Timer timestamp.');
  }

  const integerSeconds = Number(match[1]);
  const fractionalSeconds = Number(`0.${match[2]}`);
  const durationMatch = /(?:^|,)VE(\d+)(?:,|$)/u.exec(value);
  if (!durationMatch) {
    throw new Error('The response did not contain a valid Fastly edge duration.');
  }
  const edgeDurationMs = Number(durationMatch[1]);
  const boundaryDistanceMs = Math.abs(fractionalSeconds - 0.5) * 1_000;
  if (boundaryDistanceMs <= boundaryGuardMs) {
    throw new Error('The Fastly timestamp landed too close to its rounding boundary.');
  }

  const responseDateMs = Date.parse(responseDate ?? '');
  if (!Number.isFinite(responseDateMs)) {
    throw new Error('The response did not contain a valid HTTP Date timestamp.');
  }

  const literalMs = (integerSeconds + fractionalSeconds) * 1_000;
  const candidates = [{ correctionApplied: false, observedAtMs: literalMs }];
  if (fractionalSeconds > 0.5) {
    candidates.push({ correctionApplied: true, observedAtMs: literalMs - 1_000 });
  }
  const responseDateSecond = responseDateMs / 1_000;
  const matches = candidates.filter((candidate) => {
    const firstPossibleSecond = Math.floor(candidate.observedAtMs / 1_000);
    const lastPossibleSecond = Math.floor((candidate.observedAtMs + edgeDurationMs + 10) / 1_000);
    return responseDateSecond >= firstPossibleSecond && responseDateSecond <= lastPossibleSecond;
  });
  if (matches.length !== 1) {
    throw new Error('The Fastly timestamp could not be corroborated by the HTTP Date header.');
  }

  return {
    correctionApplied: matches[0].correctionApplied,
    edgeDurationMs,
    fractionalSeconds,
    observedAtMs: matches[0].observedAtMs,
    raw: value
  };
}

export function parseFastlyPop(value) {
  const entries = String(value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  if (entries.length !== 1) {
    throw new Error('The response crossed more than one Fastly cache node, so its event location is ambiguous.');
  }

  const match = /-([A-Z]{3})$/u.exec(entries[0]);
  if (!match) {
    throw new Error('The response did not identify a Fastly point of presence.');
  }
  return { code: match[1], servedBy: entries[0] };
}

export function parseGlobalpingEvent(measurement, expected) {
  if (measurement?.id !== expected.measurementId || measurement?.type !== 'http') {
    throw new EvidenceBindingError('Globalping returned the wrong measurement record.');
  }
  if (measurement.status !== 'finished' || measurement.results?.length !== 1) {
    throw new EvidenceBindingError('The Globalping measurement did not finish with one probe result.');
  }
  const measurementOptions = measurement.measurementOptions ?? {};
  const requestOptions = measurementOptions.request ?? {};
  const unexpectedHeaders = Object.keys(requestOptions.headers ?? {});
  if (measurement.target !== expected.target
      || (measurementOptions.protocol !== undefined && measurementOptions.protocol !== 'HTTPS')
      || (measurementOptions.port !== undefined && measurementOptions.port !== 443)
      || measurementOptions.resolver !== undefined
      || measurementOptions.ipVersion !== undefined
      || requestOptions.path !== expected.path
      || requestOptions.query !== expected.query
      || (requestOptions.method !== undefined && requestOptions.method !== 'GET')
      || requestOptions.host !== undefined
      || unexpectedHeaders.length > 0) {
    throw new EvidenceBindingError('The measurement target or round challenge did not match.');
  }

  const item = measurement.results[0];
  if (!item.probe?.tags?.includes(expected.probeTag)) {
    throw new EvidenceBindingError(`Globalping did not use the requested ${expected.label} probe.`);
  }
  if (item.result?.status !== 'finished') {
    throw new Error(`The ${expected.label} probe did not complete its HTTP request.`);
  }
  if (item.result.tls?.authorized !== true) {
    throw new Error(`The ${expected.label} probe did not authenticate the GitHub Pages TLS certificate.`);
  }
  if (item.result.statusCode !== 200) {
    throw new Error(`The ${expected.label} probe received HTTP ${item.result.statusCode ?? 'unknown'} instead of the pulse file.`);
  }
  if (item.result.truncated || item.result.rawBody?.trim() !== expected.pulseMarker) {
    throw new Error(`The ${expected.label} probe did not receive the expected pulse marker.`);
  }

  const timer = parseFastlyTimer(
    item.result.headers?.['x-timer'],
    item.result.headers?.date,
    expected.timerBoundaryGuardMs
  );
  const pop = parseFastlyPop(item.result.headers?.['x-served-by']);
  if (!expected.popCodes.includes(pop.code)) {
    throw new Error(`${expected.label} reached Fastly ${pop.code}, outside the expected metro area.`);
  }

  return {
    label: expected.label,
    measurementId: measurement.id,
    node: {
      altitudeM: expected.altitudeM ?? 0,
      latitude: expected.latitude,
      longitude: expected.longitude,
      positionUncertaintyM: expected.positionUncertaintyM,
      popCode: pop.code,
      servedBy: pop.servedBy
    },
    observedAtMs: timer.observedAtMs,
    probe: {
      asn: item.probe.asn,
      city: item.probe.city,
      country: item.probe.country,
      latitude: item.probe.latitude,
      longitude: item.probe.longitude,
      network: item.probe.network,
      tags: item.probe.tags
    },
    roundId: expected.roundId,
    timer: {
      correctionApplied: timer.correctionApplied,
      edgeDurationMs: timer.edgeDurationMs,
      responseDate: item.result.headers?.date,
      raw: timer.raw
    },
    request: {
      fastlyRequestId: item.result.headers?.['x-fastly-request-id'] ?? null,
      path: expected.path,
      query: expected.query,
      statusCode: item.result.statusCode,
      target: expected.target
    }
  };
}

export function geodeticToEcef(latitudeDegrees, longitudeDegrees, altitudeM = 0) {
  const latitude = latitudeDegrees * Math.PI / 180;
  const longitude = longitudeDegrees * Math.PI / 180;
  const sinLatitude = Math.sin(latitude);
  const cosLatitude = Math.cos(latitude);
  const primeVerticalRadius = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLatitude ** 2);

  return {
    x: (primeVerticalRadius + altitudeM) * cosLatitude * Math.cos(longitude),
    y: (primeVerticalRadius + altitudeM) * cosLatitude * Math.sin(longitude),
    z: (primeVerticalRadius * (1 - WGS84_E2) + altitudeM) * sinLatitude
  };
}

export function ecefToInertial(position, observedAtMs) {
  const angle = EARTH_ROTATION_RAD_PER_SECOND * observedAtMs / 1_000;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);

  return {
    x: cosine * position.x - sine * position.y,
    y: sine * position.x + cosine * position.y,
    z: position.z
  };
}

function nodePositionAtEvent(event) {
  return ecefToInertial(
    geodeticToEcef(event.node.latitude, event.node.longitude, event.node.altitudeM),
    event.observedAtMs
  );
}

export function analyzeEventPair(first, second, minimumClockSkewToleranceMs = 0) {
  const firstPosition = nodePositionAtEvent(first);
  const secondPosition = nodePositionAtEvent(second);
  const difference = {
    x: secondPosition.x - firstPosition.x,
    y: secondPosition.y - firstPosition.y,
    z: secondPosition.z - firstPosition.z
  };
  const spatialDistanceM = Math.hypot(difference.x, difference.y, difference.z);
  const positionUncertaintyM = first.node.positionUncertaintyM + second.node.positionUncertaintyM;
  const conservativeSpatialDistanceM = Math.max(0, spatialDistanceM - positionUncertaintyM);
  const deltaTimeSeconds = (second.observedAtMs - first.observedAtMs) / 1_000;
  const reportedGapMs = Math.abs(deltaTimeSeconds) * 1_000;
  const conservativeLightTimeMs = conservativeSpatialDistanceM / SPEED_OF_LIGHT_MPS * 1_000;
  const clockSkewToleranceMs = conservativeLightTimeMs - reportedGapMs;
  const nominalIntervalSquaredM2 = spatialDistanceM ** 2 - (SPEED_OF_LIGHT_MPS * deltaTimeSeconds) ** 2;
  const simultaneousFrameVelocityMps = SPEED_OF_LIGHT_MPS ** 2 * deltaTimeSeconds / spatialDistanceM;

  return {
    clockSkewToleranceMs,
    conditionallySpacelike: clockSkewToleranceMs > 0,
    conservativeLightTimeMs,
    conservativeSpatialDistanceM,
    deltaTimeSeconds,
    minimumClockSkewToleranceMs,
    nominalIntervalSquaredM2,
    nominallySpacelike: nominalIntervalSquaredM2 > 0,
    positionUncertaintyM,
    reportedGapMs,
    strongResult: clockSkewToleranceMs >= minimumClockSkewToleranceMs,
    simultaneousFrameVelocityFractionC: simultaneousFrameVelocityMps / SPEED_OF_LIGHT_MPS,
    spatialDistanceM
  };
}

export function transformedTimeDifferenceSeconds(deltaTimeSeconds, spatialDistanceM, velocityFractionC) {
  if (!Number.isFinite(velocityFractionC) || Math.abs(velocityFractionC) >= 1) {
    throw new RangeError('Observer speed must be between -1c and 1c.');
  }

  const gamma = 1 / Math.sqrt(1 - velocityFractionC ** 2);
  const velocityMps = velocityFractionC * SPEED_OF_LIGHT_MPS;
  return gamma * (deltaTimeSeconds - velocityMps * spatialDistanceM / SPEED_OF_LIGHT_MPS ** 2);
}

export { SPEED_OF_LIGHT_MPS };
