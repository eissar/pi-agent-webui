/**
 * Transport facade — all renderer → backend communication goes through here.
 * Components call these helpers; they never touch the WebSocket directly.
 */
import { createRpcClient, type PiRpc } from "@contract/rpc";
import type { ApiMethod, ApiParams, ApiResult, StreamTopic, Streams } from "@contract/api";
import type { AgentCommand } from "@contract/types";
import { createWebSocketPort, getStoredToken, resolveRpcUrl } from "./ws-transport";

let rpc: PiRpc | null = null;
let connectPromise: Promise<PiRpc> | null = null;

export type ConnectionStatus = "connecting" | "connected" | "disconnected";
export type ConnectionSnapshot = { status: ConnectionStatus; error: string | null; generation: number };
let connectionSnapshot: ConnectionSnapshot = { status: "connecting", error: null, generation: 0 };
const connectionListeners = new Set<() => void>();
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1_000;
let healthCheck: Promise<void> | null = null;

export const getConnectionSnapshot = () => connectionSnapshot;
export function subscribeConnection(listener: () => void): () => void {
  connectionListeners.add(listener);
  return () => connectionListeners.delete(listener);
}
function publishConnection(status: ConnectionStatus, error: string | null = null): void {
  connectionSnapshot = { status, error, generation: connectionSnapshot.generation + (status === "connected" ? 1 : 0) };
  for (const listener of [...connectionListeners]) {
    try {
      listener();
    } catch (cause) {
      console.error("[rpc] connection listener failed:", cause);
    }
  }
}

