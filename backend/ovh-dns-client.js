import { constants } from "node:fs";
import { open } from "node:fs/promises";

export const OVH_DNS_ZONE = "hugotlab.fr";
const TOKEN_URL = "https://www.ovh.com/auth/oauth2/token";
const API_URL = "https://api.eu.ovhcloud.com/v1";
const ZONE_PATH = `/domain/zone/${OVH_DNS_ZONE}`;

export class OvhDnsError extends Error {}

// Only messages created here may cross the MCP boundary. Upstream bodies,
// fetch exceptions and filesystem errors can contain credentials or paths.
export function publicError(error) {
  return error instanceof OvhDnsError
    ? error.message
    : "OVH DNS request failed. Check connectivity and local configuration.";
}

export async function readClientSecret(path) {
  let handle;
  try {
    if (!path?.startsWith("/")) throw new Error();
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 4096 || (stat.mode & 0o077)) {
      throw new Error();
    }
    const secret = (await handle.readFile("utf8")).trim();
    if (!secret) throw new Error();
    return secret;
  } catch {
    throw new OvhDnsError("OVH DNS secret file is missing, unreadable or insufficiently protected.");
  } finally {
    await handle?.close();
  }
}

function recordId(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new OvhDnsError("Invalid DNS record identifier.");
  }
  return value;
}

function projectRecord(value) {
  if (
    !value || value.zone !== OVH_DNS_ZONE ||
    !Number.isSafeInteger(value.id) || value.id < 1 ||
    typeof value.fieldType !== "string" || typeof value.subDomain !== "string" ||
    typeof value.target !== "string" || !Number.isSafeInteger(value.ttl)
  ) {
    throw new OvhDnsError("OVH returned an invalid DNS record.");
  }
  return {
    id: value.id, zone: value.zone, fieldType: value.fieldType,
    subDomain: value.subDomain, target: value.target, ttl: value.ttl,
  };
}

export class OvhDnsClient {
  #clientId;
  #secretFile;
  #allowWrites;
  #fetch;
  #now;
  #readSecret;
  #token;
  #expiresAt = 0;
  #pendingToken;

  constructor({ clientId, secretFile, allowWrites = false, fetchImpl = fetch,
    now = Date.now, readSecret = readClientSecret }) {
    this.#clientId = clientId;
    this.#secretFile = secretFile;
    this.#allowWrites = allowWrites;
    this.#fetch = fetchImpl;
    this.#now = now;
    this.#readSecret = readSecret;
  }

  async #accessToken() {
    if (this.#token && this.#now() < this.#expiresAt) return this.#token;
    if (!this.#pendingToken) {
      this.#pendingToken = this.#newToken().finally(() => { this.#pendingToken = undefined; });
    }
    return this.#pendingToken;
  }

  async #newToken() {
    if (!this.#clientId || !/^[a-zA-Z0-9._-]+$/.test(this.#clientId)) {
      throw new OvhDnsError("OVH DNS client ID is missing or invalid.");
    }
    const secret = await this.#readSecret(this.#secretFile);
    const response = await this.#fetch(TOKEN_URL, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials",
        client_id: this.#clientId, client_secret: secret, scope: "all" }),
    });
    if (!response.ok) throw new OvhDnsError(`OVH authentication failed (HTTP ${response.status}).`);
    const payload = await response.json();
    if (typeof payload.access_token !== "string" || !payload.access_token ||
      !Number.isFinite(payload.expires_in) || payload.expires_in <= 0 ||
      payload.token_type?.toLowerCase() !== "bearer") {
      throw new OvhDnsError("OVH returned an invalid authentication response.");
    }
    this.#token = payload.access_token;
    // Keep a safety margin without caching short-lived tokens past expiry.
    this.#expiresAt = this.#now() + Math.max(0, payload.expires_in - 60) * 1000;
    return this.#token;
  }

  async #request(method, suffix, body) {
    if (method !== "GET" && !this.#allowWrites) {
      throw new OvhDnsError("OVH DNS writes are disabled on this server.");
    }
    const token = await this.#accessToken();
    const response = await this.#fetch(`${API_URL}${ZONE_PATH}${suffix}`, {
      method, redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${token}`, accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      if (response.status === 401) { this.#token = undefined; this.#expiresAt = 0; }
      // Never replay mutations: a connection failure may follow a committed write.
      throw new OvhDnsError(`OVH DNS request failed (HTTP ${response.status}).`);
    }
    if (method === "PUT" || method === "DELETE" || suffix === "/refresh") return;
    return response.json();
  }

  async getRecord(id) {
    return projectRecord(await this.#request("GET", `/record/${recordId(id)}`));
  }

  async listRecords({ fieldType, subDomain, offset = 0, limit = 50 } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new OvhDnsError("Invalid DNS pagination parameters.");
    }
    const query = new URLSearchParams();
    if (fieldType !== undefined) query.set("fieldType", fieldType);
    if (subDomain !== undefined) query.set("subDomain", subDomain);
    const ids = await this.#request("GET", `/record${query.size ? `?${query}` : ""}`);
    if (!Array.isArray(ids) || !ids.every(id => Number.isSafeInteger(id) && id > 0)) {
      throw new OvhDnsError("OVH returned an invalid DNS record list.");
    }
    ids.sort((a, b) => a - b);
    const page = ids.slice(offset, offset + limit);
    const records = [];
    for (let i = 0; i < page.length; i += 5) {
      records.push(...await Promise.all(page.slice(i, i + 5).map(id => this.getRecord(id))));
    }
    return { zone: OVH_DNS_ZONE, total: ids.length, offset, limit, records,
      nextOffset: offset + limit < ids.length ? offset + limit : null };
  }

  async createRecord({ fieldType, subDomain, target, ttl }) {
    const record = projectRecord(await this.#request("POST", "/record", {
      fieldType, subDomain, target, ...(ttl === undefined ? {} : { ttl }),
    }));
    return { zone: OVH_DNS_ZONE, record, pendingChanges: true };
  }

  async editRecord({ id, subDomain, target, ttl }) {
    const changes = { ...(subDomain === undefined ? {} : { subDomain }),
      ...(target === undefined ? {} : { target }), ...(ttl === undefined ? {} : { ttl }) };
    await this.#request("PUT", `/record/${recordId(id)}`, changes);
    return { zone: OVH_DNS_ZONE, id, pendingChanges: true };
  }

  async deleteRecord(id) {
    await this.#request("DELETE", `/record/${recordId(id)}`);
    return { zone: OVH_DNS_ZONE, id, pendingChanges: true };
  }

  async refresh() {
    await this.#request("POST", "/refresh");
    return { zone: OVH_DNS_ZONE, refreshed: true };
  }
}
