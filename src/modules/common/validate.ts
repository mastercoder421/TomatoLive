import type { RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from './errors.js';

export interface RequestSchemas<
  TBody extends z.ZodTypeAny = z.ZodTypeAny,
  TParams extends z.ZodTypeAny = z.ZodTypeAny,
  TQuery extends z.ZodTypeAny = z.ZodTypeAny,
> {
  body?: TBody;
  params?: TParams;
  query?: TQuery;
}

function formatIssues(error: z.ZodError): Array<{ path: string; message: string; code: string }> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
    code: issue.code,
  }));
}

export function validateRequest<
  TBody extends z.ZodTypeAny = z.ZodTypeAny,
  TParams extends z.ZodTypeAny = z.ZodTypeAny,
  TQuery extends z.ZodTypeAny = z.ZodTypeAny,
>(schemas: RequestSchemas<TBody, TParams, TQuery>): RequestHandler {
  return (req, _res, next) => {
    const issues: Record<string, Array<{ path: string; message: string; code: string }>> = {};

    if (schemas.params) {
      const parsed = schemas.params.safeParse(req.params);
      if (!parsed.success) {
        issues['params'] = formatIssues(parsed.error);
      } else {
        req.params = parsed.data as typeof req.params;
      }
    }

    if (schemas.query) {
      const parsed = schemas.query.safeParse(req.query);
      if (!parsed.success) {
        issues['query'] = formatIssues(parsed.error);
      } else {
        req.query = parsed.data as typeof req.query;
      }
    }

    if (schemas.body) {
      const parsed = schemas.body.safeParse(req.body);
      if (!parsed.success) {
        issues['body'] = formatIssues(parsed.error);
      } else {
        req.body = parsed.data;
      }
    }

    if (Object.keys(issues).length > 0) {
      next(
        new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', {
          issues,
        }),
      );
      return;
    }

    next();
  };
}
