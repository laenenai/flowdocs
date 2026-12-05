-- Baseline schema before buckets and keys.
--
-- Every statement is idempotent so an existing installation can adopt the
-- migration history without rewriting its tables.

CREATE TABLE IF NOT EXISTS documents (
  id          text PRIMARY KEY,
  title       text NOT NULL,
  state       bytea,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS documents_updated_at_idx
  ON documents (updated_at DESC);

-- Envelope-encryption metadata. Existing rows keep encryption = NULL and
-- remain readable until the migration script encrypts them.
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS encryption  text,
  ADD COLUMN IF NOT EXISTS state_nonce bytea,
  ADD COLUMN IF NOT EXISTS state_tag   bytea;

-- One wrapped DEK per document. History rows share the document key instead
-- of duplicating key material on every version.
CREATE TABLE IF NOT EXISTS document_keys (
  document_id  text PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  wrapped_dek  text NOT NULL,
  key_version  integer NOT NULL,
  provider     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Encrypted image assets. The object store holds ciphertext only; the
-- wrapped DEK lives here and is nulled to crypto-shred on delete.
CREATE TABLE IF NOT EXISTS document_assets (
  id           text PRIMARY KEY,
  document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  storage_key  text NOT NULL,
  mime_type    text NOT NULL,
  byte_size    bigint NOT NULL,
  sha256       text NOT NULL,
  width        integer NOT NULL,
  height       integer NOT NULL,
  encryption   text NOT NULL DEFAULT 'app-aes-gcm-v1',
  wrapped_dek  text,
  key_version  integer NOT NULL,
  provider     text NOT NULL,
  nonce        bytea NOT NULL,
  tag          bytea NOT NULL,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);

CREATE INDEX IF NOT EXISTS document_assets_document_idx
  ON document_assets (document_id, created_at ASC);

-- Encrypted responsive renditions. The full rendition stays on
-- document_assets; thumb/medium get their own DEK and ciphertext object.
CREATE TABLE IF NOT EXISTS document_asset_variants (
  asset_id     text NOT NULL REFERENCES document_assets(id) ON DELETE CASCADE,
  variant      text NOT NULL,
  storage_key  text NOT NULL,
  mime_type    text NOT NULL,
  byte_size    bigint NOT NULL,
  sha256       text NOT NULL,
  width        integer NOT NULL,
  height       integer NOT NULL,
  encryption   text NOT NULL,
  wrapped_dek  text NOT NULL,
  key_version  integer NOT NULL,
  provider     text NOT NULL,
  nonce        bytea NOT NULL,
  tag          bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, variant)
);

CREATE TABLE IF NOT EXISTS comment_threads (
  id           text PRIMARY KEY,
  document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  quote        text NOT NULL,
  body         text NOT NULL,
  author_id    text NOT NULL,
  author_name  text NOT NULL,
  author_color text,
  anchor_kind  text NOT NULL DEFAULT 'text',
  asset_id     text,
  asset_x      double precision,
  asset_y      double precision,
  resolved     boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Existing installations predate image anchors; default them to text.
ALTER TABLE comment_threads
  ADD COLUMN IF NOT EXISTS anchor_kind text NOT NULL DEFAULT 'text',
  ADD COLUMN IF NOT EXISTS asset_id    text,
  ADD COLUMN IF NOT EXISTS asset_x     double precision,
  ADD COLUMN IF NOT EXISTS asset_y     double precision;

CREATE INDEX IF NOT EXISTS comment_threads_document_idx
  ON comment_threads (document_id, created_at ASC);

CREATE TABLE IF NOT EXISTS comment_replies (
  id           text PRIMARY KEY,
  thread_id    text NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
  body         text NOT NULL,
  author_id    text NOT NULL,
  author_name  text NOT NULL,
  author_color text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS comment_replies_thread_idx
  ON comment_replies (thread_id, created_at ASC);

CREATE TABLE IF NOT EXISTS document_versions (
  id           bigserial PRIMARY KEY,
  document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  actor_id     text NOT NULL,
  actor_name   text NOT NULL,
  actor_color  text,
  actors       jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary      text NOT NULL,
  state        bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE document_versions
  ADD COLUMN IF NOT EXISTS encryption  text,
  ADD COLUMN IF NOT EXISTS state_nonce bytea,
  ADD COLUMN IF NOT EXISTS state_tag   bytea;

CREATE INDEX IF NOT EXISTS document_versions_document_idx
  ON document_versions (document_id, created_at DESC);

CREATE TABLE IF NOT EXISTS document_translations (
  document_id      text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  language         text NOT NULL,
  source_hash      text NOT NULL,
  source_language  text NOT NULL DEFAULT 'en',
  segments         jsonb NOT NULL,
  provider         text NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, language)
);

ALTER TABLE document_translations
  ADD COLUMN IF NOT EXISTS source_language text NOT NULL DEFAULT 'en';
