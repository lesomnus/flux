-- Who is told of what they miss, and by which browsers.

-- What a participant wants to hear of on a board; who has no row, what the board says.
CREATE TABLE notify_prefs (
    tenant         text NOT NULL,
    board          text NOT NULL,
    participant_id text NOT NULL,
    level          text NOT NULL,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant, participant_id, board)
);

-- By the name of the room, since one may be followed before anybody wrote there.
CREATE TABLE follows (
    tenant         text NOT NULL,
    board          text NOT NULL,
    participant_id text NOT NULL,
    room           text NOT NULL,
    -- False is somebody who stopped, whom writing does not make a follower again.
    following      boolean NOT NULL,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant, participant_id, board, room)
);
CREATE INDEX follows_room ON follows (tenant, board, room) WHERE following;

-- What push services know the server by, for the subscribers of one tenant (RFC 8292).
CREATE TABLE vapid_keys (
    tenant     text PRIMARY KEY,
    private    bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Browsers.
CREATE TABLE push_subscriptions (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant         text  NOT NULL,
    board          text  NOT NULL,
    participant_id text  NOT NULL,
    endpoint       text  NOT NULL,
    p256dh         bytea NOT NULL,
    auth           bytea NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    -- When it was last registered.
    seen_at        timestamptz NOT NULL DEFAULT now(),
    -- Since when nothing but failures came of it.
    failing_since  timestamptz,
    UNIQUE (tenant, board, endpoint)
);
CREATE INDEX push_subscriptions_participant ON push_subscriptions (tenant, participant_id, board);

-- That a participant is to be told of a room. What of is read from the log when it is
-- due, so that it is as the log is then. The row stays for a while after that.
CREATE TABLE notices (
    tenant         text   NOT NULL,
    board          text   NOT NULL,
    participant_id text   NOT NULL,
    room_id        bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    from_seq       bigint NOT NULL,
    -- Null when nothing waits.
    due_at         timestamptz,
    -- When the participant was last told, and up to where the log was looked at.
    sent_at        timestamptz,
    seen_seq       bigint NOT NULL DEFAULT 0,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id, participant_id)
);
CREATE INDEX notices_due ON notices (due_at) WHERE due_at IS NOT NULL;
CREATE INDEX notices_participant ON notices (tenant, participant_id);

-- How many notices a participant got in a day.
CREATE TABLE notify_days (
    tenant         text NOT NULL,
    board          text NOT NULL,
    participant_id text NOT NULL,
    day            date NOT NULL,
    sent           integer NOT NULL,
    PRIMARY KEY (tenant, participant_id, board, day)
);
CREATE INDEX notify_days_day ON notify_days (day);

-- Rooms with mentions of and replies to a participant since their last digest.
CREATE TABLE digests (
    tenant         text   NOT NULL,
    board          text   NOT NULL,
    participant_id text   NOT NULL,
    room_id        bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    from_seq       bigint NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant, participant_id, room_id)
);
CREATE INDEX digests_board ON digests (tenant, board, created_at);
CREATE INDEX digests_room ON digests (room_id);

-- Push messages on their way.
CREATE TABLE pushes (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant          text   NOT NULL,
    subscription_id bigint NOT NULL REFERENCES push_subscriptions (id) ON DELETE CASCADE,
    room_id         bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    seq             bigint NOT NULL,
    payload         bytea  NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    attempts        integer NOT NULL DEFAULT 0,
    next_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pushes_due ON pushes (next_at);
CREATE INDEX pushes_subscription ON pushes (subscription_id);
CREATE INDEX pushes_room ON pushes (room_id);
