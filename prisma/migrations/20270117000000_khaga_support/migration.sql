-- Khaga Support: the in-product support messenger.
--
-- support_conversations: one thread a member starts from the Khaga launcher. Khaga (the platform's
--   AI, answering from the product help articles) replies first while status is 'bot'; "Talk to a
--   person" sets handed_off_at and status 'open', and platform support staff answer from the console
--   (Support inbox). Staff mark a thread 'resolved' or 'open'; a member writing to a resolved thread
--   opens it again. last_author tells the console who is waiting on whom; member_seen_at drives the
--   member's unread dot.
-- support_messages: the thread's messages: the member's (user_id is the author), Khaga's (notice marks
--   its fixed replies, shown translated) and
--   staff's (staff_email is kept for the platform audit and never returned to members). A member
--   message may carry page annotations (path, control name, note, CSS path; validated by the app,
--   bounded here). client_ref makes a member's retried send land once.
--
-- Tenancy: forced RLS by account_id. A member reads only the threads they started; owners and admins
-- read every thread of their workspace. Only the thread's author writes to it (member and Khaga
-- messages, inside the author's own tenant scope). Platform staff never get table grants: the
-- crm_platform_support_* definers below are their only way in (EXECUTE for bodhinox_platform), and
-- each write is recorded in both audit trails without the message text.
-- Additive: new tables and functions.
SET LOCAL lock_timeout = '5s';

CREATE TABLE support_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  subject text NOT NULL CHECK (char_length(btrim(subject)) BETWEEN 1 AND 120),
  status text NOT NULL DEFAULT 'bot' CHECK (status IN ('bot','open','resolved')),
  handed_off_at timestamptz,
  last_author text NOT NULL DEFAULT 'member' CHECK (last_author IN ('member','khaga','staff')),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  member_seen_at timestamptz NOT NULL DEFAULT now(),
  staff_seen_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, id),
  -- 'open' means with the team; a thread Khaga alone answered may be resolved without ever reaching staff.
  CHECK (status <> 'open' OR handed_off_at IS NOT NULL)
);
CREATE INDEX support_conversations_member_idx ON support_conversations(account_id, user_id, last_message_at DESC);
CREATE INDEX support_conversations_staff_idx ON support_conversations(last_message_at DESC) WHERE handed_off_at IS NOT NULL;

ALTER TABLE support_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON support_conversations FOR SELECT TO bodhinox_app
  USING (account_id = app_account_id() AND (user_id = app_user_id() OR app_write_allowed('admin')));
CREATE POLICY author_insert ON support_conversations FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('viewer'));
CREATE POLICY author_update ON support_conversations FOR UPDATE TO bodhinox_app
  USING (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('viewer'))
  WITH CHECK (account_id = app_account_id() AND user_id = app_user_id() AND app_write_allowed('viewer'));
GRANT SELECT ON support_conversations TO bodhinox_app;
GRANT INSERT (account_id, user_id, subject) ON support_conversations TO bodhinox_app;
GRANT UPDATE (status, handed_off_at, last_author, last_message_at, member_seen_at, resolved_at, updated_at)
  ON support_conversations TO bodhinox_app;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON support_conversations
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE support_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL DEFAULT NULLIF(current_setting('app.account_id', true),'')::uuid
    REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  author text NOT NULL CHECK (author IN ('member','khaga','staff')),
  user_id uuid,
  staff_email text CHECK (staff_email IS NULL OR char_length(staff_email) BETWEEN 3 AND 254),
  body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000),
  annotations jsonb CHECK (annotations IS NULL OR (jsonb_typeof(annotations) = 'array'
    AND jsonb_array_length(annotations) BETWEEN 1 AND 30 AND octet_length(annotations::text) <= 64000)),
  article_ids text[] CHECK (article_ids IS NULL OR cardinality(article_ids) <= 5),
  -- A Khaga message the app shows in the member's language: no answer in the help, AI unavailable, handed off.
  notice text CHECK (notice IS NULL OR notice IN ('no_answer','unavailable','handed_off')),
  client_ref uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, conversation_id) REFERENCES support_conversations(account_id, id) ON DELETE CASCADE,
  CHECK ((author = 'member') = (user_id IS NOT NULL)),
  CHECK ((author = 'staff') = (staff_email IS NOT NULL)),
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
-- The author writes their own messages and Khaga's answers to them; never a staff message.
CREATE POLICY author_insert ON support_messages FOR INSERT TO bodhinox_app
  WITH CHECK (account_id = app_account_id() AND app_write_allowed('viewer')
    AND ((author = 'member' AND user_id = app_user_id()) OR (author = 'khaga' AND user_id IS NULL))
    AND EXISTS (SELECT 1 FROM support_conversations c WHERE c.account_id = support_messages.account_id
      AND c.id = support_messages.conversation_id AND c.user_id = app_user_id()));
