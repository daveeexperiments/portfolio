-- /love database. Run once against D1:
--   npx wrangler d1 execute love --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS entries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL DEFAULT 'diary',  -- room to add other things later
  author      TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT
);

CREATE INDEX IF NOT EXISTS idx_entries_created ON entries (kind, created_at DESC);
