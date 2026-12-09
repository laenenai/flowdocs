-- +goose Up
CREATE TABLE people (
  id          text PRIMARY KEY,
  label       text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
  detail      text NOT NULL DEFAULT '',
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE commands (
  id          text PRIMARY KEY,
  label       text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
  hint        text NOT NULL DEFAULT '',
  keywords    text[] NOT NULL DEFAULT '{}',
  kind        text NOT NULL CHECK (kind IN ('insert_text')),
  template    text NOT NULL,
  sort_order  integer NOT NULL DEFAULT 0,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE commands;
DROP TABLE people;
