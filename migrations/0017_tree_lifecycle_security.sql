-- Finite lifecycle controls and a hybrid tamper-evident security ledger.
-- Ordinary authoring remains in document_tree_events/snapshots. Only
-- ID/hash-bearing security events enter tree_security_ledger.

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

ALTER TABLE document_tree_content ADD COLUMN IF NOT EXISTS detached_at timestamptz;
ALTER TABLE document_trees ADD COLUMN IF NOT EXISTS closed_at timestamptz;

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

-- Registered external/hot/derived copies carry identifiers only. Their bytes
-- remain in the owning encrypted artifact store; erasure destroys key material
-- and availability before any storage reclamation is attempted.
CREATE TABLE IF NOT EXISTS tree_artifact_copies (
  id text PRIMARY KEY,
  copy_kind text NOT NULL CHECK (copy_kind IN
    ('comment','reply','asset','rendition','translation','descriptor','anchor','search','cache','export','staging','support','backup','log','metric')),
  target_document_id text,
  retention_class text NOT NULL CHECK (retention_class IN ('content','activity','logs','metrics','backups','support')),
  available boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz
);
CREATE INDEX IF NOT EXISTS tree_artifact_retention_idx ON tree_artifact_copies(retention_class,created_at) WHERE available;
CREATE INDEX IF NOT EXISTS tree_artifact_target_idx ON tree_artifact_copies(target_document_id) WHERE available;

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

