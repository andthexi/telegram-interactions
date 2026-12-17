# Telegram Interaction Service

A local Node.js 22 / TypeScript service core for bounded Telegram decisions. It owns a central
SQLite database, exposes a newline-delimited JSON API on one owner-only Unix socket, renders six
typed interaction kinds, validates Telegram callback/reply bindings, and stores typed results for
workflow clients to poll and acknowledge. It never invokes an LLM or interprets workflow semantics.

> **Safety boundary:** this repository contains a standalone composition root and runtime wiring, but no production bot token, live poller deployment, systemd unit, production path discovery, or automatic migration. `src/application.ts` is the injectable fixture-safe composition seam; `src/main.ts` only loads configuration and constructs the real bot when directly executed. Tests use temporary files and fake transports. `GrammyTransport` is an injected adapter only; constructing it does not contact Telegram.

## Requirements and verification

- Node.js 22 or newer
- npm 10 or newer

```bash
cd /path/to/telegram-interactions
npm install
npm run typecheck
npm run lint
npm test
# or all gates after installation
npm run check
```

Start the service with `npm start`. Node loads `.env` when it exists via
`--env-file-if-exists=.env`. The app rejects missing settings, so supply the repo-owned
`.env` or explicitly provide the required values in the process environment.

`node --import tsx ./src/main.ts` or compiled `node dist/main.js` constructs and runs the live grammY
bot only as the executable entry point; `createInteractionApplication` is the injectable composition
root used in tests. No Hermes installation or profile is needed.

## Architecture

```text
trusted local workflow
        |
        | NDJSON, mode-0600 Unix socket
        v
UnixSocketServer -> InteractionService -> InteractionStore -> SQLite
                           |                    ^
                           v                    |
                    schema validation     ResultLifecycle
                                                ^
                                                |
Telegram update adapter -> ResultLifecycle <- TelegramDelivery -> TelegramTransport
```

Only the service process receives a writable `InteractionStore`. Local clients submit and look up
interactions, then poll results and acknowledge them after their own durable commit. Telegram callbacks
and replies create results through `ResultLifecycle`; the same process serializes delivery work and
owns the essential Telegram poller. An unexpected poller exit or failure is fatal to application
lifetime; the executable main path exits nonzero after cleanup.

## Modules

| Path | Responsibility |
| --- | --- |
| `src/schemas.ts` | Strict Zod validation for the six supported kinds and reply text. |
| `src/config.ts` | Required settings and bounded delivery interval. |
| `src/socket-paths.ts` | Per-repository resolution of required relative/absolute database and control socket paths. |
| `src/store.ts` | Single-writer SQLite schema, transactions, idempotency, bindings, exactly-once results, health, explicit cleanup APIs. |
| `src/service.ts` | Deterministic `submit`, `lookup`, `poll-results`, `ack-result`, and `heartbeat` dispatcher. |
| `src/socket-api.ts` | Bounded NDJSON server with owner-only socket permissions. |
| `src/telegram.ts` | Renderer, opaque actions, bounded delivery attempts, receipt persistence, fakeable transport, and grammY adapter. |
| `src/lifecycle.ts` | Callback identity/context checks, wizard progression, direct-reply validation, result creation. |
| `src/runtime.ts` | One control socket, serialized delivery pump, callback/reply handlers, and poller lifetime. |
| `src/inventory.ts` | Explicit-path, non-overwriting, content-minimizing snapshot inventory scaffolding. |
| `tests/` | Temporary SQLite/socket fixtures and fake transports; no credentials or network. |

## Core invariants

1. An idempotency key is unique inside one namespace/workflow. Identical content returns the
   original interaction; different content produces `idempotency_conflict`.
2. Callback data contains only random opaque tokens (at most Telegram's 64-byte limit).
3. Successful delivery persists message/chat/topic and callback bindings in one transaction.
4. A callback must match the active token, immutable revision, allowed user, chat, and topic.
5. Reply text must directly reply to the stored card message and satisfy the bounded schema.
6. The `results.interaction_id` uniqueness constraint plus transactional state changes creates at
   most one result. A stale/replayed Telegram action cannot create another.
7. Workflows poll only their namespace/workflow and acknowledge by interaction ID plus revision.
8. A service acknowledgement means the interaction was accepted by the service; it does not mean
   Telegram delivery or a human response has happened. A `notice` has no callback result.

Submit callers may omit `destination` and `allowedUserId`; the service resolves those fields from
its fixed `.env` defaults. Explicit request values remain supported as overrides for compatibility.

## Supported interaction kinds

`notice`, `notification`, `single_enum`, `multi_enum_object`, `reply_text`, and
`choice_with_optional_reply`. `notice` is presented without response controls. Other kinds use
bounded callback choices and/or validated direct replies; the service stores the resulting typed value.

## Multi-field packet bound

`multi_enum_object` packets support at most **8 fields**. This is an application-level safety
bound for keeping Telegram wizards bounded, reviewable, and predictable; it is not a Telegram API
limit. A decision containing more than 8 fields must be split into multiple related immutable
packets, each with its own packet identity, interaction, and result lifecycle.

## Delivery and result recovery

The sender admits and serializes work through the runtime pump. Each send has at most three bounded
attempts. A definite exhausted failure is recorded as failed. An ambiguous send is held as
`delivery_uncertain`; do not resend uncertain work automatically because the original message may
already exist. A confirmed Telegram receipt that could not be persisted is retained in-process and
may be persisted on a later pump pass without sending again. This receipt recovery is process-local,
not a durable or restart recovery mechanism.

Use `/pending` (or `/pending@botname`) in the destination chat/topic to request a scoped check and
replacement of eligible unanswered response cards. It does not create new interactions or results.
An acknowledgement notice is best-effort presentation, not evidence of a human result.

Clients poll `poll-results` on the control socket. Polling is at-least-once until acknowledged. A
client must durably commit its workflow result and wake marker before calling `ack-result`; otherwise
it can lose its own retry signal.

See [OPERATIONS.md](OPERATIONS.md) for the protocol and recovery contract, and
[migration/README.md](migration/README.md) for the inventory safety boundary.
