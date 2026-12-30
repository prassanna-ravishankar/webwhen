-- When the user turned watch emails off (the unsubscribe link or settings);
-- null means on. Covers welcome and condition emails to any of their addresses,
-- not verification codes or webhooks. D1 only: not in Postgres.
ALTER TABLE users ADD COLUMN email_opted_out_at TEXT CHECK (email_opted_out_at GLOB '????-??-??T??:??:??.??????Z' AND email_opted_out_at NOT GLOB '*[^0-9:.TZ-]*');
