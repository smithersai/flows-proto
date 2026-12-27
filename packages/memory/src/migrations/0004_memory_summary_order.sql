-- Existing messages keep their previous (at_ms, id) order.
ALTER TABLE memory_messages ADD COLUMN is_summary INTEGER NOT NULL DEFAULT 0;
