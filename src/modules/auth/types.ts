import { z } from 'zod';

export const USER_ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export interface AuthUser {
  id: string;
  role: UserRole;
}

export interface UserRecord {
  id: string;
  role: UserRole;
  name: string;
  email: string;
  password_hash: string | null;
  created_at: Date;
}

export interface PublicUser {
  id: string;
  role: UserRole;
  name: string;
  email: string;
}

export const registerSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(255).transform((v) => v.toLowerCase()),
  password: z.string().min(8).max(128),
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(255).transform((v) => v.toLowerCase()),
  password: z.string().min(1).max(128),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
