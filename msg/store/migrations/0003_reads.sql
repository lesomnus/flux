-- What readers ask about many rooms at once.

ALTER TABLE rooms
    -- Messages kept and not redacted, maintained under the lock of the row by whatever
    -- adds, redacts or removes one.
    ADD COLUMN messages bigint NOT NULL DEFAULT 0,
    -- Ids of the messages that are pinned, the last pinned at the end.
    ADD COLUMN pins uuid[] NOT NULL DEFAULT '{}';

UPDATE rooms r SET messages = n.count
FROM (SELECT room_id, count(*) FROM events WHERE type = 'm.message' AND NOT redacted GROUP BY room_id) n
WHERE n.room_id = r.id;

-- The rooms of a participant are those with a read marker. Who writes a message gets one.
CREATE INDEX read_markers_participant ON read_markers (participant_id, room_id);
INSERT INTO read_markers (room_id, participant_id, seq)
SELECT room_id, sender_id, min(seq) FROM events WHERE type = 'm.message' GROUP BY room_id, sender_id
ON CONFLICT DO NOTHING;

-- Participant ids, null for nobody.
ALTER TABLE events ADD COLUMN mentions text[];

CREATE TABLE mentions (
    id             bigint GENERATED ALWAYS AS IDENTITY,
    tenant         text   NOT NULL,
    board          text   NOT NULL,
    participant_id text   NOT NULL,
    room_id        bigint NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    seq            bigint NOT NULL,
    PRIMARY KEY (tenant, board, participant_id, id)
);
CREATE INDEX mentions_event ON mentions (room_id, seq);
