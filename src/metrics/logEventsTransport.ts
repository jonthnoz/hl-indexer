// Shared winston transport that counts warn/error log events into a per-process
// log_events_total{level} counter. Gated to `warn` (winston includes the
// higher-severity `error`), so the counter has a fixed cardinality of 2 and
// isn't an info-log firehose. Each entrypoint passes its own registry's counter.

import Transport from "winston-transport";

import { winstonLogger } from "../logger.js";

interface LevelCounter {
  inc(labels: { level: string }): void;
}

export class LogEventsTransport extends Transport {
  constructor(private readonly counter: LevelCounter) {
    super({ level: "warn" });
  }

  override log(info: { level: string }, next: () => void): void {
    this.counter.inc({ level: info.level });
    next();
  }
}

export function attachLogEventsTransport(counter: LevelCounter): void {
  winstonLogger.add(new LogEventsTransport(counter));
}
