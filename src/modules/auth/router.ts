import { Router } from 'express';
import { asyncHandler } from '../common/errors.js';
import { validateRequest } from '../common/validate.js';
import { AuthService } from './service.js';
import { loginSchema, registerSchema, type LoginInput, type RegisterInput } from './types.js';

export function createAuthRouter(authService: AuthService): Router {
  const router = Router();

  router.post(
    '/register',
    validateRequest({ body: registerSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.registerCustomer(req.body as RegisterInput);
      res.status(201).json(result);
    }),
  );

  router.post(
    '/login',
    validateRequest({ body: loginSchema }),
    asyncHandler(async (req, res) => {
      const result = await authService.login(req.body as LoginInput);
      res.status(200).json(result);
    }),
  );

  return router;
}