GRANT SELECT ON support_messages TO bodhinox_app;
GRANT INSERT (account_id, conversation_id, author, user_id, body, annotations, article_ids, notice, client_ref)
  ON support_messages TO bodhinox_app;

DO $$ BEGIN
  EXECUTE format('CREATE POLICY platform_owner ON support_conversations FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
  EXECUTE format('CREATE POLICY platform_owner ON support_messages FOR ALL TO %I USING (true) WITH CHECK (true)', current_user);
END $$;

-- ------------------------------------------------------------------ console (platform staff)
-- Handed-off threads, newest activity first. p_filter: 'waiting' (open, the member wrote last),
-- 'open', 'resolved' or 'all'. Keyset by last_message_at.
CREATE FUNCTION crm_platform_support_inbox(p_filter text, p_before timestamptz, p_limit integer)
RETURNS TABLE(id uuid, account_id uuid, account_name text, member_name text, member_email text, subject text,
  status text, last_author text, last_message_at timestamptz, handed_off_at timestamptz, unread boolean, message_count integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT c.id, c.account_id, a.name, u.full_name, u.email, c.subject, c.status, c.last_author, c.last_message_at,
    c.handed_off_at, (c.last_author = 'member' AND (c.staff_seen_at IS NULL OR c.staff_seen_at < c.last_message_at)),
    (SELECT count(*)::int FROM support_messages m WHERE m.account_id = c.account_id AND m.conversation_id = c.id)
  FROM support_conversations c
  JOIN accounts a ON a.id = c.account_id
  LEFT JOIN auth_users u ON u.id = c.user_id
  WHERE c.handed_off_at IS NOT NULL
    AND (p_before IS NULL OR c.last_message_at < p_before)
    AND CASE COALESCE(p_filter, 'all')
      WHEN 'waiting' THEN c.status = 'open' AND c.last_author = 'member'
      WHEN 'open' THEN c.status = 'open'
      WHEN 'resolved' THEN c.status = 'resolved'
      ELSE true END
  ORDER BY c.last_message_at DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
$$;
REVOKE ALL ON FUNCTION crm_platform_support_inbox(text, timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_support_inbox(text, timestamptz, integer) TO bodhinox_platform;

-- Threads waiting on staff, for the console's nav badge.
CREATE FUNCTION crm_platform_support_waiting() RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT count(*)::int FROM support_conversations c
  WHERE c.handed_off_at IS NOT NULL AND c.status = 'open' AND c.last_author = 'member'
$$;
REVOKE ALL ON FUNCTION crm_platform_support_waiting() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_support_waiting() TO bodhinox_platform;

-- One handed-off thread with its messages (at most the latest 200), marked seen by staff.
CREATE FUNCTION crm_platform_support_thread(p_conversation uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c support_conversations; result jsonb;
BEGIN
  SELECT * INTO c FROM support_conversations s WHERE s.id = p_conversation AND s.handed_off_at IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_conversation' USING ERRCODE = '22023'; END IF;
  UPDATE support_conversations s SET staff_seen_at = now() WHERE s.id = c.id;
  SELECT jsonb_build_object(
    'id', c.id, 'accountId', c.account_id, 'accountName', a.name, 'memberName', u.full_name, 'memberEmail', u.email,
    'subject', c.subject, 'status', c.status, 'lastAuthor', c.last_author, 'lastMessageAt', c.last_message_at,
    'handedOffAt', c.handed_off_at, 'createdAt', c.created_at,
    'messages', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'author', m.author, 'body', m.body,
        'annotations', m.annotations, 'articleIds', to_jsonb(m.article_ids), 'notice', m.notice, 'staffEmail', m.staff_email, 'createdAt', m.created_at)
        ORDER BY m.created_at, m.id)
      FROM (SELECT * FROM support_messages x WHERE x.account_id = c.account_id AND x.conversation_id = c.id
        ORDER BY x.created_at DESC, x.id DESC LIMIT 200) m), '[]'::jsonb))
  INTO result
  FROM accounts a LEFT JOIN auth_users u ON u.id = c.user_id
  WHERE a.id = c.account_id;
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_support_thread(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_support_thread(uuid) TO bodhinox_platform;

-- A staff reply: the thread becomes 'open' with staff last; audited without the text.
CREATE FUNCTION crm_platform_support_reply(p_conversation uuid, p_admin_email text, p_body text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c support_conversations; email text := lower(trim(p_admin_email)); result uuid;
BEGIN
  IF email IS NULL OR char_length(email) < 3 THEN RAISE EXCEPTION 'invalid_staff_email' USING ERRCODE = '22023'; END IF;
  IF p_body IS NULL OR char_length(btrim(p_body)) < 1 OR char_length(p_body) > 4000 THEN
    RAISE EXCEPTION 'invalid_support_message' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO c FROM support_conversations s WHERE s.id = p_conversation AND s.handed_off_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_conversation' USING ERRCODE = '22023'; END IF;
  INSERT INTO support_messages(account_id, conversation_id, author, staff_email, body)
    VALUES (c.account_id, c.id, 'staff', email, btrim(p_body)) RETURNING id INTO result;
  UPDATE support_conversations s SET status = 'open', resolved_at = NULL, last_author = 'staff', last_message_at = now(),
    staff_seen_at = now() WHERE s.id = c.id;
  PERFORM crm_platform_audit(email, 'support.replied', c.account_id, c.id::text, NULL,
    jsonb_build_object('message', result, 'chars', char_length(btrim(p_body))));
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION crm_platform_support_reply(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_support_reply(uuid, text, text) TO bodhinox_platform;

-- Staff mark a handed-off thread resolved or open again; audited.
CREATE FUNCTION crm_platform_support_set_status(p_conversation uuid, p_admin_email text, p_status text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE c support_conversations; email text := lower(trim(p_admin_email));
BEGIN
  IF email IS NULL OR char_length(email) < 3 THEN RAISE EXCEPTION 'invalid_staff_email' USING ERRCODE = '22023'; END IF;
  IF p_status IS NULL OR p_status NOT IN ('open','resolved') THEN RAISE EXCEPTION 'invalid_support_status' USING ERRCODE = '22023'; END IF;
  SELECT * INTO c FROM support_conversations s WHERE s.id = p_conversation AND s.handed_off_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_conversation' USING ERRCODE = '22023'; END IF;
  IF c.status = p_status THEN RETURN; END IF;
  UPDATE support_conversations s SET status = p_status,
    resolved_at = CASE WHEN p_status = 'resolved' THEN now() END WHERE s.id = c.id;
  PERFORM crm_platform_audit(email, 'support.' || p_status, c.account_id, c.id::text, NULL, '{}'::jsonb);
END $$;
REVOKE ALL ON FUNCTION crm_platform_support_set_status(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_platform_support_set_status(uuid, text, text) TO bodhinox_platform;
