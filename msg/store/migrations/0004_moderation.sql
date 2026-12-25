-- Reports, messages that wait for staff, blocklists and webhooks.

-- Overrides of the board's; null follows the board.
ALTER TABLE rooms ADD COLUMN moderation text;

-- Shown to its sender and to staff only, until staff looked at the reports of it.
ALTER TABLE events ADD COLUMN held boolean NOT NULL DEFAULT false;

-- What waits to be put in the log of its room. It has no seq before that. A rejected
-- one stays for a while without its draft, so that its sender finds out.
CREATE TABLE held (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    room_id     bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    tenant      text   NOT NULL,
    board       text   NOT NULL,
    event_id    uuid   NOT NULL,
    type        text   NOT NULL,
    sender_id   text   NOT NULL,
    sender_kind text   NOT NULL,
    sender_name text   NOT NULL,
    draft       json,
    cause       text   NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    rejected_at timestamptz,
    UNIQUE (room_id, event_id)
);
CREATE INDEX held_tenant ON held (tenant, id) WHERE rejected_at IS NULL;
CREATE INDEX held_board ON held (tenant, board, id) WHERE rejected_at IS NULL;
CREATE INDEX held_sender ON held (room_id, sender_id, id);

CREATE TABLE reports (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    room_id        bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    tenant         text   NOT NULL,
    board          text   NOT NULL,
    event_id       uuid   NOT NULL,
    participant_id text   NOT NULL,
    reason         text   NOT NULL DEFAULT '',
    created_at     timestamptz NOT NULL DEFAULT now(),
    resolved_at    timestamptz,
    UNIQUE (room_id, event_id, participant_id)
);
CREATE INDEX reports_open ON reports (tenant, room_id, event_id) WHERE resolved_at IS NULL;

CREATE TABLE filters (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant     text NOT NULL,
    board      text NOT NULL,
    pattern    text NOT NULL,
    action     text NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant, board, pattern)
);

-- An empty board is every board of the tenant.
CREATE TABLE webhooks (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant        text   NOT NULL,
    board         text   NOT NULL DEFAULT '',
    url           text   NOT NULL,
    secret        text   NOT NULL,
    kinds         text[] NOT NULL,
    created_by    text   NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    -- Since when nothing but failures came of it.
    failing_since timestamptz,
    disabled_at   timestamptz,
    -- Why it is off: 'staff' or 'failing'.
    disabled_by   text,
    -- How many were not queued because too many were waiting.
    dropped       bigint NOT NULL DEFAULT 0
);
CREATE INDEX webhooks_tenant ON webhooks (tenant, id);

CREATE TABLE deliveries (
    id          uuid   PRIMARY KEY,
    webhook_id  bigint NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
    kind        text   NOT NULL,
    board       text   NOT NULL DEFAULT '',
    room        text   NOT NULL DEFAULT '',
    -- Dropped when the delivery is over.
    data        json,
    created_at  timestamptz NOT NULL DEFAULT now(),
    -- pending, delivered, failed or dropped
    state       text   NOT NULL DEFAULT 'pending',
    attempts    integer NOT NULL DEFAULT 0,
    next_at     timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    status      integer,
    error       text
);
CREATE INDEX deliveries_due ON deliveries (webhook_id, next_at) WHERE state = 'pending';
CREATE INDEX deliveries_recent ON deliveries (webhook_id, created_at, id);
CREATE INDEX deliveries_finished ON deliveries (finished_at) WHERE state <> 'pending';
