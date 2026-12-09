import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const root = fileURLToPath(new URL("../", import.meta.url));
const thoughtRequire = createRequire(join(root, "apps/thought/package.json"));
const ethereumRequire = createRequire(join(root, "packages/ethereum/package.json"));
const ethers = thoughtRequire("ethers");
const ethersRequire = createRequire(thoughtRequire.resolve("ethers"));
const Ws8 = ethersRequire("ws");
const store = join(root, "node_modules/.pnpm");
const connectionDirs = readdirSync(store).filter(name => name.startsWith("@walletconnect+jsonrpc-ws-connection@1.0.16_"));
assert.equal(connectionDirs.length, 1, "Review WalletConnect package topology before changing this test");
const connectionRoot = join(store, connectionDirs[0], "node_modules/@walletconnect/jsonrpc-ws-connection");
const connectionRequire = createRequire(join(connectionRoot, "package.json"));
const Ws7 = connectionRequire("ws");
const providerDir = join(store, "@walletconnect+jsonrpc-provider@1.0.14/node_modules/@walletconnect/jsonrpc-provider");
const providerRequire = createRequire(join(providerDir, "package.json"));
const unicodeVersion = "local-compatible-" + "✓".repeat(100);

// Finite, harmless JSON-RPC messages. No relay, wallet, chain or exploit traffic.
function reply(request) {
  const results = { eth_chainId: "0xaa36a7", eth_blockNumber: "0x2a", eth_getBalance: "0x7", web3_clientVersion: unicodeVersion };
  assert(Object.hasOwn(results, request.method), `Unexpected local method: ${request.method}`);
  return { jsonrpc: "2.0", id: request.id, result: results[request.method] };
}
async function loopback(t) {
  const methods = [];
  const server = createServer((request, response) => {
    assert.equal(request.socket.remoteAddress, "127.0.0.1");
    let body = "";
    request.on("data", chunk => { body += chunk; assert(body.length < 4096); });
    request.on("end", () => {
      const input = JSON.parse(body);
      const answer = value => { methods.push(value.method); return reply(value); };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(Array.isArray(input) ? input.map(answer) : answer(input)));
    });
  });
  const sockets = new Ws8.WebSocketServer({ server });
  sockets.on("connection", socket => socket.on("message", body => {
    const request = JSON.parse(body.toString());
    methods.push(request.method);
    socket.send(JSON.stringify(reply(request)));
  }));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
  t.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise(resolve => sockets.close(resolve));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  return { http: `http://127.0.0.1:${address.port}`, ws: `ws://127.0.0.1:${address.port}`, methods };
}

