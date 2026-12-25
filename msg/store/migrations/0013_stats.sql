-- Analytics: counts by UTC day that msg/stats fills in from what is stored already. No
-- send writes any of it.

-- How far the log of a room is counted.
CREATE TABLE stats_cursors (
    room_id bigint PRIMARY KEY REFERENCES rooms (id) ON DELETE CASCADE,
    seq     bigint NOT NULL
);

-- The same for tables whose rows have an id, and when things were as of.
CREATE TABLE stats_marks (
    name text        PRIMARY KEY,
    id   bigint      NOT NULL DEFAULT 0,
    at   timestamptz
);

-- The row with an empty board is the whole tenant, as people are not the sum of those of
-- the boards.
CREATE TABLE stats_days (
    tenant             text NOT NULL,
    board              text NOT NULL,
    day                date NOT NULL,
    -- Replies are among the messages, and so are those that were removed since.
    messages           bigint NOT NULL DEFAULT 0,
    anonymous_messages bigint NOT NULL DEFAULT 0,
    replies            bigint NOT NULL DEFAULT 0,
    reactions          bigint NOT NULL DEFAULT 0,
    -- Polls are among the messages. A vote that is changed is two.
    polls              bigint NOT NULL DEFAULT 0,
    votes              bigint NOT NULL DEFAULT 0,
    files              bigint NOT NULL DEFAULT 0,
    file_bytes         bigint NOT NULL DEFAULT 0,
    -- Different people who wrote a message, and those of them who were never seen before.
    users              bigint NOT NULL DEFAULT 0,
    anonymous          bigint NOT NULL DEFAULT 0,
    new_users          bigint NOT NULL DEFAULT 0,
    new_anonymous      bigint NOT NULL DEFAULT 0,
    held               bigint NOT NULL DEFAULT 0,
    approved           bigint NOT NULL DEFAULT 0,
    rejected           bigint NOT NULL DEFAULT 0,
    reported           bigint NOT NULL DEFAULT 0,
    dismissed          bigint NOT NULL DEFAULT 0,
    -- By somebody else, and by who wrote it.
    removed            bigint NOT NULL DEFAULT 0,
    withdrawn          bigint NOT NULL DEFAULT 0,
    peak_sockets       bigint NOT NULL DEFAULT 0,
    -- Messages by the hour, from 0 to 23.
    hours              bigint[] NOT NULL DEFAULT array_fill(0::bigint, ARRAY[24]),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    -- Whether stats_rooms and stats_writers have only the first of the day.
    trimmed            boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant, board, day)
);
CREATE INDEX stats_days_untrimmed ON stats_days (updated_at) WHERE NOT trimmed;
CREATE INDEX stats_days_tenants ON stats_days (day) WHERE board = '';

-- No conversations: they are in the totals only.
CREATE TABLE stats_rooms (
    tenant    text   NOT NULL,
    board     text   NOT NULL,
    day       date   NOT NULL,
    -- Refers to nothing: a room that is gone is left out when it is read.
    room_id   bigint NOT NULL,
    messages  bigint NOT NULL,
    reactions bigint NOT NULL,
    PRIMARY KEY (tenant, board, day, room_id)
);

-- Everybody who wrote on a day, for as long as they have to be told apart, and then those
-- users who wrote the most. An empty board is the whole tenant.
CREATE TABLE stats_writers (
    tenant         text    NOT NULL,
    board          text    NOT NULL,
    day            date    NOT NULL,
    participant_id text    NOT NULL,
    identified     boolean NOT NULL,
    -- Without those in conversations, so it may be 0.
    messages       bigint  NOT NULL,
    PRIMARY KEY (tenant, board, day, participant_id)
);
CREATE INDEX stats_writers_participant ON stats_writers (participant_id);

-- Every server adds the sockets it has to the row of the minute.
CREATE TABLE stats_sockets (
    minute  timestamptz NOT NULL,
    tenant  text        NOT NULL,
    board   text        NOT NULL,
    sockets bigint      NOT NULL,
    PRIMARY KEY (minute, tenant, board)
);
