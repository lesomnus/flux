-- Against abuse: slow mode, shadow bans, and what a board does about newcomers, floods
-- and robots.

-- Seconds between two messages of one participant. Null follows the board, 0 is off.
ALTER TABLE rooms ADD COLUMN slow_mode integer;
-- Made for the message of somebody who is shadow banned. Until there is something in its
-- log it is in no list of readers, as its name would be.
ALTER TABLE rooms ADD COLUMN shadow boolean NOT NULL DEFAULT false;

-- What is held by a shadow ban (cause 'shadow') is shown to its sender as if it were in
-- the log, where it would be at this seq.
ALTER TABLE held ADD COLUMN seq bigint;

-- What staff set over what the directory says of a board: an object with the settings
-- that differ.
CREATE TABLE board_guards (
    tenant     text NOT NULL,
    board      text NOT NULL,
    settings   json NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant, board)
);