test("the entire active lock resolves only patched ws 7.5.14 and 8.23.1", () => {
  const lock = load(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"));
  for (const section of ["packages", "snapshots"]) {
    const versions = new Set(Object.keys(lock[section]).filter(key => key.startsWith("ws@")).map(key => key.split("(")[0]));
    assert.deepEqual([...versions].sort(), ["ws@7.5.14", "ws@8.23.1"]);
  }
  assert.equal(connectionRequire("ws/package.json").version, "7.5.14");
  assert.equal(ethersRequire("ws/package.json").version, "8.23.1");
  assert.equal(ethereumRequire("viem/package.json").version, "2.58.10");
});

test("actual WalletConnect JSON-RPC connection uses patched ws 7.5.14 on its Node fallback", { timeout: 8000 }, async t => {
  const rpc = await loopback(t);
  // Node 22 has a native WebSocket. Remove it only in this test process to
  // exercise the dependency fallback, not mistake the native socket for ws 7.
  const native = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  delete globalThis.WebSocket;
  t.after(() => { if (native) Object.defineProperty(globalThis, "WebSocket", native); });
  const { WsConnection } = connectionRequire(connectionRoot);
  const { JsonRpcProvider } = providerRequire(providerDir);
  const connection = new WsConnection(rpc.ws);
  const provider = new JsonRpcProvider(connection);
  try {
    assert.equal(await provider.request({ method: "eth_chainId" }), "0xaa36a7");
    assert(connection.socket instanceof Ws7, "Actual connection must instantiate patched ws 7, not a mock/native socket");
    assert.equal(await provider.request({ method: "web3_clientVersion" }), unicodeVersion);
    const closed = once(connection.socket, "close");
    await provider.disconnect();
    await closed;
    assert.equal(connection.connected, false);
    assert.deepEqual(rpc.methods, ["eth_chainId", "web3_clientVersion"]);
  } finally {
    if (connection.connected) await provider.disconnect();
  }
});

test("ethers 6.17.0 WebSocketProvider runs normal JSON-RPC on patched ws 8.23.1", { timeout: 8000 }, async t => {
  const rpc = await loopback(t);
  assert.equal(ethers.version, "6.17.0");
  const provider = new ethers.WebSocketProvider(rpc.ws, { name: "local", chainId: 11155111 }, { staticNetwork: true });
  try {
    assert(provider.websocket instanceof Ws8, "ethers must load its targeted patched ws dependency");
    assert.equal(await provider.getBlockNumber(), 42);
    assert.equal(await provider.getBalance("0x1111111111111111111111111111111111111111"), 7n);
    assert.equal((await provider.getNetwork()).chainId, 11155111n);
  } finally {
    await provider.destroy();
  }
});

test("ethers and viem retain ordinary local HTTP/RPC behavior", { timeout: 8000 }, async t => {
  const rpc = await loopback(t);
  const provider = new ethers.JsonRpcProvider(rpc.http, { name: "local", chainId: 11155111 }, { staticNetwork: true, batchMaxCount: 1 });
  const viem = ethereumRequire("viem");
  try {
    assert.equal(await provider.getBlockNumber(), 42);
    const client = viem.createPublicClient({ transport: viem.http(rpc.http, { retryCount: 0 }) });
    assert.equal(await client.getBlockNumber(), 42n);
    assert.equal(await client.getBalance({ address: "0x1111111111111111111111111111111111111111" }), 7n);
  } finally {
    provider.destroy();
  }
});

test("viem retains the injected EIP-1193 request path without a wallet or network", async () => {
  const viem = ethereumRequire("viem");
  const methods = [];
  const address = "0x1111111111111111111111111111111111111111";
  const injected = { request: async ({ method }) => {
    methods.push(method);
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [address];
    if (method === "eth_chainId") return "0xaa36a7";
    throw new Error(`Unexpected injected request: ${method}`);
  } };
  const client = viem.createWalletClient({ transport: viem.custom(injected, { retryCount: 0 }) });
  assert.deepEqual(await client.requestAddresses(), [address]);
  assert.equal(await client.getChainId(), 11155111);
  assert.deepEqual(await client.getAddresses(), [address]);
  assert.deepEqual(methods, ["eth_requestAccounts", "eth_chainId", "eth_accounts"]);
});

test("viem 2.58.10 WebSocket transport uses its actual patched isows peer", { timeout: 8000 }, async t => {
  const rpc = await loopback(t);
  const native = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  delete globalThis.WebSocket;
  t.after(() => { if (native) Object.defineProperty(globalThis, "WebSocket", native); });
  const viem = ethereumRequire("viem");
  const viemRequire = createRequire(ethereumRequire.resolve("viem"));
  const isowsRequire = createRequire(viemRequire.resolve("isows"));
  assert.equal(isowsRequire("ws/package.json").version, "8.23.1");
  const client = viem.createPublicClient({ transport: viem.webSocket(rpc.ws, { keepAlive: false, reconnect: false, retryCount: 0 }) });
  try {
    assert.equal(await client.getBlockNumber(), 42n);
    const socket = (await client.transport.getRpcClient()).socket;
    assert(socket instanceof isowsRequire("ws"), "Actual isows fallback must instantiate patched ws 8");
  } finally {
    (await client.transport.getRpcClient()).close();
  }
});
