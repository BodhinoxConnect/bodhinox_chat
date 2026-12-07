-- Khaga Support: the in-product support messenger (member side) and the tables the support link to
-- the Bodhinox support app (SOP) will use. Plan: docs/v1-ui/P2-SUPPORT-PLAN.md §6.2 and §12.6.
--
-- support_conversations: one thread a member starts from Support. Khaga (the platform's AI, answering
--   from the product help articles) replies first while status is 'bot'; "Talk to a person" sets
--   handed_off_at, status 'open' and the member's topic. The SOP app owns the ticket: ticket_key,
--   ticket_status, assignee_name and closed_at are its projection, written by the support link (worker
--   definers, a later migration). csat* is the member's rating once the ticket is solved. link_seq
--   numbers the link events of the thread. last_author tells who is waiting on whom; member_seen_at
--   drives the member's unread dot.
-- support_messages: the thread's messages: the member's (user_id), Khaga's (notice marks its fixed
--   replies), staff's (staff_ref/staff_name from the SOP app; staff_email kept for audit) and system
--   status lines (system_event, written by the link). staff_ref and staff_email are not readable by
--   the app role. client_ref makes a member's retried send land once.
-- support_attachments: files and screenshots a member uploads (bytes in object storage under the
--   workspace prefix, so deleteWorkspaceObjects removes them). 'draft' until a message takes them:
--   a draft is visible to its uploader only; an attached file follows its thread's visibility.
-- support_drafts: unsent page notes, private to their author (owners and admins cannot read them).
-- support_link_outbox / support_link_receipts: the support link's outbound events and inbound
--   dedupe (used by the link, a later change). The outbox keeps account_id without a foreign key so
--   a workspace.deleted event outlives the workspace's rows.
-- notifications: new event 'support_update' (stored as type 'support_update') for the requester.
--
-- Tenancy: forced RLS by account_id everywhere except support_link_receipts (event ids only, worker
-- only). A member reads only the threads they started; owners and admins read every thread of their
-- workspace. Only the thread's author writes to it. Additive: new tables, columns of new tables and
-- superset checks (NOT VALID, validated in 20270122000100_khaga_support_validate).
SET LOCAL lock_timeout = '5s';

CREATE TABLE support_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  subject text NOT NULL CHECK (char_length(btrim(subject)) BETWEEN 1 AND 120),
  status text NOT NULL DEFAULT 'bot' CHECK (status IN ('bot','open','resolved')),
  topic text CHECK (topic IS NULL OR topic IN ('question','broken','billing','idea')),
  handed_off_at timestamptz,
  last_author text NOT NULL DEFAULT 'member' CHECK (last_author IN ('member','khaga','staff','system')),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  member_seen_at timestamptz NOT NULL DEFAULT now(),
  staff_seen_at timestamptz,
  resolved_at timestamptz,
  ticket_key text CHECK (ticket_key IS NULL OR ticket_key ~ '^CS-[0-9]{4,9}$'),
  ticket_status text CHECK (ticket_status IS NULL OR ticket_status IN ('new','open','pending','on_hold','solved','closed')),
  assignee_name text CHECK (assignee_name IS NULL OR char_length(btrim(assignee_name)) BETWEEN 1 AND 80),
  closed_at timestamptz,
  csat text CHECK (csat IS NULL OR csat IN ('good','bad')),
  csat_comment text CHECK (csat_comment IS NULL OR char_length(btrim(csat_comment)) BETWEEN 1 AND 500),
  csat_at timestamptz,
  link_seq integer NOT NULL DEFAULT 0 CHECK (link_seq >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  -- 'open' means with the team; a thread Khaga alone answered may be resolved without ever reaching staff.
  CHECK (status <> 'open' OR handed_off_at IS NOT NULL),
  CHECK ((csat IS NULL) = (csat_at IS NULL)),
  CHECK (csat IS NOT NULL OR csat_comment IS NULL)
);
CREATE INDEX support_conversations_member_idx ON support_conversations(account_id, user_id, last_message_at DESC);
CREATE INDEX support_conversations_closed_idx ON support_conversations(account_id, closed_at) WHERE closed_at IS NOT NULL;

