import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, chmod, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OvhDnsClient, readClientSecret } from "../ovh-dns-client.js";
import { registerOvhDnsTools } from "../ovh-dns-tools.js";

const SECRET = "test-secret-never-returned";
const TOKEN = "test-access-token-never-returned";
const API = "https://api.eu.ovhcloud.com/v1/domain/zone/hugotlab.fr";
const record = id => ({ id, zone: "hugotlab.fr", fieldType: "CNAME", subDomain: "ai",
  target: "example.net.", ttl: 300 });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

function fixture({ enabled = true, writes = false, handler = () => json([]), ...options } = {}) {
  const calls = [];
  const tools = new Map();
  const env = { OVH_DNS_ENABLED: String(enabled), OVH_DNS_ALLOW_WRITES: String(writes),
    OVH_CLIENT_ID: "EU.test-client", OVH_CLIENT_SECRET_FILE: "/run/secrets/ovh_client_secret" };
  const fetchImpl = async (url, init) => {
    calls.push({ url, ...init });
    if (url === "https://www.ovh.com/auth/oauth2/token") {
      return json({ access_token: TOKEN, token_type: "Bearer", expires_in: 3600 });
    }
    return handler(url, init);
  };
  registerOvhDnsTools({ registerTool(name, config, fn) { tools.set(name, { config, fn }); } },
    { env, fetchImpl, readSecret: async () => SECRET, ...options });
  return { calls, tools, call: (name, args = {}) => tools.get(name).fn(args) };
}

test("module is opt-in and disabled registration never accesses credentials or network", () => {
  const f = fixture({ enabled: false,
    readSecret() { assert.fail("must not read the secret"); },
    fetchImpl() { assert.fail("must not contact OVH"); } });
  assert.equal(f.tools.size, 0);
});

test("six bounded tools expose the five IAM operations and correct write annotations", () => {
  const f = fixture();
  assert.deepEqual([...f.tools.keys()], ["ovh_dns_list_records", "ovh_dns_get_record",
    "ovh_dns_create_record", "ovh_dns_edit_record", "ovh_dns_delete_record", "ovh_dns_refresh"]);
  for (const [name, { config }] of f.tools) {
    assert.equal(config.annotations.readOnlyHint, /list|get/.test(name));
    assert.equal(config.annotations.destructiveHint, !/list|get/.test(name));
    assert.equal(config.annotations.openWorldHint, true);
    assert.equal(config.inputSchema.safeParse({ zone: "other.fr", url: "https://other.invalid" }).success, false);
  }
  const listSchema = f.tools.get("ovh_dns_list_records").config.inputSchema;
  assert.equal(listSchema.safeParse({ limit: 101 }).success, false);
  assert.equal(listSchema.safeParse({ subDomain: "../?zone=other" }).success, false);
  assert.equal(f.tools.get("ovh_dns_edit_record").config.inputSchema.safeParse({ id: 1 }).success, false);
});

test("OAuth uses the EU client_credentials endpoint, caches tokens, and returns only DNS fields", async () => {
  let secretReads = 0;
  const f = fixture({ readSecret: async () => { secretReads++; return SECRET; },
    handler: () => json({ ...record(7), access_token: TOKEN, unexpected: SECRET }) });
  const first = await f.call("ovh_dns_get_record", { id: 7 });
  await f.call("ovh_dns_get_record", { id: 7 });
  assert.deepEqual(first.structuredContent, record(7));
  assert.equal(secretReads, 1);
  assert.equal(f.calls.length, 3);
  const auth = f.calls[0];
  assert.equal(auth.method, "POST");
  assert.equal(auth.redirect, "error");
  assert.equal(auth.body.get("grant_type"), "client_credentials");
  assert.equal(auth.body.get("client_id"), "EU.test-client");
  assert.equal(auth.body.get("client_secret"), SECRET);
  assert.equal(auth.body.get("scope"), "all");
  assert.equal(f.calls[1].url, `${API}/record/7`);
  assert.equal(f.calls[1].headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!JSON.stringify(first).includes(SECRET));
  assert.ok(!JSON.stringify(first).includes(TOKEN));
});

test("concurrent requests share token acquisition and expiry renews it", async () => {
  let now = 0;
  const f = fixture({ now: () => now, handler: () => json(record(1)) });
  await Promise.all([f.call("ovh_dns_get_record", { id: 1 }), f.call("ovh_dns_get_record", { id: 1 })]);
  assert.equal(f.calls.filter(c => c.url.endsWith("/token")).length, 1);
  now = 3540 * 1000;
  await f.call("ovh_dns_get_record", { id: 1 });
  assert.equal(f.calls.filter(c => c.url.endsWith("/token")).length, 2);
});

