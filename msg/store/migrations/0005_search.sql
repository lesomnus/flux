-- Search, for the boards that want it.

-- The boards that are searched. One is here from when a server first sees it with the
-- feature on until what it had in search_messages is erased.
CREATE TABLE search_boards (
    id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant      text   NOT NULL,
    board       text   NOT NULL,
    since       timestamptz NOT NULL DEFAULT now(),
    -- The last room whose messages of before `since` are in, and when all were.
    room_cursor bigint NOT NULL DEFAULT 0,
    filled_at   timestamptz,
    -- When the feature was seen to be off. Nothing is added from then on.
    off_at      timestamptz,
    UNIQUE (tenant, board)
);

-- The messages of those boards, redacted ones aside. What a row is made of is in
-- msg/search: pairs of characters, and " b<board_id>" and " r<room_id>", so that the
-- index finds within a board or a room.
CREATE TABLE search_messages (
    room_id  bigint  NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    seq      bigint  NOT NULL,
    board_id integer NOT NULL,
    ts       timestamptz NOT NULL,
    grams    tsvector NOT NULL,
    PRIMARY KEY (room_id, seq)
);
CREATE INDEX search_messages_recent ON search_messages (board_id, ts, room_id, seq);
-- New rows wait in a list that is merged once it is this many kB. A longer one makes
-- sends cheaper on the whole, and the send that has to merge it slower.
CREATE INDEX search_messages_grams ON search_messages USING gin (grams)
    WITH (fastupdate = on, gin_pending_list_limit = 512);
