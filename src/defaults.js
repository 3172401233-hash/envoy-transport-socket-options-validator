// Defaults, validation and normalization for transport socket configuration:
// TLS version ranges, ALPN lists, SNI and socket options.
//
// This module is pure data handling. It never imports `node:tls` or `node:net`
// and never performs a real handshake or opens a socket.

export const TLS_VERSIONS = Object.freeze(['TLSv1.0', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3']);

export const DEFAULT_TLS = Object.freeze({
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.3',
  alpnProtocols: Object.freeze(['h2', 'http/1.1']),
  sni: null,
});

export const DEFAULT_TCP_KEEPALIVE = Object.freeze({
  enabled: true,
  idleSeconds: 60,
  intervalSeconds: 10,
  probeCount: 3,
});

export const DEFAULT_SOCKET_OPTIONS = Object.freeze({
  tcpNoDelay: true,
  tcpKeepAlive: { ...DEFAULT_TCP_KEEPALIVE },
  tcpFastOpen: false,
  reuseAddress: true,
  reusePort: false,
  recvBufferBytes: null,
  sendBufferBytes: null,
  userTimeoutMs: null,
});

export const DEFAULT_TRANSPORT_SOCKET = Object.freeze({
  name: 'tls',
  tls: {
    ...DEFAULT_TLS,
    alpnProtocols: [...DEFAULT_TLS.alpnProtocols],
  },
  socketOptions: {
    ...DEFAULT_SOCKET_OPTIONS,
    tcpKeepAlive: { ...DEFAULT_TCP_KEEPALIVE },
  },
});

export class ConfigError extends TypeError {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Accepts "TLSv1.2", "TLS1.2", "tls1_3", "TLS12" and normalizes to "TLSv1.x".
export function normalizeTlsVersion(value, field = 'tlsVersion') {
  if (value === undefined || value === null) return null;
  const compact = String(value)
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '');
  let match = /^TLSV?(1\.[0-3])$/.exec(compact);
  if (match) return `TLSv${match[1]}`;
  match = /^TLSV?1([0-3])$/.exec(compact);
  if (match) return `TLSv1.${match[1]}`;
  throw new ConfigError(
    `${field}: unsupported TLS version ${JSON.stringify(value)}; expected one of ${TLS_VERSIONS.join(', ')}`,
  );
}

function booleanValue(value, fallback, field) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') {
    throw new ConfigError(`${field} must be a boolean, received ${typeof value}`);
  }
  return value;
}

