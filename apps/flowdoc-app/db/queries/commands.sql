-- name: ListEnabledCommands :many
SELECT id, label, hint, keywords, template
FROM commands
WHERE enabled
ORDER BY sort_order, label;