ALTER TABLE support_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON support_conversations FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND (user_id = app_user_id() OR app_write_allowed('admin')));
CREATE POLICY author_insert ON support_conversations FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('viewer'));
CREATE POLICY author_update ON support_conversations FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('viewer'))
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('viewer'));
CREATE POLICY worker_rows ON support_conversations FOR SELECT TO bodhinox_worker USING (account_id = app_account_id());
GRANT SELECT ON support_conversations TO bodhinox_app, bodhinox_worker;
GRANT INSERT (account_id, user_id, subject) ON support_conversations TO bodhinox_app;
GRANT UPDATE (status, topic, handed_off_at, last_author, last_message_at, member_seen_at, resolved_at,
  csat, csat_comment, csat_at, updated_at) ON support_conversations TO bodhinox_app;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON support_conversations
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE support_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  author text NOT NULL CHECK (author IN ('member','khaga','staff','system')),
  user_id uuid,
  -- Staff (SOP app): an opaque agent reference, the first name shown to members, and the email for audit only.
  staff_ref text CHECK (staff_ref IS NULL OR char_length(staff_ref) BETWEEN 1 AND 100),
  staff_name text CHECK (staff_name IS NULL OR char_length(btrim(staff_name)) BETWEEN 1 AND 80),
  staff_email text CHECK (staff_email IS NULL OR char_length(staff_email) BETWEEN 3 AND 254),
  body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000),
  annotations jsonb CHECK (annotations IS NULL OR (jsonb_typeof(annotations) = 'array'
    AND jsonb_array_length(annotations) BETWEEN 1 AND 20 AND octet_length(annotations::text) <= 96000)),
  article_ids text[] CHECK (article_ids IS NULL OR cardinality(article_ids) <= 5),
  -- A Khaga message the app shows in the member's language: no answer in the help, AI unavailable, handed off.
  notice text CHECK (notice IS NULL OR notice IN ('no_answer','unavailable','handed_off')),
  -- A status line from the support app (ticket queued, assigned, waiting on you, resolved, closed).
  system_event text CHECK (system_event IS NULL OR system_event ~ '^[a-z][a-z_]{1,39}$'),
  client_ref uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  FOREIGN KEY (account_id, conversation_id) REFERENCES support_conversations(account_id, id) ON DELETE CASCADE,
  CHECK ((author = 'member') = (user_id IS NOT NULL)),
  CHECK ((author = 'staff') = (staff_ref IS NOT NULL AND staff_name IS NOT NULL)),
  CHECK (author = 'staff' OR (staff_name IS NULL AND staff_email IS NULL)),
  CHECK ((author = 'system') = (system_event IS NOT NULL)),
  CHECK (author = 'member' OR annotations IS NULL),
  CHECK (author = 'khaga' OR notice IS NULL)
);
CREATE INDEX support_messages_thread_idx ON support_messages(account_id, conversation_id, created_at);
CREATE UNIQUE INDEX support_messages_client_ref_key ON support_messages(conversation_id, client_ref) WHERE client_ref IS NOT NULL;

ALTER TABLE support_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_messages FORCE ROW LEVEL SECURITY;
-- The thread's own visibility decides (the subquery runs under support_conversations' policies).
CREATE POLICY tenant_read ON support_messages FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND EXISTS (SELECT 1 FROM support_conversations c
    WHERE c.account_id = support_messages.account_id AND c.id = support_messages.conversation_id));
-- The author writes their own messages and Khaga's answers to them; never a staff or system message.
CREATE POLICY author_insert ON support_messages FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('viewer')
    AND ((author = 'member' AND user_id = app_user_id()) OR (author = 'khaga' AND user_id IS NULL))
    AND EXISTS (SELECT 1 FROM support_conversations c WHERE c.account_id = support_messages.account_id
      AND c.id = support_messages.conversation_id AND c.user_id = app_user_id()));
-- Column grants: staff_ref and staff_email never reach the app role (members see staff_name only).
GRANT SELECT (id, account_id, conversation_id, author, user_id, staff_name, body, annotations, article_ids, notice,
  system_event, client_ref, created_at) ON support_messages TO bodhinox_app;
