import bcrypt from 'bcryptjs';
import { AppError } from '../common/errors.js';
import { signAccessToken } from './jwt.js';
import type { AuthRepository } from './repository.js';
import type { LoginInput, PublicUser, RegisterInput, UserRecord } from './types.js';

export interface AuthResult {
  user: PublicUser;
  token: string;
}

export interface AuthServiceOptions {
  jwtSecret: string;
  jwtExpiresIn: string;
}

function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    role: user.role,
    name: user.name,
    email: user.email,
  };
}

export class AuthService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly options: AuthServiceOptions,
  ) {}

  async registerCustomer(input: RegisterInput): Promise<AuthResult> {
    const passwordHash = await bcrypt.hash(input.password, 10);
    const user = await this.repo.createCustomer({
      name: input.name,
      email: input.email,
      passwordHash,
    });
    const token = signAccessToken(
      { id: user.id, role: user.role },
      this.options.jwtSecret,
      this.options.jwtExpiresIn,
    );
    return { user: toPublicUser(user), token };
  }

  async login(input: LoginInput): Promise<AuthResult> {
    const user = await this.repo.findByEmail(input.email);
    if (!user || !user.password_hash) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const ok = await bcrypt.compare(input.password, user.password_hash);
    if (!ok) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const token = signAccessToken(
      { id: user.id, role: user.role },
      this.options.jwtSecret,
      this.options.jwtExpiresIn,
    );
    return { user: toPublicUser(user), token };
  }
}
