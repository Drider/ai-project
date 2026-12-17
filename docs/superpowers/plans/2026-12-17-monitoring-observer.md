# Service Monitoring and Observer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add resource-bounded service and LLM monitoring with a Telegram observer that answers metric questions, sends a daily report, and alerts on configured thresholds.

**Architecture:** Instrument all model and tool operations into a durable local outbox and an authenticated Monitoring API backed by a dedicated SQLite journal. Add Prometheus and provisioned Grafana for aggregate metrics and host health; run the observer in a separate process that reads protected APIs, checks thresholds without an LLM, and communicates through owner-restricted Telegram long polling.

**Tech Stack:** Existing TypeScript/Node/Hono/AI SDK/SQLite/pnpm monorepo; Docker Compose; Prometheus; Grafana OSS; Telegram Bot API long polling.

**Spec:** [2026-12-17-monitoring-observer-design.md](../specs/2026-12-17-monitoring-observer-design.md)

## Global Constraints

- VPS: 2 CPU cores, 4 GiB RAM, 40 GB NVMe.
- Daily report: 10:00 `Europe/Moscow`; cover previous Moscow calendar day.
- Daily budget alert: 500 RUB, including observer calls; alerting does not disable the service.
- Error alerts: 3 failed logical model calls in a row, or error share ≥10% in 5 minutes with at least 20 completed logical calls.
- Text capture defaults to off, requires fresh confirmation from Monitoring API, and fails closed if settings cannot be read.
- Token, authorization, cookie, image binary, and raw provider body are never captured.
- Summary totals and exact top-request lists come from the deduplicated SQLite journal; Prometheus stores bounded-label aggregates only.
- Observer LLM receives read-only metric tools and cannot update settings or issue arbitrary SQL, PromQL, URLs, or shell commands.
- Bootstrap values initialize settings only once; redeploy preserves user settings and all persistent volumes.

## Review Focus

- Provider omits cost or returns unexpected usage: preserve `unknown`, report incompleteness, and avoid treating it as zero (Task 2).
- Provider returns a non-success status after processing a request: record the attempt and any available cost exactly once (Task 2).
- Monitoring API is unavailable during model use or Telegram polling: service responses stay independent of telemetry, outbox survives restart, and capture remains off without fresh settings (Tasks 2, 4).
- Malformed, stale, unauthorized, duplicated, or oversized Telegram updates: reject safely without model/API work or settings changes (Task 4).
- Restart, Moscow midnight, DST changes, and delayed Telegram acknowledgement: no lost scheduled period or alert state; bound duplicate delivery (Task 5).

---

### Task 1: Provider usage probe and shared telemetry contract

**Files:**
- Create: `apps/api/src/telemetry/event.ts`
- Create: `apps/api/src/telemetry/event.test.ts`
- Create: `apps/api/src/telemetry/pricing.ts`
- Create: `apps/api/src/telemetry/pricing.test.ts`
- Modify: `apps/api/src/testing.ts`

**Interfaces:**
- Produce `TelemetryEvent`, `ModelAttempt`, `ToolEvent`, `CostValue`, and bounded enums for source, operation, status, and cost quality.
- `calculateEstimatedCost(input: PricingSnapshot, usage: TokenUsage): CostValue | null` uses decimal-safe integer micro-rubles.
- Chat usage may carry provider-specific `usage.cost_rub`; embedding support must be verified separately.

- [ ] Inspect the installed AI SDK response metadata path and write a synthetic provider probe for chat and embeddings that reports only model, token counts, cost field presence, and field shape.
- [ ] Run the probe against a non-production credential/configuration without printing secrets or prompts; document actual response field support in the spec/runbook.
- [ ] Add contract tests for optional token counts, `cost_rub`, unknown cost, estimated cost rounding, and invalid/negative provider values.
- [ ] Implement the shared typed event contract and immutable pricing snapshot representation.
- [ ] Run `pnpm --filter @gde/api test -- src/telemetry/event.test.ts src/telemetry/pricing.test.ts` and `pnpm --filter @gde/api typecheck`.

### Task 2: Durable telemetry, monitoring API, and instrumentation

