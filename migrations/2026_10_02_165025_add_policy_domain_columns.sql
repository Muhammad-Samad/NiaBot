-- Skip guards for scripts/migrate.py: if ALL of these already exist the
-- migration is recorded as ran without executing (fresh DB from SQL_SETUP.sql,
-- or applied by hand before the runner existed).
-- @skip-if column ncb_conversation_messages.domain
-- @skip-if column ncb_conversation_sessions.ended_at

-- Policy domain integration: record which domain handled each chat turn, and
-- add the ncb_conversation_sessions.ended_at column the app already writes.
--
-- 1. ncb_conversation_messages.domain - app.py now writes the handling domain
--    (shopping / operations / policy / menu) for every turn. Run this BEFORE
--    deploying the new code: until the column exists, every history insert
--    fails (the error is logged and the chat reply is unaffected, but those
--    turns are missing from /api/history).
--    Policy turns' RAG sources/metadata go in the existing
--    ncb_intent_logs.metadata JSON column - no change needed there.
--
-- 2. ncb_conversation_sessions.ended_at - ConversationRepository.close_session()
--    sets it when a conversation ends (goodbye flow). Without the column that
--    UPDATE fails, so sessions were never marked closed.

ALTER TABLE ncb_conversation_messages
    ADD COLUMN domain VARCHAR(32) NULL AFTER cart_action_json,
    ADD INDEX idx_domain (domain);

ALTER TABLE ncb_conversation_sessions
    ADD COLUMN ended_at DATETIME NULL DEFAULT NULL AFTER last_activity;

-- Rollback:
-- ALTER TABLE ncb_conversation_messages DROP INDEX idx_domain, DROP COLUMN domain;
-- ALTER TABLE ncb_conversation_sessions DROP COLUMN ended_at;
