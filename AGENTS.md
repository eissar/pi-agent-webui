# Live WebUI operations

Run with `npm run serve`: it builds the server and UI and starts one Node process that serves the UI and `/rpc` on the same port. See `README.md`. Host-specific setups are documented separately (for example `Client.md`).

To pick up changes to `~/.pi/agent` (settings, scoped models, extensions, skills, prompts) without a process restart, use Settings → General → **Restart Pi** or the `host.restart` RPC. It disposes all live agent sessions (aborting running turns) and keeps the server up. A process restart is only needed for backend or UI code changes.

Test experimental backends on a separate port (for example 7891); do not displace the live backend. Coordinate any necessary live restart with the user and verify both HTTP health and the `/rpc` WebSocket afterward.
