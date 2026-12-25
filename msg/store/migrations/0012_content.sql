-- Previews of links, polls, custom emoji, and messages that end.

ALTER TABLE events
    -- What was sent of a message beside its text, and what a vote is for: store.Extra.
    ADD COLUMN extra jsonb,
    -- The votes of a poll by the number of the option, `voters`, and `closed_at`.
    ADD COLUMN tally jsonb,
    -- What the last m.preview says of the links of a message.
    ADD COLUMN previews json,
    ADD COLUMN expires_at timestamptz;

-- One standing vote per (sender, poll), and the previews of a message, of which there may be
-- several. It is one index since every insert pays for each there is, whatever it is of.
CREATE UNIQUE INDEX events_about ON events (room_id, target, sender_id, (CASE WHEN type = 'm.preview' THEN seq ELSE 0 END))
    WHERE type IN ('m.vote', 'm.preview') AND NOT redacted;

-- Messages that end. For the same reason this is no index of events.
CREATE TABLE expiring (
    room_id    bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    event_id   uuid   NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (room_id, event_id)
);
CREATE INDEX expiring_due ON expiring (expires_at);

-- Messages whose links are to be looked at.
CREATE TABLE preview_jobs (
    room_id    bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    event_id   uuid   NOT NULL,
    tenant     text   NOT NULL,
    board      text   NOT NULL,
    attempts   integer NOT NULL DEFAULT 0,
    -- When to look at it, or to look again should who took it not be heard of.
    next_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (room_id, event_id)
);
CREATE INDEX preview_jobs_due ON preview_jobs (next_at);
CREATE INDEX preview_jobs_board ON preview_jobs (tenant, board);

-- What a page said of itself, for all of a tenant. Null is one that said nothing.
CREATE TABLE preview_pages (
    tenant     text  NOT NULL,
    url_hash   bytea NOT NULL,
    preview    json,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (tenant, url_hash)
);
CREATE INDEX preview_pages_expire ON preview_pages (expires_at);

-- An empty board is every board of the tenant. The id is that of the row in files, which
-- has the image removed when it is not used any more.
CREATE TABLE emoji (
    tenant     text NOT NULL,
    board      text NOT NULL DEFAULT '',
    name       text NOT NULL,
    id         uuid NOT NULL UNIQUE,
    type       text NOT NULL,
    size       bigint NOT NULL,
    width      integer NOT NULL,
    height     integer NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant, board, name)
);
