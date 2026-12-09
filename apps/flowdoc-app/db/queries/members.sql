-- name: ListMembers :many
SELECT m.person_id, p.label, p.detail, m.role, m.added_at
FROM document_members AS m
JOIN people AS p ON p.id = m.person_id
WHERE m.document_id = $1
ORDER BY CASE WHEN m.role = 'owner' THEN 0 ELSE 1 END, p.label;

-- name: GetMemberRole :one
SELECT role
FROM document_members
WHERE document_id = $1 AND person_id = $2;

-- name: CountMembers :one
SELECT count(*)
FROM document_members
WHERE document_id = $1;

-- name: InsertMember :exec
INSERT INTO document_members (document_id, person_id, role, added_by)
VALUES ($1, $2, $3, $4);

-- name: DeleteMember :execrows
DELETE FROM document_members
WHERE document_id = $1 AND person_id = $2;

-- name: SearchMembers :many
SELECT p.id, p.label, p.detail
FROM document_members AS m
JOIN people AS p ON p.id = m.person_id
WHERE m.document_id = $1
  AND (
    sqlc.arg('query')::text = ''
    OR p.label ILIKE '%' || sqlc.arg('query') || '%'
    OR p.detail ILIKE '%' || sqlc.arg('query') || '%'
  )
ORDER BY p.sort_order, p.label
LIMIT sqlc.arg('limit');
