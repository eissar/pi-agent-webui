# Pi Agent WebUI

A standalone browser interface and Node.js backend for the [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent), extracted from [pi-desktop](https://github.com/DLYZZT/pi-desktop) without Electron dependencies.

## Architecture

- **Frontend (`src/renderer/`)**: React 19 + Tailwind CSS + Vite SPA, served in the browser.
- **Backend (`server/` + `src/agent-host/`)**: Node.js HTTP/WebSocket server that hosts the full Pi agent runtime, manages sessions, runs tools, and executes commands over `@contract/rpc`.
- **Contract (`src/contract/`, `src/shared/`)**: Shared TypeScript types and bidirectional RPC definitions.

In browser mode, `window.piBridge` is polyfilled to bridge renderer RPC calls across a WebSocket to the standalone Node.js backend.

## Quick Start

### 1. Install dependencies

```bash
npm install
```

### 2. Build and run

```bash
npm run serve
```

This builds the server (`out/server/`) and the UI (`out/renderer/`), then starts **one Node
process** on `http://0.0.0.0:5173` that serves the UI and the `/rpc` WebSocket on the same port.
The UI is static files sent to your browser; there is no separate renderer or dev server.

- Code change: Ctrl-C, then `npm run serve` again.
- Change in `~/.pi/agent` (settings, scoped models, extensions, skills): Settings → General →
  **Restart Pi**, no process restart needed.
- Build without starting: `npm run build`. Start an existing build with custom bind:
  `PI_WEBUI_HOST=127.0.0.1 PI_WEBUI_PORT=7860 npm start`.

_Note on remote access:_ The server does **not** authenticate connections. When bound to a non-loopback address (e.g. `0.0.0.0`) anyone who can reach the port gets a full Pi agent (shell, file edits, stored provider credentials). The `Remote mode: token authentication enforced` log line and the renderer's `?token=` parameter are not backed by a server-side check. Bind only on trusted networks, or prefer loopback plus an SSH tunnel (`ssh -L 7860:127.0.0.1:7860 host`).

### Restarting Pi without restarting the server

Settings → General → **Restart Pi** reloads Pi in-process. It aborts running turns, disposes every
live agent session, and reloads the shared model runtime. Each session is rebuilt from its JSONL
file on next use, so edits to `~/.pi/agent/settings.json` (scoped models, default tools),
`models.json`, extensions, skills, and prompts take effect. Session history is kept; the server
process and WebSocket connections stay up, and the page reloads when the restart finishes.

The same operation is available over RPC as `host.restart` (no params, returns `{ ok: true }`).

Why this is needed: each live session holds its own in-memory `SettingsManager` and resource
loader. They do not watch the files on disk, so external edits stay invisible to an open session
until it is rebuilt. (`models.list` builds fresh services per call and already reads the current
file.) Changes to the server's own code still need a rebuild and process restart.

## Testing

```bash
# Integration test for standalone server & RPC over WebSocket
node scripts/test-standalone-server.mjs

# Typecheck both frontend and backend
npm run typecheck
```

## Features Supported & Unsupported

- ✅ **Supported**: Real Pi coding agent sessions, prompting, tool execution, session history, model configuration, workspace/file explorer, skill discovery, plugins.
- ❌ **Unsupported / Disabled**: Electron native menus, native OS window decorations.
