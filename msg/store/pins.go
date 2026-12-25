package store

import (
	"context"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
)

// MaxPins is about how many messages a room has pinned.
const MaxPins = 10

// preparePin is [Store.prepare] for pins and unpins. The pins are in the row of the
// room, which the send has locked by the time the effect runs.
func (s *Store) preparePin(ctx context.Context, k RoomKey, d Draft) (effect, error) {
	var (
		typ              string
		redacted, pinned bool
		pins             int
	)
	err := s.pool.QueryRow(ctx, `
		SELECT e.type, e.redacted, e.id = ANY(r.pins), cardinality(r.pins)
		FROM rooms r JOIN events e ON e.room_id = r.id
		WHERE r.tenant = $1 AND r.board = $2 AND r.key = $3 AND e.id = $4`,
		k.Tenant, k.Board, k.Room, *d.Target).Scan(&typ, &redacted, &pinned, &pins)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, refuse("not_found", "no event %s in the room", *d.Target)
	}
	if err != nil {
		return nil, err
	}
	if d.Type == TypeUnpin {
		if !pinned {
			return nil, refuse("already", "the target is not pinned")
		}
		return func(b *pgx.Batch, room int64) {
			b.Queue(`UPDATE rooms SET pins = array_remove(pins, $2::uuid) WHERE id = $1`, room, *d.Target)
		}, nil
	}
	switch {
	case typ != TypeMessage:
		return nil, refuse("invalid", "only a message can be pinned")
	case redacted:
		return nil, refuse("invalid", "the target is redacted")
	case pinned:
		return nil, refuse("already", "the target is pinned")
	case pins >= MaxPins:
		return nil, refuse("too_large", "the room has %d pins already", pins)
	}
	return func(b *pgx.Batch, room int64) {
		// It may be pinned, redacted or removed since.
		b.Queue(`
			UPDATE rooms SET pins = array_append(array_remove(pins, $2::uuid), $2::uuid)
			WHERE id = $1 AND EXISTS (SELECT 1 FROM events WHERE room_id = $1 AND id = $2::uuid AND NOT redacted)`,
			room, *d.Target)
	}, nil
}

// Pinned reads the pinned messages of a room as [Store.Room] found it, the last
// pinned first.
func (s *Store) Pinned(ctx context.Context, r *Room) ([]*Event, error) {
	if len(r.Pins) == 0 {
		return []*Event{}, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT `+eventColumns+` FROM events
		WHERE room_id = $1 AND id = ANY($2::uuid[]) AND NOT redacted`, r.ID, r.Pins)
	if err != nil {
		return nil, err
	}
	events, err := pgx.CollectRows(rows, scanEvent)
	if err != nil {
		return nil, err
	}
	at := func(e *Event) int { return slices.Index(r.Pins, e.ID) }
	slices.SortFunc(events, func(a, b *Event) int { return at(b) - at(a) })
	return events, nil
}
