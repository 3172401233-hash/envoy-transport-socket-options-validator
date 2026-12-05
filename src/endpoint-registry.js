// Endpoint registry with version-guarded events.
//
// Events are processed in arrival order and stamped with a logical sequence
// number by the engine. Every endpoint carries a monotonically increasing
// `version`; events older than the applied version are rejected so that a
// late old `endpoint.upsert` cannot roll back a migration / profile update.

import { ConfigError, resolveTransportProfile, hostnameFromAddress } from './defaults.js';

export const ENDPOINT_STATUS = Object.freeze({
  ACTIVE: 'active',
  DRAINING: 'draining',
  REMOVED: 'removed',
});

export const ENDPOINT_EVENT_TYPES = Object.freeze([
  'endpoint.upsert',
  'endpoint.profile-updated',
  'endpoint.migrated',
  'endpoint.removed',
  'endpoint.drain',
]);

function endpointPayload(event) {
  return event.endpoint ?? event;
}

export class EndpointRegistry {
  constructor({ baseTransportSocket = null } = {}) {
    this.baseTransportSocket = baseTransportSocket;
    this.endpoints = new Map();
    this.appliedEvents = [];
    this.rejectedEvents = [];
  }

  get(endpointId) {
    return this.endpoints.get(endpointId) ?? null;
  }

  list({ clusterId } = {}) {
    const all = [...this.endpoints.values()];
    return clusterId === undefined ? all : all.filter((endpoint) => endpoint.clusterId === clusterId);
  }

  _resolveProfile(override, endpoint) {
    return resolveTransportProfile({
      base: this.baseTransportSocket,
      override: override ?? null,
      context: { host: endpoint.host, address: endpoint.address, sni: endpoint.sni },
    });
  }

  _reject(event, seq, code, reason, extra = {}) {
    const record = { seq, type: event.type, endpointId: event.endpointId ?? event.endpoint?.id ?? null, version: event.version ?? null, code, reason, ...extra };
    this.rejectedEvents.push(record);
    return { ok: false, code, ...record };
  }

  applyEvent(event, seq) {
    if (!event || typeof event.type !== 'string') {
      throw new ConfigError('endpoint event requires a string type');
    }
    switch (event.type) {
      case 'endpoint.upsert':
        return this._upsert(event, seq);
      case 'endpoint.profile-updated':
        return this._updateProfile(event, seq);
      case 'endpoint.migrated':
        return this._migrate(event, seq);
      case 'endpoint.removed':
        return this._remove(event, seq);
      case 'endpoint.drain':
        return this._drain(event, seq);
      default:
        return { ok: false, code: 'UNKNOWN_EVENT_TYPE', type: event.type };
    }
  }

  _upsert(event, seq) {
    const payload = endpointPayload(event);
    const id = payload.id ?? payload.endpointId ?? event.endpointId;
    if (!id) throw new ConfigError('endpoint.upsert requires endpoint.id');
    const version = Number.isInteger(event.version) ? event.version : Number.isInteger(payload.version) ? payload.version : 1;
    const existing = this.endpoints.get(id);
    if (existing && version < existing.version) {
      return this._reject(event, seq, 'STALE_VERSION', `event version ${version} is older than applied version ${existing.version}`, {
        currentVersion: existing.version,
      });
    }

    const address = payload.address ?? existing?.address ?? null;
    const host = payload.host ?? existing?.host ?? hostnameFromAddress(address);
    const profileOverride = payload.profile ?? payload.transportSocket ?? existing?.profileOverride ?? null;
    const profile = this._resolveProfile(profileOverride, { host, address, sni: payload.sni ?? existing?.sni ?? null });

    if (existing) {
      existing.clusterId = payload.clusterId ?? existing.clusterId;
      existing.address = address;
      existing.host = host;
      existing.sni = payload.sni ?? existing.sni ?? null;
      existing.version = version;
      existing.profile = profile;
      existing.profileOverride = profileOverride;
      existing.status = payload.status ?? existing.status ?? ENDPOINT_STATUS.ACTIVE;
      existing.lastEventSeq = seq;
      existing.history.push({ seq, type: event.type, version });
    } else {
      const endpoint = {
        id,
        clusterId: payload.clusterId ?? event.clusterId ?? null,
        address,
        host,
        sni: payload.sni ?? null,
        status: payload.status ?? ENDPOINT_STATUS.ACTIVE,
        version,
        profile,
        profileOverride,
        migrations: [],
        firstSeenSeq: seq,
        lastEventSeq: seq,
        lastMigrationSeq: null,
        history: [{ seq, type: event.type, version }],
      };
      this.endpoints.set(id, endpoint);
    }
    this.appliedEvents.push({ seq, type: event.type, endpointId: id, version });
    return { ok: true, code: 'UPSERTED', endpointId: id, version, seq };
  }

