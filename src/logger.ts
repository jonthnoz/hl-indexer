// Winston JSON logger, level from LOG_LEVEL (default info). The minimal
// Logger interface lets services depend on a narrow surface and tests
// inject a recorder.

import { createLogger, format, transports } from "winston";

export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export const logger: Logger = createLogger({
  level: process.env.LOG_LEVEL ?? "info",
  format: format.combine(format.timestamp(), format.json()),
  transports: [new transports.Console()],
});
