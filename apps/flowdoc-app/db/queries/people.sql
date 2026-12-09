-- name: SearchPeople :many
SELECT id, label, detail
FROM people
WHERE sqlc.arg('query')::text = ''
   OR label ILIKE '%' || sqlc.arg('query') || '%'
   OR detail ILIKE '%' || sqlc.arg('query') || '%'
ORDER BY sort_order, label
LIMIT sqlc.arg('limit');

-- name: GetPerson :one
SELECT id, label, detail
FROM people
WHERE id = $1;

-- name: UpsertPerson :one
INSERT INTO people (id, label, detail)
VALUES ($1, $2, $3)
ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label
RETURNING id, label, detail;