**Files:**
- Create: `apps/api/src/telemetry/outbox.ts` and `outbox.test.ts`
- Create: `apps/api/src/telemetry/provider-observer.ts` and tests
- Create: `apps/observer/src/monitoring-api.ts`, `journal.ts`, `settings.ts`, and tests
- Modify: `apps/api/src/db.ts`, `apps/api/src/env.ts`, `apps/api/src/server.ts`
- Modify: `apps/api/src/llm/assistant-model.ts`, `ask.ts`, `recognize.ts`, `embeddings.ts`, `models.ts`
- Modify: `apps/api/src/assistant/runner.ts` only at model/tool boundaries, preserving any existing working-tree edits
- Modify: relevant API tests and fixtures

**Interfaces:**
- `TelemetrySink.record(event: TelemetryEvent): void` writes sanitized events to an idempotent SQLite outbox.
- `TelemetryTransport.flush(signal: AbortSignal): Promise<number>` delivers batches with backoff and stable event IDs.
- Monitoring API exposes `POST /internal/events`, `GET /internal/summary`, `GET /internal/requests`, `GET /internal/traces/:id`, `GET /internal/health`, `GET /internal/settings/collection`, and authorized settings GET/PUT.
- `capture_content` defaults false; SQLite journal migrations and retention are independent from application inventory DB.

- [ ] Test idempotent ingest/upsert by attempt ID, ordering, interrupted starts, tool outcomes, and outbox recovery after restart.
- [ ] Test API authentication scopes: producer ingest, agent read-only, settings writer; reject oversized/malformed payloads and unbounded query periods.
- [ ] Test content allowlist with capture disabled, enabled, stale configuration, settings API unavailable, and secret/image/oversize payloads.
- [ ] Implement Monitoring API schema/migrations, bounded retention, indexed summary/top query access, and settings source of truth.
- [ ] Implement API-side producer outbox transport with bounded storage, idempotent retries, queue/drop/lag metrics, and non-blocking request behavior.
- [ ] Instrument every chat, vision, assistant, and embedding call with trace/logical-call/attempt IDs, duration, provider usage/cost quality, and errors without changing retry policy.
- [ ] Instrument proposed/executed/skipped/error tool calls and correlate multiple model steps and background embedding jobs under one trace.
- [ ] Verify unknown cost is distinct from zero and that network retries cannot double count logical calls or spend.
- [ ] Run targeted API tests and typecheck.

### Task 3: Prometheus/Grafana Compose deployment and dashboards

**Files:**
- Create: `deploy/monitoring/prometheus.yml`, alert rules, Grafana datasource provisioning, dashboard provisioning, dashboard JSON
- Modify: `deploy/compose.yml`, `deploy/deploy.sh`, `deploy/bootstrap-vps.sh`, `deploy/bootstrap-vps-remote.sh`, `deploy/Caddyfile`, `.env.example`, deploy tests and CI workflow
- Modify: `apps/api/src/app.ts` for metrics endpoint with appropriate network/auth boundary

**Interfaces:**
- API and Monitoring API expose `/metrics` on internal network only.
- Prometheus scrapes bounded-cardinality application and node-exporter metrics, retains 15 days and targets 1 GiB blocks.
- Grafana datasource UID `prometheus` and dashboards provision from repo config.

- [ ] Test compose rendering, absence of host-published Prometheus/Monitoring API ports, named persistent volumes, container limits, and Caddy Grafana subpath/auth configuration.
- [ ] Implement Prometheus scrape and retention config plus bounded application metrics for HTTP, model calls, tools, outbox, observer health, and host health.
- [ ] Add node-exporter with read-only resource mounts and no Docker socket.
- [ ] Provision Grafana datasource and dashboards for service/VPS health, model usage/cost/errors/latency, tools/retries, and collection health.
- [ ] Extend deploy/bootstrap flow and CI smoke to start and health-check monitoring services, preserve data, and avoid `down -v`.
- [ ] Verify Caddy HTTPS `/monitoring/`, Grafana authentication, datasource health, dashboards, and internal-only metrics/API routes in the container smoke.

### Task 4: Telegram observer and settings

