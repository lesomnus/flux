package store

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/lesomnus/flux/msg/session"
)

// Users tells the site's own ids of those participants of a tenant that it vouched for.
// Somebody who is anonymous, erased or was never here is not in the answer.
//
// The id of a participant is derived from it, so one that is remembered is never wrong.
func (s *Store) Users(ctx context.Context, tenant string, ids []string) (map[string]string, error) {
	out := make(map[string]string, len(ids))
	var missing []string
	for _, id := range ids {
		if user, ok := s.users.get(participantKey{tenant, id}); ok {
			out[id] = user
		} else {
			missing = append(missing, id)
		}
	}
	if len(missing) == 0 {
		return out, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT id, subject FROM participants WHERE tenant = $1 AND id = ANY($2) AND kind = 'user'`, tenant, missing)
	if err != nil {
		return out, err
	}
	var id, user string
	_, err = pgx.ForEachRow(rows, []any{&id, &user}, func() error {
		out[id] = user
		s.users.put(participantKey{tenant, id}, user)
		return nil
	})
	return out, err
}

// knowUser remembers the site's own id of somebody who writes, for [Store.Users].
func (s *Store) knowUser(k participantKey, p *session.Participant) {
	if p.Kind == session.KindUser && p.Subject != "" {
		s.users.put(k, p.Subject)
	}
}