  _updateProfile(event, seq) {
    const id = event.endpointId ?? event.endpoint?.id;
    const existing = this.endpoints.get(id);
    if (!existing) return this._reject(event, seq, 'ENDPOINT_NOT_FOUND', `no endpoint ${id}`);
    const version = Number.isInteger(event.version) ? event.version : existing.version + 1;
    if (version < existing.version) {
      return this._reject(event, seq, 'STALE_VERSION', `event version ${version} is older than applied version ${existing.version}`, {
        currentVersion: existing.version,
      });
    }
    const profileOverride = event.profile ?? event.transportSocket ?? null;
    existing.profile = this._resolveProfile(profileOverride, existing);
    existing.profileOverride = profileOverride;
    existing.version = version;
    existing.lastEventSeq = seq;
    existing.history.push({ seq, type: event.type, version });
    this.appliedEvents.push({ seq, type: event.type, endpointId: id, version });
    return { ok: true, code: 'PROFILE_UPDATED', endpointId: id, version, seq };
  }

  _migrate(event, seq) {
    const id = event.endpointId ?? event.endpoint?.id;
    const existing = this.endpoints.get(id);
    if (!existing) return this._reject(event, seq, 'ENDPOINT_NOT_FOUND', `no endpoint ${id} for migration`);
    const version = Number.isInteger(event.version) ? event.version : existing.version + 1;
    if (version < existing.version) {
      return this._reject(event, seq, 'STALE_VERSION', `migration version ${version} is older than applied version ${existing.version}`, {
        currentVersion: existing.version,
      });
    }
    const fromAddress = existing.address;
    const address = event.address ?? event.endpoint?.address ?? existing.address;
    const host = event.host ?? event.endpoint?.host ?? existing.host ?? hostnameFromAddress(address);
    const profileOverride = event.profile ?? event.transportSocket ?? event.endpoint?.profile ?? null;
    if (profileOverride) {
      existing.profile = this._resolveProfile(profileOverride, { host, address });
      existing.profileOverride = profileOverride;
    }
    existing.address = address;
    existing.host = host;
    existing.version = version;
    existing.status = ENDPOINT_STATUS.ACTIVE;
    existing.lastMigrationSeq = seq;
    existing.lastEventSeq = seq;
    existing.migrations.push({ seq, version, fromAddress, toAddress: address, reason: event.reason ?? null });
    existing.history.push({ seq, type: event.type, version, fromAddress, toAddress: address });
    this.appliedEvents.push({ seq, type: event.type, endpointId: id, version, fromAddress, toAddress: address });
    return { ok: true, code: 'MIGRATED', endpointId: id, version, seq, fromAddress, toAddress: address };
  }

  _remove(event, seq) {
    const id = event.endpointId ?? event.endpoint?.id;
    const existing = this.endpoints.get(id);
    if (!existing) return this._reject(event, seq, 'ENDPOINT_NOT_FOUND', `no endpoint ${id}`);
    const version = Number.isInteger(event.version) ? event.version : existing.version + 1;
    if (version < existing.version) {
      return this._reject(event, seq, 'STALE_VERSION', `removal version ${version} is older than applied version ${existing.version}`, {
        currentVersion: existing.version,
      });
    }
    existing.status = ENDPOINT_STATUS.REMOVED;
    existing.version = version;
    existing.lastEventSeq = seq;
    existing.history.push({ seq, type: event.type, version });
    this.appliedEvents.push({ seq, type: event.type, endpointId: id, version });
    return { ok: true, code: 'REMOVED', endpointId: id, version, seq };
  }

  _drain(event, seq) {
    const id = event.endpointId ?? event.endpoint?.id;
    const existing = this.endpoints.get(id);
    if (!existing) return this._reject(event, seq, 'ENDPOINT_NOT_FOUND', `no endpoint ${id}`);
    existing.status = ENDPOINT_STATUS.DRAINING;
    existing.lastEventSeq = seq;
    existing.history.push({ seq, type: event.type });
    this.appliedEvents.push({ seq, type: event.type, endpointId: id });
    return { ok: true, code: 'DRAINING', endpointId: id, seq };
  }
}