GRANT INSERT (account_id, conversation_id, author, user_id, body, annotations, article_ids, notice, client_ref)
  ON support_messages TO bodhinox_app;

CREATE TABLE support_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id uuid,
  message_id uuid,
  user_id uuid,
  staff_ref text CHECK (staff_ref IS NULL OR char_length(staff_ref) BETWEEN 1 AND 100),
  kind text NOT NULL CHECK (kind IN ('file','screenshot')),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  mime text NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp','image/gif','application/pdf','text/plain',
    'text/csv','application/json','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','video/mp4','video/webm')),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 10485760),
  width integer CHECK (width IS NULL OR width BETWEEN 1 AND 20000),
  height integer CHECK (height IS NULL OR height BETWEEN 1 AND 20000),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  object_key text NOT NULL CHECK (char_length(object_key) BETWEEN 1 AND 300),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','attached')),
  scan_state text NOT NULL DEFAULT 'not_scanned' CHECK (scan_state IN ('not_scanned','clean','infected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  UNIQUE (account_id, object_key),
  FOREIGN KEY (account_id, conversation_id) REFERENCES support_conversations(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, message_id) REFERENCES support_messages(account_id, id) ON DELETE CASCADE,
  CHECK ((user_id IS NULL) <> (staff_ref IS NULL)),
  CHECK ((state = 'draft') = (message_id IS NULL)),
  CHECK (state = 'draft' OR conversation_id IS NOT NULL),
  CHECK (kind = 'file' OR mime = 'image/webp')
);
CREATE INDEX support_attachments_message_idx ON support_attachments(account_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX support_attachments_draft_idx ON support_attachments(account_id, user_id, created_at) WHERE state = 'draft';
CREATE INDEX support_attachments_conversation_idx ON support_attachments(account_id, conversation_id) WHERE conversation_id IS NOT NULL;

ALTER TABLE support_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_attachments FORCE ROW LEVEL SECURITY;
-- A draft: its uploader only. Attached: whoever may see the thread (support_conversations' policies).
CREATE POLICY tenant_read ON support_attachments FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND (
    (state = 'draft' AND user_id = app_user_id())
    OR (state = 'attached' AND EXISTS (SELECT 1 FROM support_conversations c
      WHERE c.account_id = support_attachments.account_id AND c.id = support_attachments.conversation_id))));
CREATE POLICY uploader_insert ON support_attachments FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND state = 'draft' AND app_write_allowed('viewer'));
-- A draft becomes attached to a message in the uploader's own thread, once.
CREATE POLICY uploader_attach ON support_attachments FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id() AND state = 'draft' AND app_write_allowed('viewer'))
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('viewer')
    AND EXISTS (SELECT 1 FROM support_conversations c WHERE c.account_id = support_attachments.account_id
      AND c.id = support_attachments.conversation_id AND c.user_id = app_user_id()));
CREATE POLICY uploader_delete ON support_attachments FOR DELETE TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id() AND state = 'draft');
CREATE POLICY worker_rows ON support_attachments FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT (id, account_id, conversation_id, message_id, user_id, kind, name, mime, size, width, height, sha256,
  object_key, state, scan_state, created_at) ON support_attachments TO bodhinox_app;
GRANT INSERT (id, account_id, user_id, kind, name, mime, size, width, height, sha256, object_key)
  ON support_attachments TO bodhinox_app;
GRANT UPDATE (state, conversation_id, message_id) ON support_attachments TO bodhinox_app;
GRANT DELETE ON support_attachments TO bodhinox_app;
GRANT SELECT, DELETE ON support_attachments TO bodhinox_worker;

CREATE TABLE support_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  path text NOT NULL CHECK (char_length(path) BETWEEN 1 AND 300),
  selector text NOT NULL CHECK (char_length(selector) BETWEEN 1 AND 500),
  element jsonb NOT NULL CHECK (jsonb_typeof(element) = 'object' AND octet_length(element::text) <= 1000),
  note text NOT NULL CHECK (char_length(btrim(note)) BETWEEN 1 AND 1000),
  rect jsonb CHECK (rect IS NULL OR (jsonb_typeof(rect) = 'object' AND octet_length(rect::text) <= 300)),
  viewport jsonb CHECK (viewport IS NULL OR (jsonb_typeof(viewport) = 'object' AND octet_length(viewport::text) <= 200)),
  screenshot_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, screenshot_id) REFERENCES support_attachments(account_id, id) ON DELETE SET NULL (screenshot_id)
);
CREATE INDEX support_drafts_member_idx ON support_drafts(account_id, user_id, created_at);

