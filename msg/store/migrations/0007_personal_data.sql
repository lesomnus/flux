-- What finds everything of one participant, to export or to erase it.

-- Reactions are not in events_sender, for the lists of staff to skip them.
CREATE INDEX events_sender_reactions ON events (sender_id, ts) WHERE type = 'm.reaction';
CREATE INDEX held_participant ON held (sender_id, id);
CREATE INDEX reports_participant ON reports (participant_id, id);
CREATE INDEX files_participant ON files (sender_id, id);

-- What people called the actor then, null when nobody said.
ALTER TABLE staff_log ADD COLUMN actor_name text;
