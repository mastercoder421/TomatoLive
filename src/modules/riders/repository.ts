import { withTransaction, type DbPool } from '../common/db.js';
import type { NearestRiderResult, RiderLocationPing } from './types.js';

export interface RidersRepository {
  batchUpsertLocations(
    pings: RiderLocationPing[],
    historyPings: RiderLocationPing[],
  ): Promise<number>;
  sweepOfflineRiders(cutoff: Date): Promise<string[]>;
  findNearestOnlineRiders(
    lat: number,
    lng: number,
    radiusMeters: number,
    limit?: number,
  ): Promise<NearestRiderResult[]>;
}

export class PgRidersRepository implements RidersRepository {
  constructor(private readonly pool: DbPool) {}

  /**
   * Flushes all coalesced rider pings in ONE batched UPDATE via unnest(), avoiding
   * per-ping inserts and row-growth on the hot riders table. Downsampled breadcrumbs
   * are appended to rider_location_history in a single batched INSERT.
   */
  async batchUpsertLocations(
    pings: RiderLocationPing[],
    historyPings: RiderLocationPing[],
  ): Promise<number> {
    if (pings.length === 0) return 0;

    return withTransaction(this.pool, async (client) => {
      const ids = pings.map((p) => p.riderId);
      const lats = pings.map((p) => p.lat);
      const lngs = pings.map((p) => p.lng);
      const times = pings.map((p) => p.recordedAt.toISOString());

      const updateRes = await client.query<{ id: string }>(
        `UPDATE riders AS r
         SET location = ST_SetSRID(ST_MakePoint(v.lng, v.lat), 4326)::geography,
             last_seen = v.recorded_at,
             status = 'ONLINE',
             updated_at = now()
         FROM (
           SELECT
             unnest($1::uuid[]) AS id,
             unnest($2::double precision[]) AS lat,
             unnest($3::double precision[]) AS lng,
             unnest($4::timestamptz[]) AS recorded_at
         ) AS v
         WHERE r.id = v.id
         RETURNING r.id`,
        [ids, lats, lngs, times],
      );

      if (historyPings.length > 0 && updateRes.rows.length > 0) {
        const validIds = new Set(updateRes.rows.map((r) => r.id));
        const filtered = historyPings.filter((p) => validIds.has(p.riderId));
        if (filtered.length > 0) {
          await client.query(
            `INSERT INTO rider_location_history (rider_id, location, recorded_at)
             SELECT
               v.rider_id,
               ST_SetSRID(ST_MakePoint(v.lng, v.lat), 4326)::geography,
               v.recorded_at
             FROM (
               SELECT
                 unnest($1::uuid[]) AS rider_id,
                 unnest($2::double precision[]) AS lat,
                 unnest($3::double precision[]) AS lng,
                 unnest($4::timestamptz[]) AS recorded_at
             ) AS v`,
            [
              filtered.map((p) => p.riderId),
              filtered.map((p) => p.lat),
              filtered.map((p) => p.lng),
              filtered.map((p) => p.recordedAt.toISOString()),
            ],
          );
        }
      }

      return updateRes.rowCount ?? 0;
    });
  }

  async sweepOfflineRiders(cutoff: Date): Promise<string[]> {
    const res = await this.pool.query<{ id: string }>(
      `UPDATE riders
       SET status = 'OFFLINE', updated_at = now()
       WHERE status = 'ONLINE'
         AND last_seen IS NOT NULL
         AND last_seen < $1
       RETURNING id`,
      [cutoff.toISOString()],
    );
    return res.rows.map((r) => r.id);
  }

  /**
   * Nearest ONLINE riders using PostGIS partial GIST index + KNN operator (<->).
   */
  async findNearestOnlineRiders(
    lat: number,
    lng: number,
    radiusMeters: number,
    limit: number = 20,
  ): Promise<NearestRiderResult[]> {
    const res = await this.pool.query<{
      id: string;
      status: 'ONLINE' | 'OFFLINE' | 'BUSY';
      capacity: number;
      lat: number;
      lng: number;
      distance_meters: number;
      last_seen: Date | null;
    }>(
      `SELECT
         id,
         status,
         capacity,
         ST_Y(location::geometry) AS lat,
         ST_X(location::geometry) AS lng,
         ST_Distance(
           location,
           ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
         ) AS distance_meters,
         last_seen
       FROM riders
       WHERE status = 'ONLINE'
         AND location IS NOT NULL
         AND ST_DWithin(
           location,
           ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
           $3
         )
       ORDER BY location <-> ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography
       LIMIT $4`,
      [lng, lat, radiusMeters, limit],
    );

    return res.rows.map((r) => ({
      ...r,
      lat: Number(r.lat),
      lng: Number(r.lng),
      distance_meters: Number(r.distance_meters),
    }));
  }
}