ALTER TABLE support_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_drafts FORCE ROW LEVEL SECURITY;
-- Private to the author: no admin read (owner decision 4).
CREATE POLICY author_rows ON support_drafts FOR ALL TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id())
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('viewer'));
CREATE POLICY worker_rows ON support_drafts FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT SELECT, DELETE ON support_drafts TO bodhinox_app;
GRANT INSERT (account_id, user_id, path, selector, element, note, rect, viewport, screenshot_id) ON support_drafts TO bodhinox_app;
GRANT UPDATE (note, screenshot_id, updated_at) ON support_drafts TO bodhinox_app;
GRANT SELECT, DELETE ON support_drafts TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON support_drafts
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE support_link_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key: a workspace.deleted event must outlive the workspace's rows.
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid,
  conversation_id uuid,
  kind text NOT NULL CHECK (kind ~ '^[a-z]+(\.[a-z_]+)*$' AND char_length(kind) <= 60),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 262144),
  seq integer NOT NULL DEFAULT 0 CHECK (seq >= 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX support_link_outbox_pending_idx ON support_link_outbox(status, created_at) WHERE status <> 'delivered';
CREATE INDEX support_link_outbox_conversation_idx ON support_link_outbox(account_id, conversation_id, seq);

ALTER TABLE support_link_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_link_outbox FORCE ROW LEVEL SECURITY;
-- The app writes events with the change that causes them; it never reads or changes them.
CREATE POLICY app_insert ON support_link_outbox FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id());
CREATE POLICY worker_rows ON support_link_outbox FOR ALL TO bodhinox_worker
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
GRANT INSERT (id, account_id, conversation_id, kind, payload, seq) ON support_link_outbox TO bodhinox_app;
GRANT SELECT, INSERT, UPDATE ON support_link_outbox TO bodhinox_worker;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON support_link_outbox
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Inbound link event ids (dedupe, kept 30 days). No tenant data; the worker role only.
CREATE TABLE support_link_receipts (
  event_id uuid PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_link_receipts_received_idx ON support_link_receipts(received_at);
ALTER TABLE support_link_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_link_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY worker_rows ON support_link_receipts FOR ALL TO bodhinox_worker USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, DELETE ON support_link_receipts TO bodhinox_worker;

DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_owner ON support_conversations FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY platform_owner ON support_messages FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY platform_owner ON support_attachments FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY platform_owner ON support_drafts FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY platform_owner ON support_link_outbox FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY platform_owner ON support_link_receipts FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- ------------------------------------------------------------------ notification event 'support_update'
-- Supersets of 20270102000000_usage_alerts_announcements (preferences and queues) and
-- 20261203000000_appointment_connections (notifications.type) plus 'support_update'.
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'whatsapp_number_health', 'payment_received',
    'assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'billing',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled',
    'low_stock', 'payment_exception', 'instagram_account_health', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'support_update')) NOT VALID;

ALTER TABLE notification_preferences DROP CONSTRAINT notification_preferences_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update')) NOT VALID;

ALTER TABLE notification_email_queue DROP CONSTRAINT notification_email_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_email_queue ADD CONSTRAINT notification_email_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update')) NOT VALID;

ALTER TABLE notification_push_queue DROP CONSTRAINT notification_push_queue_event_check; -- additive-exception: replaced in this statement pair by a superset check, NOT VALID
ALTER TABLE notification_push_queue ADD CONSTRAINT notification_push_queue_event_check
  CHECK (event IN ('assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality',
    'appointment_booked', 'appointment_cancelled', 'appointment_rescheduled', 'automation_notice',
    'webhook_disabled', 'appointment_no_show', 'usage_limit', 'support_update')) NOT VALID;
