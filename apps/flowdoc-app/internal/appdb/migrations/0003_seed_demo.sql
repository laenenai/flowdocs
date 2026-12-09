-- +goose Up
INSERT INTO people (id, label, detail, sort_order) VALUES
  ('demo@flowdoc.local', 'Demo User', '', 10),
  ('ada@flowdoc.local', 'Ada Lovelace', 'Legal', 20),
  ('finance@flowdoc.local', 'Finance Reviewer', 'Finance', 30),
  ('legal@flowdoc.local', 'Legal Counsel', 'Legal', 40),
  ('security@flowdoc.local', 'Security Reviewer', 'Security', 50),
  ('product@flowdoc.local', 'Product Manager', 'Product', 60)
ON CONFLICT DO NOTHING;

INSERT INTO commands (id, label, hint, keywords, kind, template, sort_order) VALUES
  ('insert-date', 'Insert date', 'Today', ARRAY['date', 'today'], 'insert_text', '{{today}}', 10),
  ('insert-user', 'Insert user', 'Current user', ARRAY['user', 'name'], 'insert_text', '{{user}}', 20)
ON CONFLICT DO NOTHING;

-- +goose Down
DELETE FROM commands WHERE id IN ('insert-date', 'insert-user');
DELETE FROM document_members WHERE person_id IN (
  'demo@flowdoc.local',
  'ada@flowdoc.local',
  'finance@flowdoc.local',
  'legal@flowdoc.local',
  'security@flowdoc.local',
  'product@flowdoc.local'
);
DELETE FROM people WHERE id IN (
  'demo@flowdoc.local',
  'ada@flowdoc.local',
  'finance@flowdoc.local',
  'legal@flowdoc.local',
  'security@flowdoc.local',
  'product@flowdoc.local'
);
