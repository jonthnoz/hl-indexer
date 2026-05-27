// API-process prom-client registry: API-local, in-process metrics only — the
// log counter, build identity, and default process metrics. Index state
// (cursor, head lag, status counts) is owned by the worker (its /metrics) and
// exposed point-in-time via /healthz; the API never queries Mongo on scrape.

import { Counter } from "prom-client";

import { createServiceRegistry, registerBuildInfo } from "../../metrics/serviceRegistry.js";

export const apiRegistry = createServiceRegistry("api");

export const logEventsTotal = new Counter({
  name: "hl_indexer_log_events_total",
  help: "API log events by level (error/warn).",
  labelNames: ["level"],
  registers: [apiRegistry],
});

export const setApiBuildInfo = registerBuildInfo(apiRegistry);
