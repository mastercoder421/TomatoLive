import jwt, { type SignOptions } from 'jsonwebtoken';
import { z } from 'zod';
import { USER_ROLES, type AuthUser } from './types.js';
import { AppError } from '../common/errors.js';

const tokenPayloadSchema = z.object({
  sub: z.string().min(1),
  role: z.enum(USER_ROLES),
});

export function signAccessToken(
  user: AuthUser,
  secret: string,
  expiresIn: string = '24h',
): string {
  const options: SignOptions = {
    subject: user.id,
    expiresIn: expiresIn as SignOptions['expiresIn'],
  };
  return jwt.sign({ role: user.role }, secret, options);
}

export function verifyAccessToken(token: string, secret: string): AuthUser {
  let decoded: string | jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, secret);
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      throw new AppError(401, 'TOKEN_EXPIRED', 'Authentication token has expired');
    }
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid authentication token');
  }

  const parsed = tokenPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new AppError(401, 'INVALID_TOKEN', 'Token payload is missing required claims');
  }

  return {
    id: parsed.data.sub,
    role: parsed.data.role,
  };
}