test("listing sorts IDs, bounds details, preserves filters and limits concurrency", async () => {
  let active = 0;
  let maximum = 0;
  const ids = Array.from({ length: 20 }, (_, i) => 20 - i);
  const f = fixture({ handler: async url => {
    if (url.includes("/record?")) return json(ids);
    active++; maximum = Math.max(active, maximum);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return json(record(Number(url.split("/").at(-1))));
  } });
  const response = await f.call("ovh_dns_list_records", { fieldType: "CNAME", subDomain: "ai", offset: 2, limit: 8 });
  assert.equal(response.structuredContent.total, 20);
  assert.equal(response.structuredContent.nextOffset, 10);
  assert.deepEqual(response.structuredContent.records.map(r => r.id), [3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(maximum, 5);
  assert.equal(f.calls[1].url, `${API}/record?fieldType=CNAME&subDomain=ai`);
  assert.equal(f.calls.length, 10);
  assert.ok(f.calls.slice(1).every(c => c.method === "GET"));
});

test("every mutation is refused before authentication while server writes are disabled", async () => {
  const f = fixture({ readSecret() { assert.fail("must not read credentials for a refused write"); } });
  const cases = [
    ["ovh_dns_create_record", { fieldType: "A", subDomain: "test", target: "192.0.2.1" }],
    ["ovh_dns_edit_record", { id: 1, ttl: 60 }],
    ["ovh_dns_delete_record", { id: 1 }], ["ovh_dns_refresh", {}],
  ];
  for (const [name, args] of cases) {
    const response = await f.call(name, args);
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /writes are disabled/);
  }
  assert.equal(f.calls.length, 0);
});

test("enabled mutations use only the permitted endpoints and never publish implicitly", async () => {
  const f = fixture({ writes: true, handler: (url, init) =>
    init.method === "POST" && url.endsWith("/record") ? json(record(3)) : new Response(null, { status: 204 }) });
  await f.call("ovh_dns_create_record", { fieldType: "CNAME", subDomain: "ai", target: "example.net.", ttl: 300 });
  await f.call("ovh_dns_edit_record", { id: 3, target: "other.example.net.", ttl: 0 });
  await f.call("ovh_dns_delete_record", { id: 3 });
  assert.deepEqual(f.calls.slice(1).map(c => [c.method, c.url]), [
    ["POST", `${API}/record`], ["PUT", `${API}/record/3`], ["DELETE", `${API}/record/3`],
  ]);
  assert.deepEqual(JSON.parse(f.calls[2].body), { target: "other.example.net.", ttl: 0 });
  const response = await f.call("ovh_dns_refresh");
  assert.equal(f.calls.at(-1).url, `${API}/refresh`);
  assert.equal(f.calls.at(-1).method, "POST");
  assert.deepEqual(response.structuredContent, { zone: "hugotlab.fr", refreshed: true });
});

test("invalid arguments never reach authentication, including zone and URL overrides", async () => {
  const f = fixture({ writes: true });
  for (const args of [{ id: -1 }, { id: 1.5 }, { id: 1, zone: "other.fr" }, { id: 1, url: "https://other.invalid" }]) {
    const response = await f.call("ovh_dns_get_record", args);
    assert.equal(response.isError, true);
  }
  assert.equal(f.calls.length, 0);
});

test("untrusted authentication bodies and network errors cannot disclose secrets", async () => {
  for (const fetchImpl of [
    async () => json({ error: SECRET, access_token: TOKEN }, 401),
    async () => { throw new Error(`failure ${SECRET} ${TOKEN}`); },
    async () => json({ access_token: TOKEN, token_type: "Bearer", expires_in: 0 }),
  ]) {
    const f = fixture({ fetchImpl });
    const response = await f.call("ovh_dns_list_records");
    assert.equal(response.isError, true);
    assert.ok(!JSON.stringify(response).includes(SECRET));
    assert.ok(!JSON.stringify(response).includes(TOKEN));
  }
});

test("401 and ambiguous network failures never replay a write", async () => {
  for (const handler of [() => json({ error: SECRET }, 401), () => { throw new Error(SECRET); }]) {
    const f = fixture({ writes: true, handler });
    const response = await f.call("ovh_dns_create_record", { fieldType: "A", subDomain: "test", target: "192.0.2.1" });
    assert.equal(response.isError, true);
    assert.equal(f.calls.filter(c => c.url === `${API}/record`).length, 1);
    assert.ok(!JSON.stringify(response).includes(SECRET));
  }
});

test("401 invalidates the cached token for a later explicit request", async () => {
  let fail = true;
  const f = fixture({ handler: () => fail ? json({}, 401) : json(record(1)) });
  await f.call("ovh_dns_get_record", { id: 1 });
  fail = false;
  const response = await f.call("ovh_dns_get_record", { id: 1 });
  assert.ok(!response.isError);
  assert.equal(f.calls.filter(c => c.url.endsWith("/token")).length, 2);
});

test("records outside the fixed zone and malformed lists are rejected", async () => {
  const f = fixture({ handler: () => json({ ...record(1), zone: "other.fr" }) });
  assert.equal((await f.call("ovh_dns_get_record", { id: 1 })).isError, true);
  const bad = fixture({ handler: () => json(["../other", 1]) });
  assert.equal((await bad.call("ovh_dns_list_records")).isError, true);
  assert.equal(bad.calls.length, 2);
});

test("secret files must be nonempty protected regular files, never symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovh-dns-test-"));
  const path = join(dir, "secret");
  try {
    await writeFile(path, `${SECRET}\n`, { mode: 0o400 });
    assert.equal(await readClientSecret(path), SECRET);
    await chmod(path, 0o644);
    await assert.rejects(readClientSecret(path), /insufficiently protected/);
    await chmod(path, 0o600);
    await writeFile(path, "");
    await assert.rejects(readClientSecret(path), /insufficiently protected/);
    await writeFile(path, SECRET);
    const link = join(dir, "link");
    await symlink(path, link);
    await assert.rejects(readClientSecret(link), /insufficiently protected/);
    await assert.rejects(readClientSecret(dir), /insufficiently protected/);
    await assert.rejects(readClientSecret(join(dir, "missing")), /insufficiently protected/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("client's write gate also protects direct usage without MCP", async () => {
  const client = new OvhDnsClient({ readSecret: () => assert.fail("unexpected read"),
    fetchImpl: () => assert.fail("unexpected request") });
  await assert.rejects(client.refresh(), /writes are disabled/);
});