-- Each key is fixed by the producing module. Values are only IDs, hashes,
-- enumerations, and small counts; no text/config/signature/token is accepted.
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
BEGIN
  IF current_user <> session_user AND NOT pg_has_role(session_user,'flowdoc_tree_runtime','MEMBER')
     AND NOT pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') THEN
    RAISE EXCEPTION 'ledger caller role denied';
  END IF;
  IF p_event_type IS NULL OR p_event_type !~ '^[a-z][a-z0-9.-]{1,63}$'
     OR p_actor_id IS NULL OR length(p_actor_id) > 200 OR p_actor_id = ''
     OR p_occurred_at IS NULL OR p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
     OR octet_length(p_payload::text) > 4096 THEN
    RAISE EXCEPTION 'invalid ledger input';
  END IF;
  FOR v_key,v_value IN SELECT key,value FROM jsonb_each(p_payload) LOOP
    IF v_key NOT IN ('receiptHash','requestHash','planHash','diffHash','manifestHash',
       'resourceKind','resourceHmac','status','scheduleId','candidateCount','batchCount',
       'correctionId','previousEntryHash','previousLedgerHash','holdId','erasureId') THEN
      RAISE EXCEPTION 'invalid ledger payload key';
    END IF;
    IF jsonb_typeof(v_value) NOT IN ('string','number','boolean','null') THEN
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
    IF v_key='resourceKind' AND (jsonb_typeof(v_value)<>'string' OR
       v_value #>> '{}' NOT IN ('tree-content','comment','asset','export','support-bundle')) THEN
      RAISE EXCEPTION 'invalid ledger resource kind';
    END IF;
    IF v_key='status' AND (jsonb_typeof(v_value)<>'string' OR
       v_value #>> '{}' NOT IN ('pending','complete','dry-run','erased','active','released')) THEN
      RAISE EXCEPTION 'invalid ledger status';
    END IF;
    IF v_key='scheduleId' AND (jsonb_typeof(v_value)<>'string' OR
       v_value #>> '{}' !~ '^tree-v1:[0-9:]+$') THEN
      RAISE EXCEPTION 'invalid ledger schedule';
    END IF;
    IF v_key IN ('candidateCount','batchCount') AND
       (jsonb_typeof(v_value)<>'number' OR v_value #>> '{}' !~ '^(0|[1-9][0-9]{0,5})$') THEN
      RAISE EXCEPTION 'invalid ledger count';
    END IF;
    IF v_key IN ('correctionId','holdId','erasureId') AND
       (jsonb_typeof(v_value)<>'string' OR v_value #>> '{}' !~ '^[A-Za-z0-9-]{1,128}$') THEN
      RAISE EXCEPTION 'invalid ledger identifier';
    END IF;
  END LOOP;
  LOCK TABLE tree_security_ledger IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE tree_security_ledger_state IN ACCESS EXCLUSIVE MODE;
  SELECT s.seq,s.head_hash INTO v_previous FROM tree_security_ledger_state s WHERE singleton=1 FOR UPDATE;
  SELECT COALESCE(max(l.seq),0) INTO v_seq FROM tree_security_ledger l;
  IF v_seq <> v_previous.seq THEN RAISE EXCEPTION 'ledger head mismatch'; END IF;
  v_seq := v_seq + 1;
  v_payload_hash := encode(sha256(convert_to(p_payload::text,'UTF8')),'hex');
  v_hash := encode(sha256(convert_to(concat_ws(E'\x1f',v_seq::text,v_previous.head_hash,
    v_payload_hash,p_event_type,coalesce(p_tree_document_id,''),coalesce(p_document_id,''),
    p_actor_id,p_occurred_at::text),'UTF8')),'hex');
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
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
  SELECT (entry_hash)::text FROM tree_security_ledger_append(
    p_event_type,p_tree_document_id,p_document_id,p_actor_id,now(),p_payload)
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
    'tree_tombstones','tree_activity_corrections','tree_retention_receipts','tree_security_ledger'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_insert_only ON %I',table_name,table_name);
    EXECUTE format('CREATE TRIGGER %I_insert_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION tree_activity_insert_only()',table_name,table_name);
  END LOOP;
END
$triggers$;

CREATE OR REPLACE FUNCTION tree_mark_detached_content() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP IN ('DELETE','UPDATE') AND old.content_document_id IS NOT NULL THEN
    UPDATE document_tree_content SET detached_at=coalesce(detached_at,now())
      WHERE content_document_id=old.content_document_id;
  END IF;
  IF TG_OP IN ('INSERT','UPDATE') AND new.content_document_id IS NOT NULL THEN
    UPDATE document_tree_content SET detached_at=NULL WHERE content_document_id=new.content_document_id;
  END IF;
  IF TG_OP='DELETE' THEN INSERT INTO tree_artifact_copies(id,copy_kind,target_document_id,retention_class)
    VALUES('node:'||old.id,'descriptor',old.content_document_id,'content') ON CONFLICT(id) DO NOTHING;
  END IF;
  RETURN coalesce(new,old);
END
$fn$;
DROP TRIGGER IF EXISTS document_nodes_lifecycle ON document_nodes;
CREATE TRIGGER document_nodes_lifecycle AFTER INSERT OR UPDATE OF content_document_id OR DELETE ON document_nodes
FOR EACH ROW EXECUTE FUNCTION tree_mark_detached_content();

CREATE OR REPLACE FUNCTION tree_shred_document(p_document_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
BEGIN
  DELETE FROM comment_replies WHERE thread_id IN (SELECT id FROM comment_threads WHERE document_id=p_document_id);
  DELETE FROM comment_threads WHERE document_id=p_document_id;
  DELETE FROM document_asset_variants WHERE asset_id IN (SELECT id FROM document_assets WHERE document_id=p_document_id);
  DELETE FROM document_assets WHERE document_id=p_document_id;
  DELETE FROM document_translations WHERE document_id=p_document_id;
  DELETE FROM document_versions WHERE document_id=p_document_id;
  DELETE FROM document_tree_migration_evidence WHERE document_id=p_document_id;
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

CREATE OR REPLACE FUNCTION tree_retention_destroy_content(
  p_content_document_id text,p_now timestamptz,p_content_days integer,
  p_locator_hash text,p_receipt_hash text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
DECLARE v_tree text; v_detached timestamptz; v_requester text := 'retention-service';
BEGIN
  IF current_user <> session_user AND NOT pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') THEN
    RAISE EXCEPTION 'retention caller role denied';
  END IF;
  IF p_content_days NOT BETWEEN 1 AND 365 OR p_content_document_id !~* '^[0-9a-f-]{36}$'
     OR p_locator_hash !~ '^[a-f0-9]{64}$' OR p_receipt_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid retention input';
  END IF;
  SELECT c.tree_document_id,c.detached_at INTO v_tree,v_detached FROM document_tree_content c
    WHERE c.content_document_id=p_content_document_id FOR UPDATE;
  IF v_tree IS NULL OR v_detached IS NULL OR v_detached > p_now-(p_content_days||' days')::interval THEN RETURN; END IF;
  -- Hold creation takes the same document rows FOR SHARE. Lock order is
  -- deterministic; a committed hold is therefore visible before shredding.
  PERFORM 1 FROM documents WHERE id IN (p_content_document_id,v_tree) ORDER BY id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM document_nodes WHERE content_document_id=p_content_document_id)
     OR EXISTS(SELECT 1 FROM document_trees WHERE document_id=v_tree AND migration_state IN ('pending','running'))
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
DECLARE r record; v_tree text; v_document text;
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
  SELECT c.tree_document_id INTO v_tree FROM document_tree_content c WHERE c.content_document_id=v_document;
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
    DELETE FROM comment_replies WHERE thread_id=split_part(r.resource_locator,'/',2);
    DELETE FROM comment_threads WHERE id=split_part(r.resource_locator,'/',2) AND document_id=v_document;
  ELSIF r.resource_kind='asset' THEN
    DELETE FROM document_asset_variants WHERE asset_id=split_part(r.resource_locator,'/',2);
    DELETE FROM document_assets WHERE id=split_part(r.resource_locator,'/',2) AND document_id=v_document;
  ELSE
    UPDATE tree_artifact_copies SET available=false,removed_at=now()
      WHERE id=r.resource_locator AND copy_kind IN ('export','support');
  END IF;
  UPDATE tree_erasure_requests SET status='complete',approved_by=p_admin_id,approved_at=now(),
    receipt_hash=p_receipt_hash,resource_locator=NULL WHERE id=p_erasure_id;
  PERFORM tree_security_ledger_append('erasure.approved',v_tree,v_document,p_admin_id,now(),
    jsonb_build_object('erasureId',p_erasure_id::text,'receiptHash',p_receipt_hash,'resourceHmac',r.locator_hash,'status','complete'));
END
$fn$;

REVOKE ALL ON tree_security_ledger,tree_security_ledger_state,tree_tombstones,
  tree_activity_corrections,tree_retention_receipts FROM PUBLIC,flowdoc_tree_runtime,flowdoc_tree_retention;
REVOKE UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES ON document_tree_events,document_tree_snapshots
  FROM flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT SELECT,INSERT ON document_tree_events,document_tree_snapshots TO flowdoc_tree_runtime;
GRANT SELECT ON tree_security_ledger,tree_security_ledger_state,tree_tombstones,
  tree_activity_corrections,tree_retention_receipts TO flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT INSERT ON tree_activity_corrections,tree_retention_receipts TO flowdoc_tree_runtime;
GRANT SELECT,INSERT ON tree_legal_holds,tree_erasure_requests TO flowdoc_tree_runtime;
GRANT ALL ON tree_legal_holds,tree_erasure_requests,tree_artifact_copies TO flowdoc_tree_retention;
GRANT SELECT ON tree_artifact_copies TO flowdoc_tree_runtime;
REVOKE ALL ON FUNCTION tree_shred_document(text) FROM PUBLIC,flowdoc_tree_runtime,flowdoc_tree_retention;
REVOKE ALL ON FUNCTION tree_security_ledger_append(text,text,text,text,timestamptz,jsonb),
  tree_security_ledger_touch_activity(text,text,text,text,jsonb),
  tree_retention_destroy_content(text,timestamptz,integer,text,text),
  tree_privacy_approve_erasure(uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tree_security_ledger_append(text,text,text,text,timestamptz,jsonb),
  tree_security_ledger_touch_activity(text,text,text,text,jsonb) TO flowdoc_tree_runtime,flowdoc_tree_retention;
GRANT EXECUTE ON FUNCTION tree_retention_destroy_content(text,timestamptz,integer,text,text),
  tree_privacy_approve_erasure(uuid,text,text,text,text) TO flowdoc_tree_retention;
