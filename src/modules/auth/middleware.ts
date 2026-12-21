import type { Request, RequestHandler } from 'express';
import { verifyAccessToken } from './jwt.js';
import type { AuthUser, UserRole } from './types.js';
import { AppError } from '../common/errors.js';

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export interface AuthMiddlewareOptions {
  /** Allow ?token=<jwt> fallback for EventSource (SSE) clients that cannot send headers. */
  allowQueryToken?: boolean;
}

function extractToken(req: Request, allowQueryToken: boolean): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const parts = authHeader.trim().split(/\s+/);
    if (parts.length === 2 && parts[0]?.toLowerCase() === 'bearer' && parts[1]) {
      return parts[1];
    }
    return null;
  }

  if (allowQueryToken) {
    const queryToken = req.query['token'];
    if (typeof queryToken === 'string' && queryToken.trim().length > 0) {
      return queryToken.trim();
    }
  }

  return null;
}

export function createRequireAuth(
  jwtSecret: string,
  options: AuthMiddlewareOptions = {},
): RequestHandler {
  const allowQueryToken = options.allowQueryToken ?? false;
  return (req, _res, next) => {
    const token = extractToken(req, allowQueryToken);
    if (!token) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication token is required'));
      return;
    }
    try {
      req.user = verifyAccessToken(token, jwtSecret);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function getAuthUser(req: Request): AuthUser {
  if (!req.user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication token is required');
  }
  return req.user;
}

export function requireRoles(...allowed: UserRole[]): RequestHandler {
  const allowedSet = new Set<UserRole>(allowed);
  return (req, _res, next) => {
    const user = req.user;
    if (!user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication token is required'));
      return;
    }
    if (!allowedSet.has(user.role)) {
      next(
        new AppError(403, 'FORBIDDEN', 'You do not have permission for this action', {
          required_roles: allowed,
          role: user.role,
        }),
      );
      return;
    }
    next();
  };
}

export function assertRiderOwnership(user: AuthUser, riderId: string): void {
  if (user.role === 'admin') return;
  if (user.role !== 'rider' || user.id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Riders can only access their own resources');
  }
}

export interface OrderOwnershipTarget {
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
}

export function assertOrderOwnership(user: AuthUser, order: OrderOwnershipTarget): void {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.id) return;
  if (user.role === 'restaurant' && order.restaurant_id === user.id) return;
  if (user.role === 'rider' && order.rider_id === user.id) return;
  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

export function assertCustomerOrderOwner(user: AuthUser, customerId: string): void {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && user.id === customerId) return;
  throw new AppError(403, 'FORBIDDEN', 'Only the owning customer or an admin can access this order');
}