**Files:**
- Create: `apps/observer/src/telegram.ts`, `bot.ts`, `agent.ts`, `tools.ts`, `state.ts` and tests
- Create: `apps/observer/src/server.ts` and `apps/observer/Dockerfile`
- Modify: `apps/observer/package.json`, root workspace lockfile, `deploy/compose.yml`, `.env.example`, deployment docs

**Interfaces:**
- Owner allowlist uses explicit Telegram `user_id` and private `chat_id`; updates use long polling.
- Commands `/start`, `/help`, `/status`, `/report`, `/settings`; normal text uses observer LLM and fixed read-only tools.
- Settings change only through deterministic validated Telegram callbacks and a scoped Monitoring API credential.
- Observer tracks its own model usage as `source=observer`.

- [ ] Test owner authorization before any metric read, LLM call, settings write, or callback action; reject groups/unknown users by default.
- [ ] Test `/settings` values and ranges, confirmation for enabling text capture, persistence across restart, and preservation across deployment.
- [ ] Test question tool bounds, source citations/period freshness, no arbitrary SQL/PromQL, LLM timeout, and deterministic numeric fallback.
- [ ] Implement Telegram polling, update offsets, rate-limit handling, message chunking, and protected token/config loading.
- [ ] Implement summary/question flows using actual HTTP Monitoring API and Prometheus APIs; annotate period, Moscow timezone, freshness, and coverage.
- [ ] Implement persistent settings and observer state with separate read/write credentials; ensure LLM can only access read tools.
- [ ] Verify Telegram bot process can run while application API is stopped and reports API/ingest unavailability honestly.

### Task 5: Schedule, alerts, and delivery state

**Files:**
- Create: `apps/observer/src/scheduler.ts`, `alerts.ts`, and tests
- Modify: observer state schema, Telegram bot, Compose/deployment env/docs

**Interfaces:**
- Scheduler computes calendar boundaries with IANA timezone `Europe/Moscow`; daily report at 10:00 covers prior Moscow day.
- Alert evaluator consumes logical model calls and cost quality from Monitoring API, checks every 30 seconds, and persists incident keys/state.
- Defaults: budget 500 RUB/day; 3 consecutive failed logical calls; ≥10% errors over 5 minutes with ≥20 completed logical calls.

- [ ] Test exact Moscow daily boundaries, midnight rollover, delayed startup/catch-up, and timezone conversion.
- [ ] Test 2/3/4 consecutive errors, success reset, 19/20 call minimum, 9.9/10% boundary, attempts excluded from logical denominator, and separate tool errors.
- [ ] Test 499.99/500 RUB, unknown-cost incompleteness, lower budget edits, observer spend inclusion, restart persistence, dedupe, reminder interval, and recovery notification.
- [ ] Implement deterministic alert checks without model calls and configurable thresholds with safe ranges.
- [ ] Implement daily report queue, bounded catch-up, retry-after handling, persisted delivery keys, and numeric fallback when LLM enrichment fails.
- [ ] Verify outage detection is independent of application process and explain same-VPS full-host outage limitation in runbook.

### Task 6: Resource validation, backup, operations, and release

**Files:**
- Create: `apps/observer` backup/health/resource probes and monitoring runbook
- Modify: `docs/assistant/release.md`, `docs/assistant/runbook.md`, `README.md`, deployment smoke scripts

**Interfaces:**
- Proposed initial limits: Prometheus 512 MiB, Grafana 512 MiB, Monitoring API 256 MiB, observer 256 MiB, node-exporter 64 MiB.
- Journal/content source retention 30/7 days; daily totals 180 days; Prometheus 15 days/1 GiB target.

- [ ] Add backup/restore and retention/volume procedures for monitoring journal, settings, observer delivery state, Prometheus, and Grafana; ensure app data remains separate.
- [ ] Run container smoke under synthetic load and collect `docker stats`, host memory/disk, instrumentation overhead, restart recovery, queue lag, and OOM/restart status.
- [ ] Tune resource and storage caps if measurements violate the 2-core/4-GiB/40-GB host budget; document observed values, not assumed ones.
- [ ] Verify CI, deploy SHA, HTTPS health, Grafana login/dashboard and real owner-chat test message after authorized production deployment.
- [ ] Document bot credential rotation, owner allowlist changes, Telegram delivery troubleshooting, unknown-cost interpretation, and recovery steps.
