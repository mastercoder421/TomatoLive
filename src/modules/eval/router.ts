import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { signAccessToken } from '../auth/jwt.js';
import type { Clock } from '../common/clock.js';
import { withTransaction, type DbPool } from '../common/db.js';
import { asyncHandler } from '../common/errors.js';
import { validateRequest } from '../common/validate.js';

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export type EvalActorsInput = z.infer<typeof evalActorsSchema>;

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

/**
 * Generates a random point within maxRadiusKm of center using uniform disk sampling.
 */
function scatterNear(
  center: { lat: number; lng: number },
  maxRadiusKm: number,
): { lat: number; lng: number } {
  const rKm = Math.sqrt(Math.random()) * maxRadiusKm;
  const theta = Math.random() * 2 * Math.PI;
  const dLat = (rKm * Math.cos(theta)) / 111.32;
  const cosLat = Math.max(0.01, Math.cos((center.lat * Math.PI) / 180));
  const dLng = (rKm * Math.sin(theta)) / (111.32 * cosLat);
  return {
    lat: Math.max(-89.9, Math.min(89.9, center.lat + dLat)),
    lng: Math.max(-179.9, Math.min(179.9, center.lng + dLng)),
  };
}

export interface EvalRouterOptions {
  pool: DbPool;
  jwtSecret: string;
  clock: Clock;
  /** Minimum 24h TTL per grading spec. */
  tokenExpiresIn?: string;
}

export function createEvalRouter(options: EvalRouterOptions): Router {
  const router = Router();
  const tokenExpiresIn = options.tokenExpiresIn ?? '24h';

  router.post(
    '/actors',
    validateRequest({ body: evalActorsSchema }),
    asyncHandler(async (req, res) => {
      const input = req.body as EvalActorsInput;
      const nowIso = options.clock.now().toISOString();

      const response = await withTransaction<EvalActorsResponse>(options.pool, async (client) => {
        const riders: EvalActorsResponse['riders'] = [];
        const restaurants: EvalActorsResponse['restaurants'] = [];
        const customers: EvalActorsResponse['customers'] = [];

        if (input.riders > 0) {
          const ids = Array.from({ length: input.riders }, () => crypto.randomUUID());
          const names = ids.map((_, idx) => `Eval Rider ${idx + 1}`);
          const emails = ids.map((id) => `eval-rider-${id}@eval.local`);
          const coords = ids.map(() => scatterNear(input.near, 2.5));

          await client.query(
            `INSERT INTO users (id, role, name, email)
             SELECT unnest($1::uuid[]), 'rider', unnest($2::text[]), unnest($3::text[])`,
            [ids, names, emails],
          );

          await client.query(
            `INSERT INTO riders (id, status, capacity, location, last_seen)
             SELECT
               v.id,
               'ONLINE',
               $4,
               ST_SetSRID(ST_MakePoint(v.lng, v.lat), 4326)::geography,
               $5
             FROM (
               SELECT
                 unnest($1::uuid[]) AS id,
                 unnest($2::double precision[]) AS lat,
                 unnest($3::double precision[]) AS lng
             ) AS v`,
            [
              ids,
              coords.map((c) => c.lat),
              coords.map((c) => c.lng),
              input.rider_capacity,
              nowIso,
            ],
          );

          for (const id of ids) {
            riders.push({
              id,
              token: signAccessToken({ id, role: 'rider' }, options.jwtSecret, tokenExpiresIn),
              capacity: input.rider_capacity,
            });
          }
        }

        if (input.restaurants > 0) {
          const ids = Array.from({ length: input.restaurants }, () => crypto.randomUUID());
          const names = ids.map((_, idx) => `Eval Restaurant ${idx + 1}`);
          const emails = ids.map((id) => `eval-rest-${id}@eval.local`);
          const coords = ids.map(() => scatterNear(input.near, 1.5));

          await client.query(
            `INSERT INTO users (id, role, name, email)
             SELECT unnest($1::uuid[]), 'restaurant', unnest($2::text[]), unnest($3::text[])`,
            [ids, names, emails],
          );

          await client.query(
            `INSERT INTO restaurants (id, name, location)
             SELECT
               v.id,
               v.name,
               ST_SetSRID(ST_MakePoint(v.lng, v.lat), 4326)::geography
             FROM (
               SELECT
                 unnest($1::uuid[]) AS id,
                 unnest($2::text[]) AS name,
                 unnest($3::double precision[]) AS lat,
                 unnest($4::double precision[]) AS lng
             ) AS v`,
            [ids, names, coords.map((c) => c.lat), coords.map((c) => c.lng)],
          );

          for (const id of ids) {
            restaurants.push({
              id,
              token: signAccessToken({ id, role: 'restaurant' }, options.jwtSecret, tokenExpiresIn),
            });
          }
        }

        if (input.customers > 0) {
          const ids = Array.from({ length: input.customers }, () => crypto.randomUUID());
          const names = ids.map((_, idx) => `Eval Customer ${idx + 1}`);
          const emails = ids.map((id) => `eval-cust-${id}@eval.local`);

          await client.query(
            `INSERT INTO users (id, role, name, email)
             SELECT unnest($1::uuid[]), 'customer', unnest($2::text[]), unnest($3::text[])`,
            [ids, names, emails],
          );

          for (const id of ids) {
            customers.push({
              id,
              token: signAccessToken({ id, role: 'customer' }, options.jwtSecret, tokenExpiresIn),
            });
          }
        }

        return { riders, restaurants, customers };
      });

      res.status(201).json(response);
    }),
  );

  return router;
}
