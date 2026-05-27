import express, { type Express } from 'express';
import { createRouter, type RouteOptions } from './routes.js';
import { errorMiddleware, HttpError } from './errors.js';
import { accessLog, securityHeaders } from './middleware.js';
import type { Logger } from '../logger.js';

export interface AppOptions extends RouteOptions {
  logger: Pick<Logger, 'info' | 'error'>;
}

/** Build the Express app (without listening) — testable in isolation. */
export function createApp(opts: AppOptions): Express {
  const app = express();
  app.disable('x-powered-by'); // don't advertise the framework
  app.use(securityHeaders);
  app.use(accessLog(opts.logger));
  app.use(createRouter(opts));
  // JSON 404 for any unmatched route, so every error response shares one shape.
  app.use((_req, _res, next) => next(new HttpError(404, 'not found')));
  app.use(errorMiddleware(opts.logger));
  return app;
}
