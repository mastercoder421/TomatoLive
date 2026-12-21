import crypto from 'node:crypto';
import { AppError } from '../../src/modules/common/errors.js';
import type { AuthRepository, CreateCustomerInput } from '../../src/modules/auth/repository.js';
import type { UserRecord } from '../../src/modules/auth/types.js';

export class InMemoryAuthRepository implements AuthRepository {
  private readonly usersByEmail = new Map<string, UserRecord>();

  async createCustomer(input: CreateCustomerInput): Promise<UserRecord> {
    const key = input.email.toLowerCase();
    if (this.usersByEmail.has(key)) {
      throw new AppError(409, 'EMAIL_ALREADY_EXISTS', 'An account with this email already exists');
    }
    const user: UserRecord = {
      id: crypto.randomUUID(),
      role: 'customer',
      name: input.name,
      email: key,
      password_hash: input.passwordHash,
      created_at: new Date(),
    };
    this.usersByEmail.set(key, user);
    return user;
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    return this.usersByEmail.get(email.toLowerCase()) ?? null;
  }

  seedUser(user: UserRecord): void {
    this.usersByEmail.set(user.email.toLowerCase(), user);
  }
}
