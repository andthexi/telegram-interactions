# Standalone Deployment

`npm start` runs this service from its repository. Runtime credentials, SQLite location and socket paths are loaded from `telegram-interactions/.env`. Keep its control/event socket values aligned with `JOBSEARCH_INTERACTIONS_SOCKET` and `JOBSEARCH_INTERACTION_EVENTS_SOCKET` in `job-search-reports/.env`. Relative paths resolve from this repository root.

A deployment composition root may supervise exactly one poller. The included unit template does not auto-install or auto-enable itself. Live service start, install and migration remain explicit deployment operations.

See [OPERATIONS.md](../OPERATIONS.md) for socket protocol, recovery and production safety boundaries.
