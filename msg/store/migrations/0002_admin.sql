-- What the administration API adds.

-- A closed room takes nothing but redactions.
ALTER TABLE rooms ADD COLUMN closed boolean NOT NULL DEFAULT false;

-- Bans and mutes. An empty board is the whole tenant and an empty room the whole
-- board. Rooms are named, not referred to: they may not exist yet, or any more.
CREATE TABLE sanctions (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant         text NOT NULL,
    participant_id text NOT NULL,
    board          text NOT NULL DEFAULT '',
    room           text NOT NULL DEFAULT '',
    kind           text NOT NULL,
    reason         text NOT NULL DEFAULT '',
    created_by     text NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    expires_at     timestamptz,
    UNIQUE (tenant, participant_id, board, room, kind)
);
CREATE INDEX sanctions_tenant ON sanctions (tenant, id);

-- Roles that staff gave, on top of those a site signs into its user tokens.
CREATE TABLE grants (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant         text NOT NULL,
    participant_id text NOT NULL,
    board          text NOT NULL,
    room           text NOT NULL DEFAULT '',
    role           text NOT NULL,
    created_by     text NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant, participant_id, board, room, role)
);
CREATE INDEX grants_tenant ON grants (tenant, id);

-- Who of the staff changed what. It outlives what it is about.
CREATE TABLE staff_log (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant         text NOT NULL,
    at             timestamptz NOT NULL DEFAULT now(),
    actor          text NOT NULL,
    action         text NOT NULL,
    board          text NOT NULL DEFAULT '',
    room           text NOT NULL DEFAULT '',
    participant_id text NOT NULL DEFAULT '',
    event_id       text NOT NULL DEFAULT '',
    detail         json
);
CREATE INDEX staff_log_tenant ON staff_log (tenant, id);

-- Events written per UTC day. The row with an empty board is the whole tenant, as
-- its `active` is not the sum of the boards'.
CREATE TABLE usage_days (
    tenant text   NOT NULL,
    board  text   NOT NULL,
    day    date   NOT NULL,
    events bigint NOT NULL DEFAULT 0,
    bytes  bigint NOT NULL DEFAULT 0,
    active bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant, board, day)
);
-- Who is in `active` already. Of no use once the day is over, and dropped then.
CREATE TABLE usage_active (
    day            date NOT NULL,
    tenant         text NOT NULL,
    board          text NOT NULL,
    participant_id text NOT NULL,
    PRIMARY KEY (day, tenant, board, participant_id)
);

CREATE INDEX participants_seen ON participants (tenant, last_seen, id);
CREATE INDEX participants_name ON participants (tenant, (lower(name) COLLATE "C"), id);

-- What one participant wrote, wherever. Reactions are left out: they are many, and
-- there is nothing in them to read.
CREATE INDEX events_sender ON events (sender_id, ts) WHERE type <> 'm.reaction';
