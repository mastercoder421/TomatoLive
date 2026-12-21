import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details: Record<string, unknown>;
  };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, AppError.prototype);
  }

  toEnvelope(): ErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        details: this.details,
      },
    };
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(
    new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`, {
      method: req.method,
      path: req.path,
    }),
  );
};

interface BodyParserSyntaxError extends SyntaxError {
  status?: number;
  type?: string;
}

function isJsonSyntaxError(err: unknown): err is BodyParserSyntaxError {
  return (
    err instanceof SyntaxError &&
    typeof (err as BodyParserSyntaxError).status === 'number' &&
    (err as BodyParserSyntaxError).status === 400
  );
}

export function createErrorHandler(log: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, _next) => {
    if (res.headersSent) {
      return;
    }

    if (isAppError(err)) {
      res.status(err.statusCode).json(err.toEnvelope());
      return;
    }

    if (isJsonSyntaxError(err)) {
      res.status(400).json({
        error: {
          code: 'INVALID_JSON',
          message: 'Request body contains malformed JSON',
          details: {},
        },
      } satisfies ErrorEnvelope);
      return;
    }

    log.error(
      {
        err,
        method: req.method,
        path: req.path,
      },
      'Unhandled request error',
    );

    res.status(500).json({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected internal error occurred',
        details: {},
      },
    } satisfies ErrorEnvelope);
  };
}

/**
 * Wraps async Express 4 route handlers so rejected promises reach error middleware.
 */
export function asyncHandler(
  fn: (
    req: Parameters<RequestHandler>[0],
    res: Parameters<RequestHandler>[1],
    next: Parameters<RequestHandler>[2],
  ) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    void fn(req, res, next).catch(next);
  };
}
