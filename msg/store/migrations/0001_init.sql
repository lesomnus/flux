-- A room is found by the name its site gave it and referred to by its id.
CREATE TABLE rooms (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant     text   NOT NULL,
    board      text   NOT NULL,
    key        text   NOT NULL,
    head_seq   bigint NOT NULL DEFAULT 0,
    floor_seq  bigint NOT NULL DEFAULT 1,
    -- Sum of events.size, maintained with head_seq. A sweep subtracts what it removes.
    bytes      bigint NOT NULL DEFAULT 0,
    -- Overrides of the board's policy; null follows the board.
    write_policy text,
    react_policy text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant, board, key)
-- Every send updates the row in place; free space in the page keeps it a HOT update.
) WITH (fillfactor = 70);

CREATE TABLE participants (
    tenant     text NOT NULL,
    id         text NOT NULL,
    kind       text NOT NULL,
    subject    text NOT NULL,
    name       text NOT NULL,
    first_seen timestamptz NOT NULL DEFAULT now(),
    last_seen  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant, id)
);

CREATE TABLE events (
    room_id     bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    seq         bigint NOT NULL,
    id          uuid   NOT NULL,
    type        text   NOT NULL,
    ts          timestamptz NOT NULL,
    sender_id   text   NOT NULL,
    sender_kind text   NOT NULL,
    sender_name text   NOT NULL,
    body        text,
    -- json, not jsonb: it is handed back as it came and never looked into.
    content     json,
    target      uuid,
    thread      uuid,
    reply_to    uuid,
    key         text,
    relates_to  uuid,
    size        integer NOT NULL,

    -- The summary of the events that target this one, written in their transactions.
    edited_seq     bigint,
    edited_body    text,
    edited_content json,
    redacted       boolean NOT NULL DEFAULT false,
    reactions      jsonb   NOT NULL DEFAULT '{}',
    reply_count    integer NOT NULL DEFAULT 0,
    score          integer NOT NULL DEFAULT 0,

    PRIMARY KEY (room_id, seq),
    CONSTRAINT events_id UNIQUE (room_id, id)
);

CREATE INDEX events_top_level ON events (room_id, seq)
    WHERE type = 'm.message' AND thread IS NULL;
CREATE INDEX events_top_score ON events (room_id, score, seq)
    WHERE type = 'm.message' AND thread IS NULL;
CREATE INDEX events_thread ON events (room_id, thread, seq)
    WHERE type = 'm.message' AND thread IS NOT NULL;
CREATE INDEX events_edits ON events (room_id, target)
    WHERE type = 'm.edit';
-- One standing reaction per (sender, target, key).
CREATE UNIQUE INDEX events_reaction ON events (room_id, target, sender_id, key)
    WHERE type = 'm.reaction' AND NOT redacted;

CREATE TABLE read_markers (
    room_id        bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    participant_id text   NOT NULL,
    seq            bigint NOT NULL,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id, participant_id)
);