function positiveInteger(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${field} must be a positive integer, received ${JSON.stringify(value)}`);
  }
  return value;
}

export function normalizeKeepAlive(input) {
  if (input === undefined || input === null) return { ...DEFAULT_TCP_KEEPALIVE };
  if (input === false) return { ...DEFAULT_TCP_KEEPALIVE, enabled: false };
  if (input === true) return { ...DEFAULT_TCP_KEEPALIVE };
  if (!isPlainObject(input)) {
    throw new ConfigError('socketOptions.tcpKeepAlive must be a boolean or an object');
  }
  return {
    enabled: booleanValue(input.enabled, true, 'tcpKeepAlive.enabled'),
    idleSeconds: positiveInteger(input.idleSeconds ?? DEFAULT_TCP_KEEPALIVE.idleSeconds, 'tcpKeepAlive.idleSeconds'),
    intervalSeconds: positiveInteger(
      input.intervalSeconds ?? DEFAULT_TCP_KEEPALIVE.intervalSeconds,
      'tcpKeepAlive.intervalSeconds',
    ),
    probeCount: positiveInteger(input.probeCount ?? DEFAULT_TCP_KEEPALIVE.probeCount, 'tcpKeepAlive.probeCount'),
  };
}

export function normalizeSocketOptions(input = {}) {
  if (input === null) input = {};
  if (!isPlainObject(input)) {
    throw new ConfigError('socketOptions must be an object of option values');
  }
  return {
    tcpNoDelay: booleanValue(input.tcpNoDelay, DEFAULT_SOCKET_OPTIONS.tcpNoDelay, 'socketOptions.tcpNoDelay'),
    tcpKeepAlive: normalizeKeepAlive(input.tcpKeepAlive),
    tcpFastOpen: booleanValue(input.tcpFastOpen, DEFAULT_SOCKET_OPTIONS.tcpFastOpen, 'socketOptions.tcpFastOpen'),
    reuseAddress: booleanValue(input.reuseAddress, DEFAULT_SOCKET_OPTIONS.reuseAddress, 'socketOptions.reuseAddress'),
    reusePort: booleanValue(input.reusePort, DEFAULT_SOCKET_OPTIONS.reusePort, 'socketOptions.reusePort'),
    recvBufferBytes: positiveInteger(input.recvBufferBytes, 'socketOptions.recvBufferBytes') ?? null,
    sendBufferBytes: positiveInteger(input.sendBufferBytes, 'socketOptions.sendBufferBytes') ?? null,
    userTimeoutMs: positiveInteger(input.userTimeoutMs, 'socketOptions.userTimeoutMs') ?? null,
  };
}

export function normalizeAlpnProtocols(input) {
  if (input === undefined || input === null) return [...DEFAULT_TLS.alpnProtocols];
  if (!Array.isArray(input) || input.length === 0) {
    throw new ConfigError('tls.alpnProtocols must be a non-empty array of protocol tokens');
  }
  const seen = new Set();
  const protocols = [];
  for (const entry of input) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new ConfigError('tls.alpnProtocols entries must be non-empty strings');
    }
    const token = entry.trim();
    if (!seen.has(token)) {
      seen.add(token);
      protocols.push(token);
    }
  }
  return protocols;
}

// Extract a hostname from "host:port", "host", or "[ipv6]:port".
export function hostnameFromAddress(address) {
  if (address === null || address === undefined) return null;
  const text = String(address);
  if (text.startsWith('[')) {
    const bracketEnd = text.indexOf(']');
    return bracketEnd > 0 ? text.slice(1, bracketEnd) : text;
  }
  const lastColon = text.lastIndexOf(':');
  if (lastColon !== -1 && /^\d+$/.test(text.slice(lastColon + 1))) {
    return text.slice(0, lastColon);
  }
  return text;
}

export function resolveSni(explicitSni, context = {}) {
  if (typeof explicitSni === 'string' && explicitSni.trim() !== '') return explicitSni.trim();
  if (typeof context.sni === 'string' && context.sni.trim() !== '') return context.sni.trim();
  if (typeof context.host === 'string' && context.host.trim() !== '') return context.host.trim();
  return hostnameFromAddress(context.address);
}

export function normalizeTls(input = {}, context = {}) {
  if (input === null) input = {};
  if (!isPlainObject(input)) throw new ConfigError('tls configuration must be an object');
  const minVersion = normalizeTlsVersion(input.minVersion ?? DEFAULT_TLS.minVersion, 'tls.minVersion');
  const maxVersion = normalizeTlsVersion(input.maxVersion ?? DEFAULT_TLS.maxVersion, 'tls.maxVersion');
  if (TLS_VERSIONS.indexOf(minVersion) > TLS_VERSIONS.indexOf(maxVersion)) {
    throw new ConfigError(
      `tls.minVersion (${minVersion}) must not be newer than tls.maxVersion (${maxVersion})`,
    );
  }
  return {
    minVersion,
    maxVersion,
    alpnProtocols: normalizeAlpnProtocols(input.alpnProtocols),
    sni: resolveSni(input.sni, context),
  };
}

// Normalize a complete transport socket profile (the shape stored on an
// endpoint or cluster transport socket).
export function normalizeTransportProfile(input = {}, context = {}) {
  if (input === null) input = {};
  if (!isPlainObject(input)) throw new ConfigError('transport socket profile must be an object');
  const name = input.name ?? input.transportSocketName ?? DEFAULT_TRANSPORT_SOCKET.name;
  if (name !== 'tls' && name !== 'raw_buffer') {
    throw new ConfigError(`Unsupported transport socket name ${JSON.stringify(name)}; expected "tls" or "raw_buffer"`);
  }
  const socketOptions = normalizeSocketOptions(input.socketOptions);
  if (name === 'raw_buffer') {
    return { name, tls: null, socketOptions };
  }
  return { name, tls: normalizeTls(input.tls ?? {}, context), socketOptions };
}

function mergeKeepAliveOverride(base, override) {
  if (override === undefined) return base;
  if (override === false || override === true) return { ...base, enabled: override };
  if (isPlainObject(override)) return { ...base, ...override };
  throw new ConfigError('socketOptions.tcpKeepAlive must be a boolean or an object');
}

// Merge a cluster-level base transport socket with an endpoint-level override,
// then normalize. Partial TLS / socket-option blocks inherit base defaults.
export function resolveTransportProfile({ base = DEFAULT_TRANSPORT_SOCKET, override = null, context = {} } = {}) {
  const baseProfile = normalizeTransportProfile(base ?? DEFAULT_TRANSPORT_SOCKET, context);
  if (override === null || override === undefined) return baseProfile;
  if (!isPlainObject(override)) throw new ConfigError('endpoint transport profile override must be an object');

  const overrideOptions = isPlainObject(override.socketOptions) ? override.socketOptions : {};
  const merged = {
    name: override.name ?? override.transportSocketName ?? baseProfile.name,
    socketOptions: {
      ...baseProfile.socketOptions,
      ...overrideOptions,
      tcpKeepAlive: mergeKeepAliveOverride(
        baseProfile.socketOptions.tcpKeepAlive,
        overrideOptions.tcpKeepAlive,
      ),
    },
  };

  if (merged.name === 'tls') {
    const overrideTls = isPlainObject(override.tls) ? override.tls : {};
    merged.tls = { ...(baseProfile.tls ?? DEFAULT_TLS), ...overrideTls };
  } else {
    merged.tls = null;
  }
  return normalizeTransportProfile(merged, context);
}
