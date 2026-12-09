-- +goose Up
CREATE TABLE document_members (
  document_id uuid NOT NULL,
  person_id   text NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  role        text NOT NULL CHECK (role IN ('owner', 'member')),
  added_by    text REFERENCES people(id) ON DELETE SET NULL,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, person_id)
);

CREATE INDEX document_members_person_idx ON document_members (person_id);
CREATE UNIQUE INDEX document_members_one_owner_idx
  ON document_members (document_id) WHERE role = 'owner';

-- +goose Down
DROP TABLE document_members;
