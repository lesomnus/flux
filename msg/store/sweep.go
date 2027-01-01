package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/directory"
)

// sweepLock is held by the one process of a deployment that sweeps.
const sweepLock = 0x73776565 // "swee"

// LockSweep makes the caller the only sweeper until it calls unlock. Without wait
// it returns a nil unlock when there is another one.
//
// The lock keeps servers from doing the same work twice. Sweeping without it is
// wasteful, not wrong.
func (s *Store) LockSweep(ctx context.Context, wait bool) (unlock func(), err error) {
	return s.lockAlone(ctx, sweepLock, wait)
}

func (s *Store) lockAlone(ctx context.Context, lock int64, wait bool) (unlock func(), err error) {
	// A connection of its own: one kept from the pool for the whole pass could be
	// the last one there. Closing it is what unlocks.
	cc, err := s.connConfig(ctx)
	if err != nil {
		return nil, err
	}
	conn, err := pgx.ConnectConfig(ctx, cc)
	if err != nil {
		return nil, err
	}
	unlock = func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		conn.Close(ctx)
	}
	ok := true
	if wait {
		_, err = conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, lock)
	} else {
		err = conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, lock).Scan(&ok)
	}
	if err != nil || !ok {
		unlock()
		return nil, err
	}
	return unlock, nil
}

// RoomSize is what a sweep needs to know of a room to tell whether it is over a
// limit.
type RoomSize struct {
	ID       int64
	Key      RoomKey
	HeadSeq  int64
	FloorSeq int64
	Bytes    int64
	// Oldest is when the oldest event kept was written.
	Oldest time.Time
}

// Over reports whether the room is past any of the limits.
func (r *RoomSize) Over(limits directory.Retention, now time.Time) bool {
	return limits.MaxAge > 0 && r.Oldest.Before(now.Add(-limits.MaxAge)) ||
		limits.MaxEvents > 0 && r.HeadSeq-r.FloorSeq+1 > limits.MaxEvents ||
		limits.MaxBytes > 0 && r.Bytes > limits.MaxBytes
}

// RoomSizes lists rooms of every tenant that keep something, by id, after the
// given one. The next call goes on from last, which is 0 when there are no more.
func (s *Store) RoomSizes(ctx context.Context, after int64, limit int) (rooms []RoomSize, last int64, err error) {
	// The limit is on the rooms looked at, so that empty ones cannot make a call long.
	rows, err := s.pool.Query(ctx, `
		SELECT r.id, r.tenant, r.board, r.key, r.head_seq, r.floor_seq, r.bytes, e.ts
		FROM (SELECT * FROM rooms WHERE id > $1 ORDER BY id LIMIT $2) r
		LEFT JOIN LATERAL (
			SELECT ts FROM events WHERE room_id = r.id AND seq >= r.floor_seq ORDER BY seq LIMIT 1
		) e ON true
		ORDER BY r.id`, after, limit)
	if err != nil {
		return nil, 0, err
	}
	seen := 0
	var (
		r  RoomSize
		ts *time.Time
	)
	_, err = pgx.ForEachRow(rows, []any{&r.ID, &r.Key.Tenant, &r.Key.Board, &r.Key.Room,
		&r.HeadSeq, &r.FloorSeq, &r.Bytes, &ts}, func() error {
		seen, last = seen+1, r.ID
		if ts != nil {
			r.Oldest = *ts
			rooms = append(rooms, r)
		}
		return nil
	})
	if err != nil {
		return nil, 0, err
	}
	if seen < limit {
		last = 0
	}
	return rooms, last, nil
}

// Swept is what a sweep removed.
type Swept struct {
	Events int64
	Bytes  int64
	// More says that the room may still be over a limit.
	More bool
}

// takesAlong is of an event that a sweep removes others with, wherever they are. Most
// have none, and their row tells. That of a redacted one does not, since its summary was
// dropped.
const takesAlong = `(type NOT IN ('m.reaction', 'm.edit', 'm.redaction')
	AND (score > 0 OR edited_seq IS NOT NULL OR redacted OR tally IS NOT NULL OR previews IS NOT NULL))`