const PORT_TIMEOUT_MS = 15_000;
const PING_TIMEOUT_MS = 10_000;
export const RPC_CONNECT_TIMEOUT_MS = PORT_TIMEOUT_MS + PING_TIMEOUT_MS + 5_000;
const RECONNECT_MAX_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} (timeout ${ms}ms)`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void ensureRpc().catch((error) => console.error("[rpc] reconnect failed:", error));
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}

function disconnect(client: PiRpc, reason: string): void {
  if (rpc !== client) return; // An old socket must not invalidate its replacement.
  rpc = null;
  client.close();
  publishConnection("disconnected", reason);
  scheduleReconnect();
}

/** Standalone browser mode: connect to the Node backend over WebSocket. */
async function connectOverWebSocket(): Promise<PiRpc> {
  const { port, opened } = createWebSocketPort(resolveRpcUrl(), getStoredToken());
  let client: PiRpc | null = null;
  let closed = false;
  const onClose = () => {
    closed = true;
    port.removeEventListener("close", onClose);
    if (client) disconnect(client, "Connection lost. Reconnecting; an in-flight request may have been processed.");
  };
  port.addEventListener("close", onClose);
  try {
    await withTimeout(opened, PORT_TIMEOUT_MS, "WebSocket connection failed");
    if (closed) throw new Error("WebSocket closed before RPC initialization");
    client = createRpcClient(port as never);
    // Register after the RPC close listener so in-flight requests receive CLOSED.
    port.removeEventListener("close", onClose);
    port.addEventListener("close", onClose);
    await withTimeout(client.callWithTimeout("host.ping", PING_TIMEOUT_MS), PING_TIMEOUT_MS, "host.ping failed");
    if (closed) throw new Error("WebSocket closed during RPC initialization");
    rpc = client;
    reconnectDelay = 1_000;
    publishConnection("connected");
    if (closed || rpc !== client) throw new Error("WebSocket closed during connection setup");
    return client;
  } catch (error) {
    port.removeEventListener("close", onClose);
    if (client) client.close();
    else port.close();
    throw error;
  }
}

export async function ensureRpc(): Promise<PiRpc> {
  if (rpc) return rpc;
  if (connectPromise) return connectPromise;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const attempt = connectOverWebSocket();
  connectPromise = attempt;
  publishConnection("connecting", connectionSnapshot.error);
  try {
    return await attempt;
  } catch (error) {
    publishConnection("disconnected", error instanceof Error ? error.message : String(error));
    scheduleReconnect();
    throw error;
  } finally {
    if (connectPromise === attempt) connectPromise = null;
  }
}

/** Detect half-open connections without replaying any application request. */
export function checkRpcHealth(): Promise<void> {
  if (healthCheck) return healthCheck;
  const client = rpc;
  if (!client) return ensureRpc().then(() => undefined);
  const check = client.callWithTimeout("host.ping", PING_TIMEOUT_MS).then(
    () => undefined,
    (error: unknown) => {
      disconnect(client, `Connection health check failed: ${error instanceof Error ? error.message : String(error)}`);
    },
  );
  healthCheck = check.finally(() => {
    healthCheck = null;
  });
  return healthCheck;
}

if (typeof window !== "undefined") {
  const check = () => {
    void checkRpcHealth().catch((error) => console.error("[rpc] health check failed:", error));
  };
  window.addEventListener("online", check);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") check();
  });
  window.setInterval(() => {
    if (document.visibilityState === "visible") check();
  }, 30_000);
}

export function getRpc(): PiRpc | null {
  return rpc;
}

export async function call<M extends ApiMethod>(
  method: M,
  ...args: ApiParams<M> extends void ? [] | [void] : [ApiParams<M>]
): Promise<ApiResult<M>> {
  const client = await ensureRpc();
  try {
    return await client.call(method, ...(args as never));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "CLOSED") {
      disconnect(client, "Connection lost. Reconnecting; an in-flight request may have been processed.");
    } else if (error && typeof error === "object" && "code" in error && error.code === "TIMEOUT") {
      void checkRpcHealth().catch((cause) => console.error("[rpc] health check failed:", cause));
    }
    throw error;
  }
}

export async function subscribe<T extends StreamTopic>(
  topic: T,
  key: string,
  on: (ev: Streams[T]) => void,
): Promise<() => void> {
  const client = await ensureRpc();
  let active = true;
  let current = client;
  let off: () => void;
  try {
    off = client.subscribe(topic, key, on);
  } catch (error) {
    disconnect(client, `Failed to subscribe to ${topic}; reconnecting.`);
    throw error;
  }
  const removeConnectionListener = subscribeConnection(() => {
    if (!active || connectionSnapshot.status !== "connected" || !rpc || rpc === current) return;
    try {
      const replacement = rpc;
      const previousOff = off;
      off = replacement.subscribe(topic, key, on);
      current = replacement;
      previousOff();
    } catch (error) {
      console.error(`[rpc] failed to restore subscription ${topic}:`, error);
      if (rpc) disconnect(rpc, `Failed to restore ${topic} subscription; reconnecting.`);
    }
  });
  return () => {
    active = false;
    removeConnectionListener();
    off();
  };
}

// ---------------------------------------------------------------------------
// Domain helpers used by Renderer consumers
// ---------------------------------------------------------------------------

export async function listSessions() {
  return call("sessions.list");
}

export async function getSession(
  id: string,
  includeState?: boolean,
  traceId?: string,
  historyWindow?: ApiParams<"sessions.get">["historyWindow"],
) {
  return call("sessions.get", { id, includeState, traceId, historyWindow });
}

export async function getSessionContext(
  id: string,
  leafId?: string,
  historyWindow?: ApiParams<"sessions.context">["historyWindow"],
) {
  return call("sessions.context", { id, leafId, historyWindow });
}

export async function getSessionContextPage(id: string, cursor: string, maxTurns?: number, maxBytes?: number) {
  return call("sessions.contextPage", { id, cursor, maxTurns, maxBytes });
}

export async function getSessionEntryContent(id: string, entryId: string, blockIndex?: number) {
  return call("sessions.entryContent", { id, entryId, blockIndex });
}

export async function newAgent(params: ApiParams<"agent.new">) {
  return call("agent.new", params);
}

/** Open transport entry: Host validates the envelope and dispatches the payload. */
export async function agentCommand(sessionId: string, command: AgentCommand) {
  return call("agent.command", { sessionId, command });
}

export async function agentState(sessionId: string) {
  return call("agent.state", { sessionId });
}

/**
 * Restart Pi in the backend (sessions, settings, models, extensions), then
 * reload the page so the UI reopens the current session against fresh state.
 */
export async function restartPi(): Promise<void> {
  await call("host.restart");
  window.location.reload();
}

export async function getCacheWarmingStatus() {
  return call("settings.getCacheWarming");
}

export async function setCacheWarmingMode(mode: "off" | "streaming" | "idle") {
  return call("settings.setCacheWarming", { mode });
}

export async function listModels(cwd?: string) {
  return call("models.list", cwd ? { cwd } : undefined);
}

export async function refreshModels(cwd: string | undefined, requestId: string) {
  return call("models.refresh", { ...(cwd ? { cwd } : {}), requestId });
}

export async function cancelModelsRefresh(requestId: string) {
  return call("models.refreshCancel", { requestId });
}

export async function getModelPreferences(cwd?: string) {
  return call("models.preferences.get", cwd ? { cwd } : undefined);
}

export async function setModelPreferences(cwd: string | undefined, enabledModels: string[] | null) {
  return call("models.preferences.set", { ...(cwd ? { cwd } : {}), enabledModels });
}

export async function fileIndex(root: string, query?: string) {
  return call("files.index", { root, query });
}

export async function subscribeAgentEvents(sessionId: string, on: (ev: Streams["agent.events"]) => void) {
  return subscribe("agent.events", sessionId, on);
}

export async function subscribeRunning(on: (ev: Streams["agent.running"]) => void) {
  return subscribe("agent.running", "*", on);
}

export async function subscribeSessionsChanged(on: (ev: Streams["sessions.changed"]) => void) {
  return subscribe("sessions.changed", "*", on);
}

export async function subscribeAuthLogin(provider: string, on: (ev: Streams["auth.login"]) => void) {
  return subscribe("auth.login", provider, on);
}
