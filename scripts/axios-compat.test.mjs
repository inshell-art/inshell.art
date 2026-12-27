import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { realpathSync } from "node:fs";
import https from "node:https";
import { createRequire } from "node:module";
import { Readable, Writable } from "node:stream";
import test from "node:test";

// Resolve Axios through its actual wallet SDK consumer, not a direct test-only
// dependency. Never instantiate a wallet, authenticate, or access the network.
const sdkManifest = new URL("../node_modules/.pnpm/node_modules/@coinbase/cdp-sdk/package.json", import.meta.url);
const require = createRequire(realpathSync(sdkManifest));
const axios = require("axios");

test("wallet SDK and Axios retry integration still import", () => {
  assert.equal(typeof require("./").CdpClient, "function");
  assert.equal(typeof require("axios-retry").default, "function");
  assert.equal(axios.VERSION, "1.22.0");
  const retryRequire = createRequire(require.resolve("axios-retry"));
  assert.equal(retryRequire("axios"), axios);
});

test("wallet Axios preserves relative paths and query parameters with a root base URL", () => {
  const client = axios.create({ baseURL: "/", allowAbsoluteUrls: false });
  for (const url of ["v2/x402/discovery/resources", "/v2/x402/discovery/resources"]) {
    assert.equal(client.getUri({ url, params: { limit: 1 } }), "/v2/x402/discovery/resources?limit=1");
  }
});

test("CDP retries a transient GET once on recovery and does not retry a 400", async () => {
  // Use the SDK's own Axios instance and retry policy for a public operation.
  const { configure, getAxiosInstance } = require("./_cjs/openapi-client/cdpApiClient.js");
  const { listX402DiscoveryResources } = require("./");
  configure({ basePath: "https://wallet.invalid" });
  const client = getAxiosInstance();
  const calls = [];
  const result = { items: [] };
  client.defaults.adapter = "fetch";
  client.defaults.env.fetch = async request => {
    calls.push([request.method, request.url, request.headers.has("authorization")]);
    const status = [503, 200, 400][calls.length - 1] ?? 400;
    return Response.json(status === 200 ? result : {}, { status });
  };
  assert.deepEqual(await listX402DiscoveryResources({ limit: 1 }), result);
  assert.equal(calls.length, 2);
  await assert.rejects(listX402DiscoveryResources({ limit: 1 }), { statusCode: 400 });
  const expected = ["GET", "https://wallet.invalid/v2/x402/discovery/resources?limit=1", false];
  assert.deepEqual(calls, [expected, expected, expected]);
});

test("wallet Axios resolves the reviewed Node redirect transport without making a request", () => {
  const transportRequire = createRequire(require.resolve("axios/package.json"));
  assert.equal(transportRequire("follow-redirects/package.json").version, "1.16.2");
  const transport = transportRequire("follow-redirects");
  assert.equal(typeof transport.http.request, "function");
  assert.equal(typeof transport.https.request, "function");
});

test("wallet Axios follows a relative HTTPS redirect using the real Node adapter", async t => {
  // Stub only the socket-facing request, leaving follow-redirects in the path.
  const calls = [];
  t.mock.method(https, "request", ({ method, hostname, path }, respond) => {
    calls.push([method, hostname, path]);
    const req = new Writable();
    req.getHeader = name => name === "host" ? hostname : undefined;
    req.once("finish", () => {
      const redirect = path === "/start";
      const res = Readable.from(redirect ? [] : [Buffer.from('{"ok":true}')]);
      res.req = req;
      res.statusCode = redirect ? 302 : 200;
      res.headers = redirect ? { location: "/final" } : {};
      respond(res);
    });
    return req;
  });
  const response = await axios.get("https://wallet.invalid/start", { adapter: "http", proxy: false });
  assert.deepEqual(calls, [["GET", "wallet.invalid", "/start"], ["GET", "wallet.invalid", "/final"]]);
  assert.deepEqual(response.data, { ok: true });
});

test("wallet Axios fetch preserves interceptors, releases its abort listener and respects cancellation", async () => {
  const controller = new AbortController();
  const calls = [];
  const client = axios.create({
    baseURL: "https://wallet.invalid",
    adapter: "fetch",
    env: { fetch: async (request) => {
      assert.ok(request instanceof Request);
      assert.ok(getEventListeners(controller.signal, "abort").length > 0);
      calls.push({ url: request.url, method: request.method, body: await request.text(), header: request.headers.get("x-test") });
      return Response.json({ ok: true });
    } },
  });
  client.interceptors.request.use(config => {
    config.headers.set("x-test", "local-fixture");
    return config;
  });
  client.interceptors.response.use(response => ({ ...response, data: { ...response.data, intercepted: true } }));
  const response = await client.post("/smoke", { hello: "world" }, { signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  controller.abort();
  await assert.rejects(client.get("/cancelled", { signal: controller.signal }), { code: "ERR_CANCELED" });
  assert.deepEqual(response.data, { ok: true, intercepted: true });
  assert.deepEqual(calls, [{ url: "https://wallet.invalid/smoke", method: "POST", body: '{"hello":"world"}', header: "local-fixture" }]);
});
