import type { NextFunction, Request, Response } from 'express';
import type { Logger } from '../logger.js';

/** An error carrying an HTTP status code. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** Wrap an async route handler so rejections reach the error middleware. */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };
}

/**
 * Terminal error middleware. `HttpError`s carry an intentional, client-safe
 * message and are returned as-is (no logging). Any other (unexpected) error is
 * logged with full detail via winston and returned as a generic 500 — so
 * internals never leak to the client and failures are never silent server-side.
 */
export function errorMiddleware(logger: Pick<Logger, 'error'>) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    logger.error('unhandled request error', {
      method: req.method,
      path: req.path,
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    res.status(500).json({ error: 'Internal Server Error' });
  };
}
