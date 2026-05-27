// Graceful shutdown: run ordered teardown steps under a hard deadline, then
// exit 0. A failsafe timer force-exits (1) if the drain hangs.

import { writeSync } from "node:fs";
import type { Server } from "node:http";

import { SHUTDOWN_DEADLINE_MS } from "../config/constants.js";
import { logger, winstonLogger } from "../logger.js";

// writeSync blocks until fd 2 accepts the bytes — survives the imminent exit,
// unlike buffered winston transports / non-blocking process.stderr. `exit`/
// `write` default to the real primitives; injectable so the deadline path is
// testable without killing the test process.
export function forceExitOnDeadline(
  exit: (code: number) => void = process.exit,
  write: (msg: string) => void = (m) => void writeSync(2, m),
): void {
  write("shutdown deadline exceeded\n");
  exit(1);
}

/** Fatal, no-drain exit: blocking stderr write (bypasses buffered winston) then exit 1. */
export function fatal(message: string, err?: unknown): never {
  const line = JSON.stringify({
    level: "error",
    message,
    ...(err !== undefined && { err: err instanceof Error ? err.message : String(err) }),
    timestamp: new Date().toISOString(),
  });
  writeSync(2, `${line}\n`);
  process.exit(1);
}

export interface ShutdownOpts {
  deadlineMs?: number;
  exit?: (code: number) => void;
  write?: (msg: string) => void;
  flush?: () => Promise<void>;
}

function flushLogs(): Promise<void> {
  return new Promise((resolve) => {
    winstonLogger.once("finish", () => resolve());
    winstonLogger.end();
  });
}

/** Run each step in order (a step's failure is logged, not fatal), flush logs, exit 0. */
export async function shutdownGraceful(steps: Array<() => Promise<void>>, opts: ShutdownOpts = {}): Promise<void> {
  const exit = opts.exit ?? process.exit;
  const timer = setTimeout(() => forceExitOnDeadline(exit, opts.write), opts.deadlineMs ?? SHUTDOWN_DEADLINE_MS);
  timer.unref();
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      logger.error("shutdown step failed", { err: err instanceof Error ? err.message : String(err) });
    }
  }
  await (opts.flush ?? flushLogs)();
  clearTimeout(timer); // clean drain finished — disarm the failsafe
  exit(0);
}

/** Promisified server.close — resolves once in-flight requests drain. */
export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}