// SweepRoom removes the oldest events of a room that are past any of the limits,
// with the standing reactions to them and the edits and previews of them, and moves the
// floor of the room. It removes about batch events at most; only what goes with a single
// event can make it more. Sends to the room wait meanwhile.
func (s *Store) SweepRoom(ctx context.Context, k RoomKey, limits directory.Retention, batch int) (Swept, error) {
	var out Swept
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		out = Swept{}
		// The room before its events, as a send does, or the two would deadlock.
		// Everything is decided under the lock, so sweepers at once do no harm.
		var room, head, floor, bytes int64
		var now time.Time
		err := tx.QueryRow(ctx, `
			SELECT id, head_seq, floor_seq, bytes, clock_timestamp() FROM rooms
			WHERE tenant = $1 AND board = $2 AND key = $3 FOR NO KEY UPDATE`,
			k.Tenant, k.Board, k.Room).Scan(&room, &head, &floor, &bytes, &now)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}

		// Edits and previews go with their target, so they are counted there and not again
		// when their own turn comes. Reactions and votes have no size. It is not asked with
		// EXISTS, which PostgreSQL may answer by reading the events of all rooms.
		rows, err := tx.Query(ctx, `
			SELECT e.seq, e.ts, e.score, CASE WHEN e.type IN ('m.edit', 'm.preview') AND (
					SELECT `+takesAlong+` FROM events WHERE room_id = $1 AND id = e.target) THEN 0 ELSE e.size END +
				CASE WHEN `+takesAlong+` THEN
					coalesce((SELECT sum(size) FROM events
						WHERE room_id = $1 AND type = 'm.edit' AND target = e.id), 0) +
					coalesce((SELECT sum(size) FROM events
						WHERE room_id = $1 AND type = 'm.preview' AND NOT redacted AND target = e.id), 0) ELSE 0 END
			FROM events e WHERE e.room_id = $1 AND e.seq >= $2 ORDER BY e.seq LIMIT $3`,
			room, floor, batch)
		if err != nil {
			return err
		}
		var (
			past       int64 // the last seq to go
			seen       int
			weight     int
			done       bool
			seq, size  int64
			ts         time.Time
			reactions  int
			left       = bytes
			oldestGood = now.Add(-limits.MaxAge)
		)
		_, err = pgx.ForEachRow(rows, []any{&seq, &ts, &reactions, &size}, func() error {
			seen++
			over := limits.MaxAge > 0 && ts.Before(oldestGood) ||
				limits.MaxEvents > 0 && seq <= head-limits.MaxEvents ||
				limits.MaxBytes > 0 && left > limits.MaxBytes
			weight += 1 + reactions
			switch {
			case done:
			case !over:
				done = true
			case weight > batch && past > 0:
				done, out.More = true, true
			default:
				past, left = seq, left-size
			}
			return nil
		})
		if err != nil {
			return err
		}
		if past == 0 {
			return nil
		}
		if !done && seen == batch {
			out.More = true
		}

		var (
			targets  []string
			messages int64
		)
		rows, err = tx.Query(ctx, `
			DELETE FROM events WHERE room_id = $1 AND seq <= $2
			RETURNING id::text, size, `+takesAlong+`,
				type = 'm.message' AND NOT redacted AND NOT held`, room, past)
		if err != nil {
			return err
		}
		var (
			id               string
			related, visible bool
		)
		if _, err := pgx.ForEachRow(rows, []any{&id, &size, &related, &visible}, func() error {
			out.Events++
			out.Bytes += size
			if related {
				targets = append(targets, id)
			}
			if visible {
				messages++
			}
			return nil
		}); err != nil {
			return err
		}
		if len(targets) > 0 {
			for _, which := range []string{`type = 'm.reaction' AND NOT redacted`, `type = 'm.edit'`,
				`type = 'm.vote' AND NOT redacted`, `type = 'm.preview' AND NOT redacted`} {
				rows, err := tx.Query(ctx, `
					DELETE FROM events WHERE room_id = $1 AND target = ANY($2::uuid[]) AND `+which+`
					RETURNING size`, room, targets)
				if err != nil {
					return err
				}
				if _, err := pgx.ForEachRow(rows, []any{&size}, func() error {
					out.Events++
					out.Bytes += size
					return nil
				}); err != nil {
					return err
				}
			}
		}

		for _, of := range []string{`mentions`, `search_messages`} {
			if _, err := tx.Exec(ctx, `DELETE FROM `+of+` WHERE room_id = $1 AND seq <= $2`, room, past); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `
			UPDATE rooms SET bytes = bytes - $2, messages = greatest(messages - $4, 0),
				pins = CASE WHEN pins = '{}' THEN pins ELSE ARRAY(
					SELECT p FROM unnest(pins) WITH ORDINALITY AS u (p, n)
					WHERE EXISTS (SELECT 1 FROM events WHERE room_id = $1 AND id = p) ORDER BY n) END,
				floor_seq = coalesce(
				(SELECT seq FROM events WHERE room_id = $1 AND seq > $3 ORDER BY seq LIMIT 1), head_seq + 1)
			WHERE id = $1`, room, out.Bytes, past, messages)
		return err
	})
	if err != nil {
		return Swept{}, err
	}
	if out.Events > 0 {
		s.ForgetRoom(k)
	}
	return out, nil
}
