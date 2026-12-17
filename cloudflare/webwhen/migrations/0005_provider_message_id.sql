-- The Email Sending message id of a condition email, for tracing a delivery.
-- D1 only: not in Postgres.
ALTER TABLE notification_sends ADD COLUMN provider_message_id TEXT;
