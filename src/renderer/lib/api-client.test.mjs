import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { importTestBundle } from "#test-bundle";

// Real RPC and transport, with a controllable browser WebSocket.
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  static respondToPing = true;
  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.listeners = new Map();
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type, listener, options) {
    const listeners = this.listeners.get(type) ?? [];
    if (options?.once) {
      const once = (event) => { this.removeEventListener(type, once); listener(event); };
      listeners.push(once);
    } else listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== listener));
  }
  emit(type, event = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  open() { this.readyState = FakeWebSocket.OPEN; this.emit("open"); }
  send(payload) {
    const message = JSON.parse(payload);
    this.sent.push(message);
    if (FakeWebSocket.respondToPing && message.kind === "request" && message.method === "host.ping") {
      Promise.resolve().then(() => this.emit("message", { data: JSON.stringify({ kind: "response", id: message.id, ok: true, result: { ok: true, ts: 1 } }) }));
    }
  }
  close() { this.readyState = FakeWebSocket.CLOSED; this.emit("close"); }
}

const original = new Map(["window", "document", "localStorage", "WebSocket"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
globalThis.WebSocket = FakeWebSocket;
globalThis.window = { location: { search: "", protocol: "http:", host: "example.test" }, addEventListener() {}, setInterval() {} };
globalThis.document = { visibilityState: "visible", addEventListener() {} };
globalThis.localStorage = { getItem() { return null; } };

const api = await importTestBundle("api-client-lifecycle", {
  stdin: { contents: 'export * from "./api-client.ts";', resolveDir: import.meta.dirname, loader: "ts" },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  define: { "import.meta.env.VITE_RPC_URL": "undefined" },
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("closed sockets fail requests, reconnect, restore subscriptions, and ignore stale closes", async (t) => {
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  // A failed handshake must close its socket and never become the cached client.
  const failedAttempt = api.ensureRpc();
  const failed = FakeWebSocket.instances.at(-1);
  failed.close();
  await assert.rejects(failedAttempt, /closed before opening/);
  assert.equal(api.getRpc(), null);
  const states = [];
  const offState = api.subscribeConnection(() => states.push(api.getConnectionSnapshot().status));
  const connect = api.ensureRpc();
  await tick();
  const first = FakeWebSocket.instances.at(-1);
  first.open();
  await connect;
  assert.equal(api.getConnectionSnapshot().status, "connected");

  const received = [];
  const unsubscribe = await api.subscribe("agent.running", "*", (event) => received.push(event));
  const pending = api.call("sessions.list");
  await tick();
  first.close();
  await assert.rejects(pending, (error) => error.code === "CLOSED" && /may have been processed/.test(error.message));
  assert.equal(api.getConnectionSnapshot().status, "disconnected");

  const reconnect = api.ensureRpc();
  await tick();
  const second = FakeWebSocket.instances.at(-1);
  assert.notEqual(second, first);
  second.open();
  await reconnect;
  assert.equal(second.sent.filter((message) => message.kind === "subscribe").length, 1);
  assert.equal(second.sent.filter((message) => message.method === "sessions.list").length, 0, "commands are never replayed");
  second.emit("message", { data: JSON.stringify({ kind: "event", topic: "agent.running", key: "*", data: { sessionIds: ["s"] } }) });
  assert.deepEqual(received, [{ sessionIds: ["s"] }]);
  first.emit("close");
  assert.equal(api.getConnectionSnapshot().status, "connected");
  unsubscribe();
  assert.equal(second.sent.filter((message) => message.kind === "unsubscribe").length, 1);
  offState();
  assert.ok(states.includes("disconnected"));

  // A half-open socket is detected by the visibility/periodic health check.
  const realSetTimeout = globalThis.setTimeout;
  FakeWebSocket.respondToPing = false;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 10_000 ? 1 : ms, ...args);
  try {
    await api.checkRpcHealth();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    FakeWebSocket.respondToPing = true;
  }
  assert.equal(api.getConnectionSnapshot().status, "disconnected");
  assert.equal(second.readyState, FakeWebSocket.CLOSED);
  const thirdAttempt = api.ensureRpc();
  const third = FakeWebSocket.instances.at(-1);
  third.open();
  await thirdAttempt;
  assert.equal(api.getConnectionSnapshot().status, "connected");
});
