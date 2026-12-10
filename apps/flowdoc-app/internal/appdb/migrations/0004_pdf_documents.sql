-- +goose Up
CREATE TABLE pdf_documents (
  document_id uuid PRIMARY KEY,
  title       text NOT NULL,
  created_by  text REFERENCES people(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- +goose Down
DROP TABLE pdf_documents;
