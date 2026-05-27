// Minimal HTTP server exposing the worker's prom-client registry at
// GET /metrics (any other path → 404). Internal port only — Compose
// keeps it off the host; Prometheus scrapes it inside the network. Returns the
// http.Server so the shutdown sequence can close it.

import { createServer, type Server } from "node:http";

import { logger } from "../logger.js";
import { workerRegistry } from "./metrics/registry.js";

export function startMetricsServer(port: number): Server {
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      void workerRegistry
        .metrics()
        .then((body) => {
          res.writeHead(200, { "content-type": workerRegistry.contentType });
          res.end(body);
        })
        .catch((err: unknown) => {
          logger.error("worker metrics scrape failed", { err: err instanceof Error ? err.message : String(err) });
          res.writeHead(500);
          res.end();
        });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(port);
  return server;
}
