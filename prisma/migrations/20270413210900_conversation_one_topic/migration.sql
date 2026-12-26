-- A04 (198): at most one topic label per chat, for every way a label is added or moved. A label that is no topic costs one lookup.
--   A member adds a topic (the app role)          the chat's other topic is removed: the new choice replaces it.
--   A rule or the AI adds one (the worker role)   skipped when the chat has another topic.
--   A merge of two contacts moves one (UPDATE)    skipped when the kept chat has another topic; the row goes with the merged chat.
-- The chat's row is locked first, so two writers follow one another and the second one sees what the first one did. The merge
-- and the inbound job lock the same row, so there is no second lock to deadlock with. Chats that already have two topics (a
-- label became one later) are only corrected at their next change. Not tied to the switch: topics stay topics when it is off.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210900_conversation_one_topic, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION conversation_label_links_one_topic() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM conversation_labels l WHERE l.account_id = NEW.account_id AND l.id = NEW.label_id AND l.is_topic) THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM conversations c WHERE c.account_id = NEW.account_id AND c.id = NEW.conversation_id FOR NO KEY UPDATE;
  IF TG_OP = 'INSERT' AND current_user = 'bodhinox_app' THEN
    DELETE FROM conversation_label_links x USING conversation_labels l
      WHERE x.account_id = NEW.account_id AND x.conversation_id = NEW.conversation_id AND x.label_id <> NEW.label_id
        AND l.account_id = x.account_id AND l.id = x.label_id AND l.is_topic;
  ELSIF EXISTS (SELECT 1 FROM conversation_label_links x JOIN conversation_labels l ON l.account_id = x.account_id AND l.id = x.label_id
      WHERE x.account_id = NEW.account_id AND x.conversation_id = NEW.conversation_id AND x.label_id <> NEW.label_id AND l.is_topic) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION conversation_label_links_one_topic() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION conversation_label_links_one_topic() TO bodhinox_app, bodhinox_auth, bodhinox_worker;

CREATE TRIGGER conversation_label_links_one_topic BEFORE INSERT OR UPDATE OF conversation_id ON conversation_label_links -- additive-exception: BEFORE ROW trigger, brief SHARE ROW EXCLUSIVE lock (lock_timeout 5s), no scan
  FOR EACH ROW EXECUTE FUNCTION conversation_label_links_one_topic();
COMMIT;
