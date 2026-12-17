-- The watch's notes from before the move (its mem0 memories, condensed), written
-- once at cutover. The judge seeds its memory block from them when the block is
-- empty; after that the block is the notes. D1 only: not in Postgres.
ALTER TABLE tasks ADD COLUMN agent_notes TEXT;
