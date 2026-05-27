// Await an http.Server bind: resolve on 'listening', reject on the first
// 'error' (e.g. EADDRINUSE) — a failed bind must be fatal, not a non-serving process.

import type { Server } from "node:http";

export function listenOrThrow(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      server.removeListener("listening", onListening);
      server.removeListener("error", onError);
    };
    const onListening = (): void => {
      cleanup();
      resolve();
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    server.once("listening", onListening);
    server.once("error", onError);
  });
}
