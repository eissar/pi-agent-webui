import { useEffect, useRef, useState } from "react";
import { getConnectionSnapshot, listSessions, RPC_CONNECT_TIMEOUT_MS, subscribeConnection, subscribeSessionsChanged } from "@/lib/api-client";
import { SessionListStore } from "@/lib/session-list-store";
import { connectTimedEventStream, EventStreamConnectionManager } from "@/lib/event-stream-connection";

/** One connection and one list loader for sidebar, deep links and session hydration. */
export function useSessionList(): SessionListStore {
  const [store] = useState(() => new SessionListStore(listSessions));
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const [connection] = useState(() => new EventStreamConnectionManager(unsubscribeRef));
  useEffect(() => {
    const lifetime = new AbortController();
    const release = store.activate();
    let installed = false;
    let connecting = false;
    const connect = () => {
      if (connecting || installed || lifetime.signal.aborted) return;
      connecting = true;
      void connectTimedEventStream({
        manager: connection,
        signal: lifetime.signal,
        subscribe: subscribeSessionsChanged,
        onEvent: store.applyChange,
        timeoutMs: RPC_CONNECT_TIMEOUT_MS,
      }).then((result) => {
        connecting = false;
        if (lifetime.signal.aborted) return;
        installed = result.status === "connected";
        store.setLive(installed && getConnectionSnapshot().status === "connected");
        if (!installed) console.error("[session-list] subscription failed:", result.status);
        // Read after installation so changes cannot fall into a gap.
        store.invalidate();
      });
    };
    const unsubscribeConnection = subscribeConnection(() => {
      const connected = getConnectionSnapshot().status === "connected";
      store.setLive(connected && installed);
      if (connected) {
        connect();
        store.invalidate();
      }
    });
    connect();
    return () => {
      lifetime.abort();
      unsubscribeConnection();
      connection.invalidate();
      release();
    };
  }, [connection, store]);
  return store;
}
