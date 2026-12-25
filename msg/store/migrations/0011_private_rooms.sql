-- Rooms that only their members get to know of, and direct messages, which are such
-- rooms as well.

ALTER TABLE rooms
    -- 'open' or 'members'; null follows the board.
    ADD COLUMN access     text,
    -- For how many people a conversation was opened, 0 for a room that is none.
    ADD COLUMN direct     integer NOT NULL DEFAULT 0,
    -- Members read from where they joined, and not what came before.
    ADD COLUMN since_join boolean NOT NULL DEFAULT false,
    ADD COLUMN title      text NOT NULL DEFAULT '';
CREATE INDEX rooms_private ON rooms (tenant, board) WHERE access = 'members';

CREATE TABLE room_members (
    room_id        bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    participant_id text   NOT NULL,
    tenant         text   NOT NULL,
    -- 'member' or 'owner'
    role           text   NOT NULL,
    -- The first seq that was written after they joined.
    joined_seq     bigint NOT NULL,
    joined_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id, participant_id)
);
CREATE INDEX room_members_participant ON room_members (participant_id, room_id);
CREATE INDEX room_members_tenant ON room_members (tenant);

-- Who does not want to hear from whom, on all boards of the tenant.
CREATE TABLE blocks (
    tenant         text NOT NULL,
    participant_id text NOT NULL,
    blocked_id     text NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant, participant_id, blocked_id)
);
CREATE INDEX blocks_blocked ON blocks (tenant, blocked_id);
