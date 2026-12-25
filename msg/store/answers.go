package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// answersKept is after how long an answer goes that nobody was given again.
const answersKept = 7 * 24 * time.Hour

// KeepAnswer, Answer and DropAnswer are of what the directory of the deployment said. They
// name no tenant, since that is what is looked up by them.
func (s *Store) KeepAnswer(ctx context.Context, name string, sealed []byte) error {
	_, err := s.pool.Exec(ctx, `INSERT INTO directory_answers (name, sealed, at) VALUES ($1, $2, now())
		ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed, at = excluded.at`, name, sealed)
	return err
}

// Answer is nil when there is none.
func (s *Store) Answer(ctx context.Context, name string) (sealed []byte, at time.Time, err error) {
	err = s.pool.QueryRow(ctx, `SELECT sealed, at FROM directory_answers WHERE name = $1`, name).Scan(&sealed, &at)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return sealed, at, err
}

func (s *Store) DropAnswer(ctx context.Context, name string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM directory_answers WHERE name = $1`, name)
	return err
}

func (s *Store) dropOldAnswers(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM directory_answers WHERE at < now() - $1::interval`, answersKept)
	return err
}
