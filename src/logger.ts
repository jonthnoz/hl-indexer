// Winston JSON logger. Constructs at a fixed "info" base so an invalid
// LOG_LEVEL can't break logging before loadEnv() reports it; entrypoints call
// configureLogger() with the validated level. `winstonLogger` is exported so a
// process can attach its log-events metrics transport at boot.

import { createLogger, format, transports, type Logger as WinstonLogger } from "winston";

export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export const winstonLogger: WinstonLogger = createLogger({
  level: "info",
  format: format.combine(format.timestamp(), format.json()),
  transports: [new transports.Console()],
});

export const logger: Logger = winstonLogger;

/** Apply the validated log level; called by entrypoints after loadEnv(). */
export function configureLogger(level: string): void {
  winstonLogger.level = level;
}
