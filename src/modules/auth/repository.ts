import type { DbPool } from '../common/db.js';
import { AppError } from '../common/errors.js';
import type { UserRecord } from './types.js';

export interface CreateCustomerInput {
  name: string;
  email: string;
  passwordHash: string;
}

export interface AuthRepository {
  createCustomer(input: CreateCustomerInput): Promise<UserRecord>;
  findByEmail(email: string): Promise<UserRecord | null>;
}

interface PgError {
  code?: string;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as PgError).code === '23505';
}

export class PgAuthRepository implements AuthRepository {
  constructor(private readonly pool: DbPool) {}

  async createCustomer(input: CreateCustomerInput): Promise<UserRecord> {
    try {
      const res = await this.pool.query<UserRecord>(
        `INSERT INTO users (role, name, email, password_hash)
         VALUES ('customer', $1, $2, $3)
         RETURNING id, role, name, email, password_hash, created_at`,
        [input.name, input.email.toLowerCase(), input.passwordHash],
      );
      const row = res.rows[0];
      if (!row) {
        throw new AppError(500, 'INTERNAL_ERROR', 'Failed to create user');
      }
      return row;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
      }
      throw err;
    }
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    const res = await this.pool.query<UserRecord>(
      `SELECT id, role, name, email, password_hash, created_at
       FROM users
       WHERE lower(email) = lower($1)
       LIMIT 1`,
      [email],
    );
    return res.rows[0] ?? null;
  }
}
