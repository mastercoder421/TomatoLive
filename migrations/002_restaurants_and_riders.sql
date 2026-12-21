CREATE TABLE IF NOT EXISTS restaurants (
  id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  location geography(Point, 4326) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_restaurants_location_gist
  ON restaurants USING GIST (location);

CREATE TABLE IF NOT EXISTS riders (
  id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE', 'OFFLINE', 'BUSY')),
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 1),
  location geography(Point, 4326) NULL,
  last_seen TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Partial GIST index keeps nearest-rider spatial lookups small and fast.
CREATE INDEX IF NOT EXISTS idx_riders_location_online_gist
  ON riders USING GIST (location)
  WHERE status = 'ONLINE';

CREATE INDEX IF NOT EXISTS idx_riders_status_last_seen
  ON riders (status, last_seen);

CREATE TABLE IF NOT EXISTS menu_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price NUMERIC(12, 2) NOT NULL CHECK (price >= 0),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_menu_items_restaurant_active
  ON menu_items (restaurant_id)
  WHERE active = true;
