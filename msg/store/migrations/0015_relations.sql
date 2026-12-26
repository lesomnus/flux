-- The events that relate to one: who reacted, the edits, and custom events with a target. With a key,
-- as when somebody looks whose a reaction is, a page is read in order; without, all are sorted.
-- It has only what still holds, and the condition is that of relates in relations.go, word for
-- word, or it is not used. Votes are left out, for who voted may be secret and nobody asks for
-- them here: a poll with many of them pays nothing.
CREATE INDEX events_related ON events (room_id, target, key, seq)
    WHERE target IS NOT NULL AND NOT redacted AND (type IN ('m.reaction', 'm.edit') OR type NOT LIKE 'm.%');
