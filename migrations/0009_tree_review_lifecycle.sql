-- Tree v1 review lifecycle, finite lifecycle controls, and a hybrid
-- tamper-evident security ledger.
--
-- Section sign-offs and review events are append-only evidence keyed by node
-- id, never by a foreign key to document_nodes: removing a node must not erase
-- the review history. Ordinary authoring remains in
-- document_tree_events/snapshots. Only ID/hash-bearing security events enter
-- tree_security_ledger.

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flowdoc_tree_runtime') THEN
    CREATE ROLE flowdoc_tree_runtime NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flowdoc_tree_retention') THEN
    CREATE ROLE flowdoc_tree_retention NOLOGIN;
  END IF;
END
$roles$;

-- Section review evidence. `node_id` deliberately has no foreign key to
-- document_nodes so the evidence survives node removal. All rows are
-- insert-only for the runtime role.
CREATE TABLE IF NOT EXISTS tree_section_signoffs (
  seq              bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  tree_document_id text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  node_id          text NOT NULL,
  decision         text NOT NULL CHECK (decision IN ('accept', 'return', 'reopen')),
  digest           text NOT NULL,
  workflow_id      text NOT NULL,
  workflow_version integer NOT NULL,
  actor_id         text NOT NULL,
  actor_name       text NOT NULL,
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tree_section_signoffs_node_idx
  ON tree_section_signoffs (tree_document_id, node_id, seq DESC);
CREATE INDEX IF NOT EXISTS tree_section_signoffs_tree_idx
  ON tree_section_signoffs (tree_document_id, seq DESC);

CREATE TABLE IF NOT EXISTS tree_review_events (
  seq              bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  tree_document_id text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  node_ids         text[] NOT NULL DEFAULT '{}'::text[],
  transition       text NOT NULL CHECK (transition IN
    ('submit', 'accept', 'return', 'reopen', 'changed',
     'tree_accept', 'tree_return', 'tree_reopen')),
  from_state       text,
  to_state         text,
  guard_results    jsonb,
  decision_context jsonb,
  actor_id         text NOT NULL,
  actor_name       text NOT NULL,
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tree_review_events_tree_idx
  ON tree_review_events (tree_document_id, seq DESC);

CREATE TABLE IF NOT EXISTS tree_section_block_lock_events (
  seq              bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  tree_document_id text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  node_id          text NOT NULL,
  block_id         text NOT NULL,
  action           text NOT NULL CHECK (action IN ('lock', 'unlock')),
  actor_id         text NOT NULL,
  actor_name       text NOT NULL,
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tree_section_block_lock_events_block_idx
  ON tree_section_block_lock_events (tree_document_id, node_id, block_id, seq DESC);

-- Template blueprints used to forbid shared section content. Finite lifecycle
-- needs the actual reference count, not a uniqueness side channel.
DROP INDEX IF EXISTS document_nodes_content_document_unique_idx;

CREATE TABLE IF NOT EXISTS tree_legal_holds (
  id uuid PRIMARY KEY,
  scope_kind text NOT NULL CHECK (scope_kind IN ('tree','document','backup','log')),
  scope_id text NOT NULL,
  reason_code text NOT NULL,
  authority text NOT NULL,
  creator_id text NOT NULL,
  review_after timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz
);
CREATE INDEX IF NOT EXISTS tree_legal_holds_scope_idx ON tree_legal_holds(scope_kind,scope_id) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS tree_erasure_requests (
  id uuid PRIMARY KEY,
  resource_kind text NOT NULL CHECK (resource_kind IN ('tree-content','comment','asset','export','support-bundle')),
  resource_locator text,
  locator_hash text NOT NULL CHECK (locator_hash ~ '^[a-f0-9]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  idempotency_key text NOT NULL,
  reason_code text NOT NULL,
  requested_by text NOT NULL,
  approved_by text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','complete')),
  receipt_hash text CHECK (receipt_hash IS NULL OR receipt_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  UNIQUE(requested_by,idempotency_key)
);
CREATE INDEX IF NOT EXISTS tree_erasure_lookup_idx ON tree_erasure_requests(resource_kind,locator_hash);

CREATE TABLE IF NOT EXISTS tree_tombstones (
  resource_kind text NOT NULL,
  locator_hash text NOT NULL CHECK (locator_hash ~ '^[a-f0-9]{64}$'),
  document_id text,
  tree_document_id text,
  reason_code text NOT NULL,
  requested_by text NOT NULL,
  approved_by text NOT NULL,
  requested_at timestamptz NOT NULL,
  erased_at timestamptz NOT NULL DEFAULT now(),
  receipt_hash text NOT NULL CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY(resource_kind,locator_hash)
);
CREATE INDEX IF NOT EXISTS tree_tombstones_document_idx ON tree_tombstones(document_id) WHERE document_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS tree_activity_corrections (
  id text PRIMARY KEY,
  previous_entry_hash text NOT NULL CHECK (previous_entry_hash ~ '^[a-f0-9]{64}$'),
  corrected_entry_hash text NOT NULL CHECK (corrected_entry_hash ~ '^[a-f0-9]{64}$'),
  actor_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tree_retention_receipts (
  receipt_hash text PRIMARY KEY CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  schedule_id text NOT NULL,
  candidate_count integer NOT NULL CHECK (candidate_count BETWEEN 0 AND 100000),
  batch_count integer NOT NULL CHECK (batch_count BETWEEN 0 AND 100),
  dry_run boolean NOT NULL,
  destructive boolean NOT NULL,
  ledger_head_hash text NOT NULL CHECK (ledger_head_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tree_retention_receipts ADD COLUMN IF NOT EXISTS retention_class text NOT NULL DEFAULT 'content';
ALTER TABLE tree_retention_receipts DROP CONSTRAINT IF EXISTS tree_retention_receipts_class_check;
ALTER TABLE tree_retention_receipts ADD CONSTRAINT tree_retention_receipts_class_check
  CHECK (retention_class IN ('content','activity','logs','metrics','backups','support'));

-- Registered external/hot/derived copies carry identifiers only. Their bytes
-- remain in the owning encrypted artifact store; erasure destroys key material
-- and availability before any storage reclamation is attempted.
--
-- `blocks_content` is meaningful only for external copies (export, support,
-- backup): those outlive the content transaction and must be retired first.
-- Internal copies (versions, snapshots, comments, replies, assets, renditions,
-- translations, descriptors, anchors, staging, search/cache) are shredded by
-- tree_shred_document in the same transaction and must never block their own
-- content from reaching retention.
CREATE TABLE IF NOT EXISTS tree_artifact_copies (
  id text PRIMARY KEY,
  copy_kind text NOT NULL CHECK (copy_kind IN
    ('snapshot','version','comment','reply','asset','rendition','translation','descriptor','anchor','search','cache','export','staging','support','backup','log','metric','signoff','review-event','block-lock')),
  target_document_id text,
  tree_document_id text,
  owner_artifact_id text,
  retention_class text NOT NULL CHECK (retention_class IN ('content','activity','logs','metrics','backups','support')),
  blocks_content boolean NOT NULL DEFAULT true,
  available boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz
);
ALTER TABLE tree_artifact_copies DROP CONSTRAINT IF EXISTS tree_artifact_copies_copy_kind_check;
ALTER TABLE tree_artifact_copies ADD CONSTRAINT tree_artifact_copies_copy_kind_check CHECK (copy_kind IN
  ('snapshot','version','comment','reply','asset','rendition','translation','descriptor','anchor','search','cache','export','staging','support','backup','log','metric','signoff','review-event','block-lock'));
CREATE INDEX IF NOT EXISTS tree_artifact_retention_idx ON tree_artifact_copies(retention_class,created_at) WHERE available;
CREATE INDEX IF NOT EXISTS tree_artifact_target_idx ON tree_artifact_copies(target_document_id) WHERE available;

CREATE OR REPLACE FUNCTION tree_register_artifact(
  p_id text,p_copy_kind text,p_target_document_id text,p_retention_class text,
  p_owner_artifact_id text DEFAULT NULL,p_blocks_content boolean DEFAULT true,
  p_created_at timestamptz DEFAULT now()
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE v_tree text;
BEGIN
  IF p_id IS NULL OR length(p_id) < 1 OR length(p_id) > 512 OR p_owner_artifact_id IS NOT NULL AND length(p_owner_artifact_id) > 512
     OR p_copy_kind NOT IN ('snapshot','version','comment','reply','asset','rendition','translation','descriptor','anchor','search','cache','export','staging','support','backup','log','metric','signoff','review-event','block-lock')
     OR p_retention_class NOT IN ('content','activity','logs','metrics','backups','support')
     OR p_target_document_id IS NOT NULL AND p_target_document_id !~ '^[A-Za-z0-9_-]{1,200}$'
     OR p_blocks_content IS NULL OR p_created_at IS NULL THEN
    RAISE EXCEPTION 'invalid artifact registration';
  END IF;
  IF p_target_document_id IS NOT NULL THEN
    SELECT c.tree_document_id INTO v_tree FROM document_tree_content c WHERE c.content_document_id=p_target_document_id;
    IF v_tree IS NULL AND EXISTS(SELECT 1 FROM document_trees t WHERE t.document_id=p_target_document_id) THEN
      v_tree := p_target_document_id;
    END IF;
  END IF;
  INSERT INTO tree_artifact_copies(id,copy_kind,target_document_id,tree_document_id,owner_artifact_id,
    retention_class,blocks_content,available,created_at,removed_at)
  VALUES(p_id,p_copy_kind,p_target_document_id,v_tree,p_owner_artifact_id,p_retention_class,
    -- External copies are blocking by definition; internal copies retain the
    -- caller's flag because they are shredded with their content regardless.
    CASE WHEN p_copy_kind IN ('export','support','backup') THEN true ELSE p_blocks_content END,
    true,p_created_at,NULL)
  ON CONFLICT(id) DO UPDATE SET target_document_id=excluded.target_document_id,
    tree_document_id=excluded.tree_document_id,owner_artifact_id=excluded.owner_artifact_id,
    retention_class=excluded.retention_class,
    blocks_content=CASE WHEN excluded.copy_kind IN ('export','support','backup') THEN true ELSE excluded.blocks_content END;
END
$fn$;

-- Only the runtime/operator path may publish deployment authorization. The
-- retention role can read this indirectly inside the locked destructor but
-- cannot grant itself permission to shred.
CREATE TABLE IF NOT EXISTS tree_retention_controls (
  singleton integer PRIMARY KEY CHECK (singleton = 1),
  purge_enabled boolean NOT NULL DEFAULT false,
  schedule_id text NOT NULL DEFAULT '',
  authorized_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO tree_retention_controls(singleton,purge_enabled,schedule_id)
VALUES(1,false,'') ON CONFLICT(singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS tree_security_ledger (
  seq bigint PRIMARY KEY CHECK (seq > 0),
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[a-f0-9]{64}$'),
  entry_hash text NOT NULL UNIQUE CHECK (entry_hash ~ '^[a-f0-9]{64}$'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  event_type text NOT NULL,
  tree_document_id text,
  document_id text,
  actor_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  payload jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS tree_security_ledger_state (
  singleton integer PRIMARY KEY CHECK (singleton = 1),
  seq bigint NOT NULL CHECK (seq >= 0),
  head_hash text NOT NULL CHECK (head_hash ~ '^[a-f0-9]{64}$')
);
INSERT INTO tree_security_ledger_state(singleton,seq,head_hash)
VALUES(1,0,repeat('0',64)) ON CONFLICT(singleton) DO NOTHING;

-- Closed event schemas are part of the security boundary: role membership
-- alone never permits arbitrary security semantics or arbitrary locators.
CREATE OR REPLACE FUNCTION tree_security_ledger_append(
  p_event_type text,p_tree_document_id text,p_document_id text,p_actor_id text,
  p_occurred_at timestamptz,p_payload jsonb
) RETURNS TABLE(seq bigint,entry_hash text,payload_hash text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE
  v_previous record;
  v_payload_hash text;
  v_hash text;
  v_seq bigint;
  v_key text;
  v_value jsonb;
  v_required text[];
  v_allowed text[];
  v_expected_status text;
  v_uuid text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_time text;
BEGIN
  IF current_user <> session_user AND NOT pg_has_role(session_user,'flowdoc_tree_runtime','MEMBER')
     AND NOT pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') THEN
    RAISE EXCEPTION 'ledger caller role denied';
  END IF;
  IF p_event_type NOT IN ('erasure.requested','erasure.approved','privacy.hold.created',
       'privacy.hold.released','privacy.correction','retention.run','retention.erased',
       'grants.approved','migration.applied','tree.acl.changed','tree.policy.changed')
     OR p_actor_id IS NULL OR length(p_actor_id) > 200 OR p_actor_id = ''
     OR p_occurred_at IS NULL OR p_occurred_at < now()-interval '24 hours'
     OR p_occurred_at > now()+interval '5 minutes'
     OR p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
     OR octet_length(p_payload::text) > 4096
     OR (p_tree_document_id IS NOT NULL AND p_tree_document_id !~ v_uuid)
     OR (p_document_id IS NOT NULL AND p_document_id !~ v_uuid) THEN
    RAISE EXCEPTION 'invalid ledger input, UUID, event type, or time range';
  END IF;
  CASE p_event_type
    WHEN 'erasure.requested' THEN
      v_required := ARRAY['erasureId','requestHash','resourceHmac','status']; v_expected_status := 'pending';
    WHEN 'erasure.approved' THEN
      v_required := ARRAY['erasureId','receiptHash','resourceHmac','status']; v_expected_status := 'complete';
    WHEN 'privacy.hold.created' THEN
      v_required := ARRAY['holdId','status']; v_expected_status := 'active';
    WHEN 'privacy.hold.released' THEN
      v_required := ARRAY['holdId','status']; v_expected_status := 'released';
    WHEN 'privacy.correction' THEN
      v_required := ARRAY['correctionId','previousEntryHash'];
      v_allowed := ARRAY['correctionId','previousEntryHash','previousLedgerHash'];
    WHEN 'retention.run' THEN
      v_required := ARRAY['receiptHash','scheduleId','candidateCount','batchCount','status'];
    WHEN 'retention.erased' THEN
      v_required := ARRAY['receiptHash','resourceHmac','status']; v_expected_status := 'erased';
    ELSE
      v_required := ARRAY['status']; v_allowed := ARRAY['planHash','diffHash','manifestHash','status'];
      v_expected_status := 'complete';
  END CASE;
  v_allowed := coalesce(v_allowed,v_required);
  IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_payload) k WHERE k <> ALL(v_allowed))
     OR EXISTS(SELECT 1 FROM unnest(v_required) k WHERE NOT p_payload ? k) THEN
    RAISE EXCEPTION 'invalid ledger payload schema for event type';
  END IF;
  IF v_expected_status IS NOT NULL AND p_payload->>'status' <> v_expected_status THEN
    RAISE EXCEPTION 'invalid ledger payload status';
  END IF;
  IF p_event_type='retention.run' AND p_payload->>'status' NOT IN ('dry-run','complete') THEN
    RAISE EXCEPTION 'invalid retention ledger status';
  END IF;
  FOR v_key,v_value IN SELECT key,value FROM jsonb_each(p_payload) LOOP
    IF jsonb_typeof(v_value) NOT IN ('string','number') THEN
      RAISE EXCEPTION 'invalid ledger payload value';
    END IF;
    IF jsonb_typeof(v_value) = 'string' AND
       (length(v_value #>> '{}') > 128 OR v_value #>> '{}' ~ '[[:cntrl:]]') THEN
      RAISE EXCEPTION 'invalid ledger payload text';
    END IF;
    IF v_key IN ('receiptHash','requestHash','planHash','diffHash','manifestHash',
       'resourceHmac','previousEntryHash','previousLedgerHash') AND
       (jsonb_typeof(v_value)<>'string' OR v_value #>> '{}' !~ '^[a-f0-9]{64}$') THEN
      RAISE EXCEPTION 'invalid ledger hash';
    END IF;
    IF v_key IN ('holdId','erasureId') AND
       (jsonb_typeof(v_value)<>'string' OR v_value #>> '{}' !~ v_uuid) THEN
      RAISE EXCEPTION 'invalid ledger UUID payload';
    END IF;
    IF v_key='correctionId' AND
       (jsonb_typeof(v_value)<>'string' OR v_value #>> '{}' !~ '^[A-Za-z0-9-]{1,128}$') THEN
      RAISE EXCEPTION 'invalid ledger identifier';
    END IF;
    IF v_key='scheduleId' AND (jsonb_typeof(v_value)<>'string' OR
       v_value #>> '{}' !~ '^tree-v1:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$') THEN
      RAISE EXCEPTION 'invalid ledger schedule';
    END IF;
    IF v_key IN ('candidateCount','batchCount') AND
       (jsonb_typeof(v_value)<>'number' OR v_value #>> '{}' !~ '^(0|[1-9][0-9]{0,5})$'
        OR (v_key='batchCount' AND (v_value #>> '{}')::integer > 100)) THEN
      RAISE EXCEPTION 'invalid ledger count';
    END IF;
  END LOOP;
  -- The controlled head row is the append serialization point. Table-wide
  -- ACCESS EXCLUSIVE locks are unnecessary and can deadlock against erasure.
  SELECT s.seq,s.head_hash INTO v_previous FROM tree_security_ledger_state s WHERE singleton=1 FOR UPDATE;
  SELECT COALESCE(max(l.seq),0) INTO v_seq FROM tree_security_ledger l;
  IF v_seq <> v_previous.seq THEN RAISE EXCEPTION 'ledger head mismatch'; END IF;
  v_seq := v_seq + 1;
  v_payload_hash := encode(sha256(convert_to(p_payload::text,'UTF8')),'hex');
  v_time := to_char(p_occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
  v_hash := encode(sha256(convert_to(concat_ws(E'\x1f',v_seq::text,v_previous.head_hash,
    v_payload_hash,p_event_type,coalesce(p_tree_document_id,''),coalesce(p_document_id,''),
    p_actor_id,v_time),'UTF8')),'hex');
  INSERT INTO tree_security_ledger(seq,prev_hash,entry_hash,payload_hash,event_type,
    tree_document_id,document_id,actor_id,occurred_at,payload)
  VALUES(v_seq,v_previous.head_hash,v_hash,v_payload_hash,p_event_type,
    p_tree_document_id,p_document_id,p_actor_id,p_occurred_at,p_payload);
  UPDATE tree_security_ledger_state SET seq=v_seq,head_hash=v_hash WHERE singleton=1;
  RETURN QUERY SELECT v_seq,v_hash,v_payload_hash;
END
$fn$;

CREATE OR REPLACE FUNCTION tree_security_ledger_touch_activity(
  p_event_type text,p_tree_document_id text,p_document_id text,p_actor_id text,p_payload jsonb
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
BEGIN
  -- plpgsql (like every other body in this migration) keeps creation valid
  -- under a schema-scoped search_path; the call resolves at execution time.
  PERFORM tree_security_ledger_append(
    p_event_type,p_tree_document_id,p_document_id,p_actor_id,now(),p_payload);
END
$fn$;

CREATE OR REPLACE FUNCTION tree_activity_insert_only() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF current_user IN ('flowdoc_tree_runtime','flowdoc_tree_retention') THEN
    RAISE EXCEPTION 'activity records are insert-only for the application role';
  END IF;
  IF TG_OP='DELETE' THEN RETURN old; ELSE RETURN new; END IF;
END
$fn$;
DO $triggers$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['document_tree_events','document_tree_snapshots',
    'tree_section_signoffs','tree_review_events',
    'tree_tombstones','tree_activity_corrections','tree_retention_receipts','tree_security_ledger'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_insert_only ON %I',table_name,table_name);
    EXECUTE format('CREATE TRIGGER %I_insert_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION tree_activity_insert_only()',table_name,table_name);
  END LOOP;
END
$triggers$;

CREATE OR REPLACE FUNCTION tree_mark_detached_content() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
BEGIN
  IF TG_OP IN ('DELETE','UPDATE') AND old.content_document_id IS NOT NULL THEN
    UPDATE document_tree_content c SET detached_at=CASE
      WHEN EXISTS(SELECT 1 FROM document_nodes n WHERE n.content_document_id=old.content_document_id)
        THEN NULL ELSE coalesce(c.detached_at,now()) END
      WHERE c.content_document_id=old.content_document_id;
  END IF;
  IF TG_OP IN ('INSERT','UPDATE') AND new.content_document_id IS NOT NULL THEN
    UPDATE document_tree_content SET detached_at=NULL WHERE content_document_id=new.content_document_id;
  END IF;
  IF TG_OP IN ('INSERT','DELETE') THEN
    PERFORM tree_register_artifact('node:'||coalesce(new.id,old.id),'descriptor',
      coalesce(new.content_document_id,old.content_document_id),'content',coalesce(new.id,old.id),false,
      coalesce(new.created_at,old.created_at));
  END IF;
  RETURN coalesce(new,old);
END
$fn$;
DROP TRIGGER IF EXISTS document_nodes_lifecycle ON document_nodes;
CREATE TRIGGER document_nodes_lifecycle AFTER INSERT OR UPDATE OF content_document_id OR DELETE ON document_nodes
FOR EACH ROW EXECUTE FUNCTION tree_mark_detached_content();

CREATE OR REPLACE FUNCTION tree_artifact_row_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE v_target text; v_created timestamptz; v_node jsonb;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'document_versions' THEN
      PERFORM tree_register_artifact('version:'||new.id,'version',new.document_id,'activity',new.id::text,true,new.created_at);
    WHEN 'comment_threads' THEN
      PERFORM tree_register_artifact('comment:'||new.id,'comment',new.document_id,'activity',new.id,true,new.created_at);
      IF new.anchor_kind='image' AND new.asset_id IS NOT NULL THEN
        PERFORM tree_register_artifact('anchor:'||new.id,'anchor',new.document_id,'content',new.asset_id,false,new.created_at);
      END IF;
    WHEN 'comment_replies' THEN
      SELECT t.document_id INTO v_target FROM comment_threads t WHERE t.id=new.thread_id;
      PERFORM tree_register_artifact('reply:'||new.id,'reply',v_target,'activity',new.id,true,new.created_at);
    WHEN 'document_assets' THEN
      PERFORM tree_register_artifact('asset:'||new.id,'asset',new.document_id,'content',new.id,true,new.created_at);
    WHEN 'document_asset_variants' THEN
      SELECT a.document_id INTO v_target FROM document_assets a WHERE a.id=new.asset_id;
      PERFORM tree_register_artifact('rendition:'||new.asset_id||':'||new.variant,'rendition',v_target,'content',new.asset_id,true,new.created_at);
    WHEN 'document_translations' THEN
      PERFORM tree_register_artifact('translation:'||new.document_id||':'||new.language,'translation',new.document_id,'content',new.language,true,new.updated_at);
    WHEN 'flowdoc_imports' THEN
      IF new.document_id IS NOT NULL THEN
        PERFORM tree_register_artifact('staging:'||new.id,'staging',new.document_id,'content',new.id,true,new.created_at);
      END IF;
    WHEN 'tree_section_signoffs' THEN
      PERFORM tree_register_artifact('signoff:'||new.seq,'signoff',new.tree_document_id,'activity',new.tree_document_id||':'||new.seq,false,new.created_at);
    WHEN 'tree_review_events' THEN
      PERFORM tree_register_artifact('review-event:'||new.seq,'review-event',new.tree_document_id,'activity',new.tree_document_id||':'||new.seq,false,new.created_at);
    WHEN 'tree_section_block_lock_events' THEN
      PERFORM tree_register_artifact('block-lock:'||new.seq,'block-lock',new.tree_document_id,'activity',new.tree_document_id||':'||new.seq,false,new.created_at);
    ELSE
      RAISE EXCEPTION 'unsupported artifact trigger table';
  END CASE;
  RETURN new;
END
$fn$;

CREATE OR REPLACE FUNCTION tree_artifact_row_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE v_ids text[] := ARRAY[]::text[];
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'document_versions' THEN v_ids := ARRAY['version:'||old.id];
    WHEN 'comment_threads' THEN v_ids := ARRAY['comment:'||old.id,'anchor:'||old.id];
    WHEN 'comment_replies' THEN v_ids := ARRAY['reply:'||old.id];
    WHEN 'document_assets' THEN v_ids := ARRAY['asset:'||old.id];
    WHEN 'document_asset_variants' THEN v_ids := ARRAY['rendition:'||old.asset_id||':'||old.variant];
    WHEN 'document_translations' THEN v_ids := ARRAY['translation:'||old.document_id||':'||old.language];
    WHEN 'tree_section_signoffs' THEN v_ids := ARRAY['signoff:'||old.seq];
    WHEN 'tree_review_events' THEN v_ids := ARRAY['review-event:'||old.seq];
    WHEN 'tree_section_block_lock_events' THEN v_ids := ARRAY['block-lock:'||old.seq];
    ELSE RAISE EXCEPTION 'unsupported artifact delete trigger table';
  END CASE;
  UPDATE tree_artifact_copies SET available=false,removed_at=now() WHERE id=ANY(v_ids) AND available;
  RETURN old;
END
$fn$;

CREATE OR REPLACE FUNCTION tree_snapshot_artifact_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE v_node jsonb;
BEGIN
  FOR v_node IN SELECT value FROM jsonb_array_elements(coalesce(new.snapshot->'nodes','[]'::jsonb)) LOOP
    IF v_node->>'contentDocumentId' IS NOT NULL THEN
      PERFORM tree_register_artifact('snapshot:'||new.document_id||':'||new.tree_version||':'||(v_node->>'contentDocumentId'),
        'snapshot',v_node->>'contentDocumentId','activity',new.document_id||':'||new.tree_version,true,new.created_at);
    END IF;
  END LOOP;
  RETURN new;
END
$fn$;

DO $artifact_triggers$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['document_versions','comment_threads','comment_replies',
    'document_assets','document_asset_variants','document_translations','flowdoc_imports',
    'tree_section_signoffs','tree_review_events','tree_section_block_lock_events'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS tree_artifact_insert ON %I',table_name);
    EXECUTE format('CREATE TRIGGER tree_artifact_insert AFTER INSERT ON %I FOR EACH ROW EXECUTE FUNCTION tree_artifact_row_insert()',table_name);
  END LOOP;
  FOREACH table_name IN ARRAY ARRAY['document_versions','comment_threads','comment_replies',
    'document_assets','document_asset_variants','document_translations',
    'tree_section_signoffs','tree_review_events','tree_section_block_lock_events'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS tree_artifact_delete ON %I',table_name);
    EXECUTE format('CREATE TRIGGER tree_artifact_delete AFTER DELETE ON %I FOR EACH ROW EXECUTE FUNCTION tree_artifact_row_delete()',table_name);
  END LOOP;
END
$artifact_triggers$;
DROP TRIGGER IF EXISTS tree_artifact_insert ON document_tree_snapshots;
CREATE TRIGGER tree_artifact_insert AFTER INSERT ON document_tree_snapshots
FOR EACH ROW EXECUTE FUNCTION tree_snapshot_artifact_insert();

-- Backfill references for existing artifacts without making erased copies live.
SELECT tree_register_artifact('version:'||id,'version',document_id,'activity',id::text,true,created_at) FROM document_versions;
SELECT tree_register_artifact('comment:'||id,'comment',document_id,'activity',id,true,created_at) FROM comment_threads;
SELECT tree_register_artifact('anchor:'||id,'anchor',document_id,'content',asset_id,false,created_at)
  FROM comment_threads WHERE anchor_kind='image' AND asset_id IS NOT NULL;
SELECT tree_register_artifact('reply:'||r.id,'reply',t.document_id,'activity',r.id,true,r.created_at)
  FROM comment_replies r JOIN comment_threads t ON t.id=r.thread_id;
SELECT tree_register_artifact('asset:'||id,'asset',document_id,'content',id,true,created_at) FROM document_assets;
SELECT tree_register_artifact('rendition:'||v.asset_id||':'||v.variant,'rendition',a.document_id,'content',v.asset_id,true,v.created_at)
  FROM document_asset_variants v JOIN document_assets a ON a.id=v.asset_id;
SELECT tree_register_artifact('translation:'||document_id||':'||language,'translation',document_id,'content',language,true,updated_at) FROM document_translations;
SELECT tree_register_artifact('staging:'||id,'staging',document_id,'content',id,true,created_at)
  FROM flowdoc_imports WHERE document_id IS NOT NULL;
SELECT tree_register_artifact('snapshot:'||s.document_id||':'||s.tree_version||':'||(n.value->>'contentDocumentId'),
  'snapshot',n.value->>'contentDocumentId','activity',s.document_id||':'||s.tree_version,true,s.created_at)
  FROM document_tree_snapshots s CROSS JOIN LATERAL jsonb_array_elements(coalesce(s.snapshot->'nodes','[]'::jsonb)) n(value)
  WHERE n.value->>'contentDocumentId' IS NOT NULL;
SELECT tree_register_artifact('signoff:'||seq,'signoff',tree_document_id,'activity',tree_document_id||':'||seq,false,created_at)
  FROM tree_section_signoffs;
SELECT tree_register_artifact('review-event:'||seq,'review-event',tree_document_id,'activity',tree_document_id||':'||seq,false,created_at)
  FROM tree_review_events;
SELECT tree_register_artifact('block-lock:'||seq,'block-lock',tree_document_id,'activity',tree_document_id||':'||seq,false,created_at)
  FROM tree_section_block_lock_events;

-- External copies always block detached-content destruction until their own
-- retention class retires them, including rows registered before this fix.
UPDATE tree_artifact_copies SET blocks_content=true
  WHERE copy_kind IN ('export','support','backup') AND NOT blocks_content;

CREATE OR REPLACE FUNCTION tree_shred_document(p_document_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
BEGIN
  DELETE FROM comment_replies WHERE thread_id IN (SELECT id FROM comment_threads WHERE document_id=p_document_id);
  DELETE FROM comment_threads WHERE document_id=p_document_id;
  DELETE FROM document_asset_variants WHERE asset_id IN (SELECT id FROM document_assets WHERE document_id=p_document_id);
  DELETE FROM document_assets WHERE document_id=p_document_id;
  DELETE FROM document_translations WHERE document_id=p_document_id;
  DELETE FROM document_versions WHERE document_id=p_document_id;
  -- Review evidence survives erasure: keep decision, digest, actor, and node
  -- id, but redact reason text and decision-context locators.
  UPDATE tree_section_signoffs SET reason = NULL
   WHERE tree_document_id = (SELECT tree_document_id FROM document_tree_content WHERE content_document_id = p_document_id);
  UPDATE tree_review_events SET reason = NULL, decision_context = NULL
   WHERE tree_document_id = (SELECT tree_document_id FROM document_tree_content WHERE content_document_id = p_document_id);
  UPDATE tree_section_block_lock_events SET reason = NULL
   WHERE tree_document_id = (SELECT tree_document_id FROM document_tree_content WHERE content_document_id = p_document_id);
  DELETE FROM document_keys WHERE document_id=p_document_id;
  UPDATE tree_artifact_copies SET available=false,removed_at=now() WHERE target_document_id=p_document_id;
  -- An attached pointer stays structurally valid but loses all body/key bytes.
  IF EXISTS(SELECT 1 FROM document_nodes WHERE content_document_id=p_document_id) THEN
    UPDATE documents SET state=decode('','hex'),state_vector=NULL,title='Content erased',updated_at=now() WHERE id=p_document_id;
  ELSE
    DELETE FROM document_tree_content WHERE content_document_id=p_document_id;
    DELETE FROM documents WHERE id=p_document_id;
  END IF;
END
$fn$;

DROP FUNCTION IF EXISTS tree_retire_artifact(text,timestamptz);
CREATE OR REPLACE FUNCTION tree_retire_artifact(p_id text,p_now timestamptz,p_days integer) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE v_copy record; v_controls record; v_schedule_position integer;
BEGIN
  IF current_user <> session_user AND NOT pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') THEN
    RAISE EXCEPTION 'retention caller role denied';
  END IF;
  SELECT * INTO v_controls FROM tree_retention_controls WHERE singleton=1 FOR UPDATE;
  IF NOT FOUND OR NOT v_controls.purge_enabled
     OR v_controls.schedule_id !~ '^tree-v1:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$' THEN
    RAISE EXCEPTION 'retention purge control and exact schedule signoff required';
  END IF;
  -- Resolve without locking, then lock the parent before the registry row.
  -- Privacy erasure uses this same parent->child artifact order.
  SELECT * INTO v_copy FROM tree_artifact_copies WHERE id=p_id AND available;
  IF NOT FOUND THEN RETURN; END IF;
  IF v_copy.target_document_id IS NOT NULL THEN
    PERFORM 1 FROM documents WHERE id=v_copy.target_document_id FOR UPDATE;
  END IF;
  SELECT * INTO v_copy FROM tree_artifact_copies WHERE id=p_id AND available FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  v_schedule_position := CASE v_copy.retention_class
    WHEN 'content' THEN 2 WHEN 'activity' THEN 3 WHEN 'logs' THEN 4
    WHEN 'metrics' THEN 5 WHEN 'backups' THEN 6 WHEN 'support' THEN 7 ELSE NULL END;
  IF p_now IS NULL OR p_days IS NULL OR p_days NOT BETWEEN 1 AND 3650 OR v_schedule_position IS NULL
     OR split_part(v_controls.schedule_id,':',v_schedule_position)::integer <> p_days
     OR v_copy.created_at IS NULL OR v_copy.created_at > p_now-(p_days||' days')::interval THEN
    RAISE EXCEPTION 'retention artifact exact class signoff and age required';
  END IF;
  IF EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL AND
    ((h.scope_kind='document' AND h.scope_id=v_copy.target_document_id)
      OR (h.scope_kind='tree' AND h.scope_id=v_copy.tree_document_id)
      OR (h.scope_kind='backup' AND v_copy.retention_class='backups' AND h.scope_id IN (v_copy.id,v_copy.target_document_id,v_copy.tree_document_id))
      OR (h.scope_kind='log' AND v_copy.retention_class='logs' AND h.scope_id IN (v_copy.id,v_copy.target_document_id,v_copy.tree_document_id)))) THEN
    RAISE EXCEPTION 'retention legal hold changed';
  END IF;
  CASE v_copy.copy_kind
    WHEN 'comment' THEN DELETE FROM comment_threads WHERE id=v_copy.owner_artifact_id AND document_id=v_copy.target_document_id;
    WHEN 'reply' THEN DELETE FROM comment_replies WHERE id=v_copy.owner_artifact_id;
    WHEN 'asset' THEN
      DELETE FROM document_asset_variants WHERE asset_id=v_copy.owner_artifact_id;
      DELETE FROM document_assets WHERE id=v_copy.owner_artifact_id AND document_id=v_copy.target_document_id;
    WHEN 'rendition' THEN
      DELETE FROM document_asset_variants WHERE asset_id=v_copy.owner_artifact_id
        AND variant=split_part(v_copy.id,':',3);
    WHEN 'translation' THEN
      DELETE FROM document_translations WHERE document_id=v_copy.target_document_id AND language=v_copy.owner_artifact_id;
    WHEN 'version' THEN
      DELETE FROM document_versions WHERE id::text=v_copy.owner_artifact_id AND document_id=v_copy.target_document_id;
    WHEN 'snapshot' THEN
      DELETE FROM document_tree_snapshots WHERE document_id=split_part(v_copy.owner_artifact_id,':',1)
        AND tree_version::text=split_part(v_copy.owner_artifact_id,':',2);
    WHEN 'signoff' THEN
      DELETE FROM tree_section_signoffs WHERE tree_document_id=v_copy.tree_document_id
        AND seq::text=split_part(v_copy.owner_artifact_id,':',2);
    WHEN 'review-event' THEN
      DELETE FROM tree_review_events WHERE tree_document_id=v_copy.tree_document_id
        AND seq::text=split_part(v_copy.owner_artifact_id,':',2);
    WHEN 'block-lock' THEN
      DELETE FROM tree_section_block_lock_events WHERE tree_document_id=v_copy.tree_document_id
        AND seq::text=split_part(v_copy.owner_artifact_id,':',2);
    ELSE NULL;
  END CASE;
  UPDATE tree_artifact_copies SET available=false,removed_at=p_now WHERE id=p_id;
END
$fn$;

CREATE OR REPLACE FUNCTION tree_expire_tree_activity(p_now timestamptz,p_days integer,p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE v_controls record; v_count integer := 0; v_events integer := 0;
BEGIN
  IF current_user <> session_user AND NOT pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') THEN
    RAISE EXCEPTION 'retention caller role denied';
  END IF;
  IF p_days NOT BETWEEN 1 AND 3650 OR p_limit NOT BETWEEN 0 AND 100 THEN RAISE EXCEPTION 'invalid activity retention input'; END IF;
  SELECT * INTO v_controls FROM tree_retention_controls WHERE singleton=1 FOR UPDATE;
  IF NOT FOUND OR NOT v_controls.purge_enabled
     OR split_part(v_controls.schedule_id,':',3)::integer <> p_days THEN
    RAISE EXCEPTION 'retention purge control and exact activity signoff required';
  END IF;
  WITH doomed AS (
    SELECT e.ctid FROM document_tree_events e JOIN document_trees t ON t.document_id=e.document_id
    WHERE t.closed_at IS NOT NULL AND t.closed_at <= p_now-(p_days||' days')::interval
      AND e.created_at < p_now-(p_days||' days')::interval
      AND NOT EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL
        AND h.scope_kind IN ('tree','log') AND h.scope_id=t.document_id)
    ORDER BY e.created_at,e.id LIMIT p_limit
  ), deleted AS (
    DELETE FROM document_tree_events e USING doomed d WHERE e.ctid=d.ctid RETURNING 1
  ) SELECT count(*) INTO v_events FROM deleted;
  v_count := v_events;
  WITH doomed AS (
    SELECT s.ctid FROM document_tree_snapshots s JOIN document_trees t ON t.document_id=s.document_id
    WHERE t.closed_at IS NOT NULL AND t.closed_at <= p_now-(p_days||' days')::interval
      AND s.created_at < p_now-(p_days||' days')::interval
      AND NOT EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL
        AND h.scope_kind IN ('tree','log') AND h.scope_id=t.document_id)
    ORDER BY s.created_at,s.document_id,s.tree_version LIMIT p_limit-v_count
  ), deleted AS (
    DELETE FROM document_tree_snapshots s USING doomed d WHERE s.ctid=d.ctid RETURNING 1
  ) SELECT count(*) INTO v_count FROM deleted;
  RETURN v_events+v_count;
END
$fn$;

CREATE OR REPLACE FUNCTION tree_retention_set_controls(
  p_purge_enabled boolean,p_schedule_id text,p_now timestamptz
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
BEGIN
  IF current_user <> session_user AND NOT pg_has_role(session_user,'flowdoc_tree_runtime','MEMBER') THEN
    RAISE EXCEPTION 'retention operator role denied';
  END IF;
  IF p_purge_enabled IS NULL OR p_now IS NULL OR p_schedule_id IS NULL
     OR (p_purge_enabled AND p_schedule_id !~ '^tree-v1:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$')
     OR (NOT p_purge_enabled AND p_schedule_id <> '') THEN
    RAISE EXCEPTION 'invalid retention operator controls';
  END IF;
  INSERT INTO tree_retention_controls(singleton,purge_enabled,schedule_id,authorized_at)
  VALUES(1,p_purge_enabled,p_schedule_id,p_now)
  ON CONFLICT(singleton) DO UPDATE SET purge_enabled=excluded.purge_enabled,
    schedule_id=excluded.schedule_id,authorized_at=excluded.authorized_at;
END
$fn$;

CREATE OR REPLACE FUNCTION tree_retention_destroy_content(
  p_content_document_id text,p_now timestamptz,p_content_days integer,
  p_locator_hash text,p_receipt_hash text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE v_tree text; v_detached timestamptz; v_requester text := 'retention-service';
  v_controls record;
BEGIN
  IF current_user <> session_user AND NOT pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') THEN
    RAISE EXCEPTION 'retention caller role denied';
  END IF;
  IF p_content_days NOT BETWEEN 1 AND 365 OR p_content_document_id !~* '^[0-9a-f-]{36}$'
     OR p_locator_hash !~ '^[a-f0-9]{64}$' OR p_receipt_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid retention input';
  END IF;
  SELECT * INTO v_controls FROM tree_retention_controls WHERE singleton=1 FOR UPDATE;
  IF NOT FOUND OR NOT v_controls.purge_enabled
     OR v_controls.schedule_id !~ '^tree-v1:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$'
     OR split_part(v_controls.schedule_id,':',2)::integer <> p_content_days THEN
    RAISE EXCEPTION 'retention purge control and exact schedule signoff required';
  END IF;
  SELECT c.tree_document_id,c.detached_at INTO v_tree,v_detached FROM document_tree_content c
    WHERE c.content_document_id=p_content_document_id FOR UPDATE;
  IF v_tree IS NULL OR v_detached IS NULL OR v_detached > p_now-(p_content_days||' days')::interval THEN RETURN; END IF;
  -- Hold creation takes the same document rows FOR SHARE. Lock order is
  -- deterministic; a committed hold is therefore visible before shredding.
  PERFORM 1 FROM documents WHERE id IN (p_content_document_id,v_tree) ORDER BY id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM document_nodes WHERE content_document_id=p_content_document_id)
     OR EXISTS(SELECT 1 FROM tree_artifact_copies WHERE target_document_id=p_content_document_id
       AND available AND blocks_content AND copy_kind IN ('export','support','backup'))
     OR EXISTS(SELECT 1 FROM tree_legal_holds WHERE released_at IS NULL AND true AND
       ((scope_kind='document' AND scope_id=p_content_document_id) OR (scope_kind='tree' AND scope_id=v_tree)
        OR (scope_kind='backup' AND scope_id=v_tree) OR (scope_kind='log' AND scope_id=v_tree))) THEN
    RAISE EXCEPTION 'retention reference or legal hold changed';
  END IF;
  INSERT INTO tree_tombstones(resource_kind,locator_hash,document_id,tree_document_id,
    reason_code,requested_by,approved_by,requested_at,erased_at,receipt_hash)
  VALUES('tree-content',p_locator_hash,p_content_document_id,v_tree,'retention-expiry',
    v_requester,v_requester,p_now,p_now,p_receipt_hash) ON CONFLICT DO NOTHING;
  PERFORM tree_shred_document(p_content_document_id);
  PERFORM tree_security_ledger_append('retention.erased',v_tree,p_content_document_id,
    v_requester,p_now,jsonb_build_object('receiptHash',p_receipt_hash,'resourceHmac',p_locator_hash,'status','erased'));
END
$fn$;

CREATE OR REPLACE FUNCTION tree_privacy_approve_erasure(
  p_erasure_id uuid,p_admin_id text,p_expected_hash text,p_locator_hash text,p_receipt_hash text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE r record; v_tree text; v_document text; v_copy record;
BEGIN
  IF current_user <> session_user AND NOT pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') THEN
    RAISE EXCEPTION 'privacy caller role denied';
  END IF;
  IF p_admin_id IS NULL OR p_admin_id='' OR p_expected_hash !~ '^[a-f0-9]{64}$'
     OR p_locator_hash !~ '^[a-f0-9]{64}$' OR p_receipt_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid privacy approval';
  END IF;
  SELECT * INTO r FROM tree_erasure_requests WHERE id=p_erasure_id FOR UPDATE;
  IF r.id IS NULL THEN RAISE EXCEPTION 'erasure request not found'; END IF;
  IF r.status='complete' THEN
    IF r.approved_by=p_admin_id AND r.request_hash=p_expected_hash AND r.receipt_hash=p_receipt_hash THEN RETURN; END IF;
    RAISE EXCEPTION 'erasure approval conflict';
  END IF;
  IF r.requested_by=p_admin_id OR r.request_hash<>p_expected_hash OR r.locator_hash<>p_locator_hash THEN
    RAISE EXCEPTION 'independent approval or request hash required';
  END IF;
  v_document := CASE WHEN r.resource_kind IN ('comment','asset') THEN split_part(r.resource_locator,'/',1)
    WHEN r.resource_kind='tree-content' THEN r.resource_locator ELSE NULL END;
  IF r.resource_kind IN ('export','support-bundle') THEN
    SELECT * INTO v_copy FROM tree_artifact_copies WHERE id=r.resource_locator
      AND copy_kind=CASE r.resource_kind WHEN 'export' THEN 'export' ELSE 'support' END AND available;
    IF NOT FOUND THEN RAISE EXCEPTION 'erasure resource ownership mismatch'; END IF;
    v_document := v_copy.target_document_id;
    v_tree := v_copy.tree_document_id;
  END IF;
  -- The locator's document is an ownership claim, never proof of ownership.
  -- Prove the exact parent before any tombstone or child deletion occurs.
  IF r.resource_kind='comment' AND NOT EXISTS(
    SELECT 1 FROM comment_threads t WHERE t.id=split_part(r.resource_locator,'/',2)
      AND t.document_id=v_document) THEN
    RAISE EXCEPTION 'erasure resource ownership mismatch';
  END IF;
  IF r.resource_kind='asset' AND NOT EXISTS(
    SELECT 1 FROM document_assets a WHERE a.id=split_part(r.resource_locator,'/',2)
      AND a.document_id=v_document) THEN
    RAISE EXCEPTION 'erasure resource ownership mismatch';
  END IF;
  IF v_tree IS NULL THEN
    SELECT c.tree_document_id INTO v_tree FROM document_tree_content c WHERE c.content_document_id=v_document;
  END IF;
  PERFORM 1 FROM documents WHERE id IN (v_document,v_tree) ORDER BY id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL AND true AND
    ((h.scope_kind='document' AND h.scope_id=v_document) OR (h.scope_kind='tree' AND h.scope_id=v_tree))) THEN
    RAISE EXCEPTION 'legal hold blocks erasure';
  END IF;
  -- Tombstone + receipt are durable in this same transaction before body/key removal.
  INSERT INTO tree_tombstones(resource_kind,locator_hash,document_id,tree_document_id,reason_code,
    requested_by,approved_by,requested_at,erased_at,receipt_hash)
  VALUES(r.resource_kind,r.locator_hash,v_document,v_tree,r.reason_code,r.requested_by,p_admin_id,
    r.created_at,now(),p_receipt_hash);
  IF r.resource_kind='tree-content' THEN PERFORM tree_shred_document(v_document);
  ELSIF r.resource_kind='comment' THEN
    DELETE FROM comment_replies cr USING comment_threads t
      WHERE cr.thread_id=t.id AND t.id=split_part(r.resource_locator,'/',2) AND t.document_id=v_document;
    DELETE FROM comment_threads WHERE id=split_part(r.resource_locator,'/',2) AND document_id=v_document;
  ELSIF r.resource_kind='asset' THEN
    DELETE FROM document_asset_variants v USING document_assets a
      WHERE v.asset_id=a.id AND a.id=split_part(r.resource_locator,'/',2) AND a.document_id=v_document;
    DELETE FROM document_assets WHERE id=split_part(r.resource_locator,'/',2) AND document_id=v_document;
  ELSE
    -- Export/support copies are registered rows in this deployment (archive
    -- bytes are returned, not stored). Delete that owning registration;
    -- the tombstone and ledger remain the durable erasure proof.
    DELETE FROM tree_artifact_copies
      WHERE id=r.resource_locator AND copy_kind IN ('export','support');
  END IF;
  UPDATE tree_erasure_requests SET status='complete',approved_by=p_admin_id,approved_at=now(),
    receipt_hash=p_receipt_hash,resource_locator=NULL WHERE id=p_erasure_id;
  PERFORM tree_security_ledger_append('erasure.approved',v_tree,v_document,p_admin_id,now(),
    jsonb_build_object('erasureId',p_erasure_id::text,'receiptHash',p_receipt_hash,'resourceHmac',r.locator_hash,'status','complete'));
END
$fn$;

-- Role-group grants are installed by migrations; production operators only
-- create LOGIN users and grant membership (scripts/provision-tree-role-membership.sql).
-- Sensitive tables are deliberately absent from these broad grants.
DO $app_grants$
DECLARE table_name text;
BEGIN
  FOR table_name IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=current_schema() AND c.relkind='r' AND c.relname NOT IN
      ('schema_migrations','tree_security_ledger','tree_security_ledger_state','tree_tombstones',
       'tree_activity_corrections','tree_retention_receipts','tree_legal_holds','tree_erasure_requests',
       'tree_artifact_copies','tree_retention_controls')
  LOOP
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE %I TO flowdoc_tree_runtime',table_name);
    EXECUTE format('GRANT SELECT ON TABLE %I TO flowdoc_tree_retention',table_name);
  END LOOP;
END
$app_grants$;
GRANT USAGE ON SCHEMA public TO flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO flowdoc_tree_runtime;

REVOKE ALL ON tree_security_ledger,tree_security_ledger_state,tree_tombstones,
  tree_activity_corrections,tree_retention_receipts,tree_retention_controls
  FROM PUBLIC,flowdoc_tree_runtime,flowdoc_tree_retention;
REVOKE UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES ON document_tree_events,document_tree_snapshots
  FROM flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT SELECT,INSERT ON document_tree_events,document_tree_snapshots TO flowdoc_tree_runtime;
REVOKE UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES ON tree_section_signoffs,tree_review_events
  FROM flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT SELECT,INSERT ON tree_section_signoffs,tree_review_events TO flowdoc_tree_runtime;
GRANT SELECT ON tree_section_signoffs,tree_review_events TO flowdoc_tree_retention;
REVOKE UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES ON tree_section_block_lock_events
  FROM flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT SELECT,INSERT ON tree_section_block_lock_events TO flowdoc_tree_runtime;
GRANT SELECT ON tree_section_block_lock_events TO flowdoc_tree_retention;
GRANT SELECT ON tree_security_ledger,tree_security_ledger_state,tree_tombstones,
  tree_activity_corrections,tree_retention_receipts TO flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT INSERT ON tree_activity_corrections,tree_retention_receipts TO flowdoc_tree_runtime;
GRANT INSERT ON tree_retention_receipts TO flowdoc_tree_retention;
GRANT SELECT,INSERT,UPDATE ON tree_legal_holds TO flowdoc_tree_runtime;
GRANT SELECT,INSERT ON tree_erasure_requests TO flowdoc_tree_runtime;
GRANT SELECT ON tree_legal_holds,tree_erasure_requests,tree_artifact_copies TO flowdoc_tree_retention;
GRANT SELECT ON tree_artifact_copies TO flowdoc_tree_runtime;
REVOKE ALL ON FUNCTION tree_register_artifact(text,text,text,text,text,boolean,timestamptz)
  FROM PUBLIC,flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT EXECUTE ON FUNCTION tree_register_artifact(text,text,text,text,text,boolean,timestamptz) TO flowdoc_tree_runtime;
REVOKE ALL ON FUNCTION tree_shred_document(text) FROM PUBLIC,flowdoc_tree_runtime,flowdoc_tree_retention;
REVOKE ALL ON FUNCTION tree_retire_artifact(text,timestamptz,integer),tree_expire_tree_activity(timestamptz,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tree_retire_artifact(text,timestamptz,integer),tree_expire_tree_activity(timestamptz,integer,integer) TO flowdoc_tree_retention;
REVOKE ALL ON FUNCTION tree_retention_set_controls(boolean,text,timestamptz)
  FROM PUBLIC,flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT EXECUTE ON FUNCTION tree_retention_set_controls(boolean,text,timestamptz) TO flowdoc_tree_runtime;
REVOKE ALL ON FUNCTION tree_security_ledger_append(text,text,text,text,timestamptz,jsonb),
  tree_security_ledger_touch_activity(text,text,text,text,jsonb),
  tree_retention_destroy_content(text,timestamptz,integer,text,text),
  tree_privacy_approve_erasure(uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tree_security_ledger_append(text,text,text,text,timestamptz,jsonb),
  tree_security_ledger_touch_activity(text,text,text,text,jsonb) TO flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT EXECUTE ON FUNCTION tree_retention_destroy_content(text,timestamptz,integer,text,text),
  tree_privacy_approve_erasure(uuid,text,text,text,text) TO flowdoc_tree_retention;
