-- Files that messages carry. The bytes are elsewhere; this is what is known of them.

-- What readers get of the files of a message, null for none.
ALTER TABLE events ADD COLUMN files json;

CREATE TABLE files (
    id         uuid   PRIMARY KEY,
    tenant     text   NOT NULL,
    board      text   NOT NULL,
    -- The name of the room, which may not exist before the message does.
    room       text   NOT NULL,
    sender_id  text   NOT NULL,
    name       text   NOT NULL,
    type       text   NOT NULL,
    size       bigint NOT NULL,
    width      integer NOT NULL DEFAULT 0,
    height     integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- The message that carries it, in the log or waiting for staff. These refer to
    -- nothing, since the file has to be removed from its store after they are gone.
    room_id    bigint,
    event_id   uuid,
    -- When to remove it, or to try again; null for one to keep.
    remove_at  timestamptz
);
CREATE INDEX files_event ON files (room_id, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX files_waiting ON files (tenant, board, sender_id) WHERE event_id IS NULL;
CREATE INDEX files_remove ON files (remove_at) WHERE remove_at IS NOT NULL;
CREATE INDEX files_usage ON files (tenant, board) INCLUDE (size) WHERE event_id IS NOT NULL AND remove_at IS NULL;

-- Whatever takes a message away has its files removed: a redaction, retention, the
-- deletion of its room, and what is yet to be written. Events without files, which are
-- nearly all, cost the WHEN and no more.
CREATE FUNCTION flux_remove_event_files() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE files SET remove_at = now()
    WHERE room_id = OLD.room_id AND event_id = OLD.id AND remove_at IS NULL;
    RETURN NULL;
END $$;
CREATE TRIGGER events_files_deleted AFTER DELETE ON events
    FOR EACH ROW WHEN (OLD.files IS NOT NULL) EXECUTE FUNCTION flux_remove_event_files();
CREATE TRIGGER events_files_redacted AFTER UPDATE OF redacted ON events
    FOR EACH ROW WHEN (OLD.files IS NOT NULL AND NEW.redacted) EXECUTE FUNCTION flux_remove_event_files();

-- The same for what waited for staff, unless it was approved and is in the log.
CREATE FUNCTION flux_remove_held_files() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE files SET remove_at = now()
    WHERE room_id = OLD.room_id AND event_id = OLD.event_id AND remove_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM events e WHERE e.room_id = OLD.room_id AND e.id = OLD.event_id);
    RETURN NULL;
END $$;
CREATE TRIGGER held_files AFTER DELETE OR UPDATE OF rejected_at ON held
    FOR EACH ROW EXECUTE FUNCTION flux_remove_held_files();
