# Standalone Deployment

`npm start` runs this service from its repository. Runtime credentials, SQLite location and the
single owner-only control socket path are loaded from `telegram-interactions/.env`. The socket
supports submit, lookup, poll-results, ack-result, and heartbeat; results are polled and acknowledged
by the consuming workflow after its durable commit. Relative paths resolve from this repository root.

The standalone runtime owns one Telegram poller and a serialized delivery pump. A deployment unit
does not auto-install or auto-enable itself. Live service start, install, and migration remain
explicit deployment operations.

See [OPERATIONS.md](../OPERATIONS.md) for socket protocol, delivery uncertainty, receipt recovery,
and production safety boundaries.
