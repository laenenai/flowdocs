-- name: InsertPdfDocument :exec
INSERT INTO pdf_documents (document_id, title, created_by)
VALUES ($1, $2, $3)
ON CONFLICT (document_id) DO NOTHING;

-- name: InsertPdfDocumentOwner :exec
INSERT INTO document_members (document_id, person_id, role, added_by)
VALUES ($1, $2, 'owner', $2)
ON CONFLICT (document_id, person_id) DO NOTHING;

-- name: ListPdfDocuments :many
SELECT d.document_id, d.title, d.created_at
FROM pdf_documents AS d
JOIN document_members AS m ON m.document_id = d.document_id
WHERE m.person_id = $1
ORDER BY d.created_at DESC, d.document_id DESC;

-- name: GetPdfDocumentAccess :one
SELECT m.role
FROM pdf_documents AS d
LEFT JOIN document_members AS m
  ON m.document_id = d.document_id AND m.person_id = $2
WHERE d.document_id = $1;
