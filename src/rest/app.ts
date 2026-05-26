import express, { type Express } from 'express';
import { createRouter, type RouteOptions } from './routes.js';
import { errorMiddleware } from './errors.js';
import type { Logger } from '../logger.js';

export interface AppOptions extends RouteOptions {
  logger: Pick<Logger, 'error'>;
}

/** Build the Express app (without listening) — testable in isolation. */
export function createApp(opts: AppOptions): Express {
  const app = express();
  app.use(createRouter(opts));
  app.use(errorMiddleware(opts.logger));
  return app;
}
