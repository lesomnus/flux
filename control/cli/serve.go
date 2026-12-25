package cli

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"slices"

	"github.com/lesomnus/otx/log"
	"github.com/lesomnus/xli"

	"github.com/lesomnus/payday/auth"
	"github.com/lesomnus/payday/spin"
	"github.com/lesomnus/payday/valid"

	"github.com/lesomnus/flux/control/cmd"
	entmigrate "github.com/lesomnus/flux/control/internal/ent/migrate"
	"github.com/lesomnus/flux/control/server/pd"
)

// NewCmdServe is `<app> serve`.
//
// It is the app's own and not payday's, for the reason at the top of
// `cmd/config.go`: the body of this command is the stack, and a framework that
// supplied it would be hiding the one thing a reader of an app most needs to
// see.
func NewCmdServe(c *cmd.Config) *xli.Command {
	return &xli.Command{
		Name:  "serve",
		Brief: "answer requests",

		Handler: xli.OnRun(func(ctx context.Context, _ *xli.Command, next xli.Next) error {
			// `ctx` carries the telemetry already ([observed], on the root), and
			// `grpcx` reads it off what `Build` is given.
			s, err := cmd.Build(ctx, *c)
			if err != nil {
				return err
			}
			defer cmd.Stop.Close(ctx, s.Close)

			// Who a caller is and what they may do: roster's to say, or, in a
			// checkout that asks for it by name, the caller's.
			switch {
			case c.Roster.Addr != "" && c.AuthPlain:
				return errors.New("roster and auth_plain: one says who is calling and the other believes anybody")
			case c.Roster.Addr != "":
				r, err := cmd.NewRoster(c.Roster, s.Ungated)
				if err != nil {
					return err
				}
				defer r.Close()

				s.Roster, s.Auth, s.Policy = r, r.Auth(), r.Policy()
				s.Spin = append(s.Spin, r.Spin()...)
			case c.AuthPlain:
				if err := c.PlainStaysHere(); err != nil {
					return err
				}
				s.Auth = auth.Plain() // which warns
			default:
				return errors.New("roster.addr: which roster signs people in (or, in a checkout without one, auth_plain: true)")
			}

			// Whom to ask what tenants use, if anybody.
			if v, err := s.Sampler(*c); err != nil {
				return err
			} else if v != nil {
				s.Spin = append(s.Spin, v)
			}

			// The database, before anything is served on it.
			//
			// payday owns some of this app's schema, so a field added to a
			// holder there arrives in `internal/ent` the next time this app
			// generates -- and nothing about that is loud. It compiles, the
			// tests pass against a database the tests just created, and the
			// first sign of trouble is a column that is not there in the one
			// handler that reads it.
			//
			// So one of the two happens here, and which one is the operator's
			// to say. `db.migrate: true` hands the serving process the right to
			// alter tables, which is right for development and is a thing to
			// decide on purpose; anything else and the shapes have to agree
			// already.
			if c.Db.Migrate {
				if err := Migrate(ctx, s); err != nil {
					return err
				}
				// Of what no migration makes: whether a bucket takes an
				// upload straight from a client.
				if err := s.Assets.Check(ctx); err != nil {
					return err
				}
			} else {
				// Whose the database is, which payday migrated it, and its
				// shape: every check payday knows, those a later one adds
				// among them. A warning is a thing to fix and not a reason to
				// stop serving -- refused here, the next restart would be an
				// outage until somebody had.
				warnings, err := valid.Ready(ctx, s.Db, s.Dialect, pd.App, entmigrate.Tables)
				if err != nil {
					return err
				}
				for _, v := range warnings {
					log.From(ctx).WarnContext(ctx, "db: serving over what a migration would refuse", slog.Any("err", v))
				}

				// And the files' tables, where they are kept in this database
				// (`assets.database`): made by the migration as this app's
				// are, and asked after them, so that a database that is not
				// this build's at all is told so first. And where they are in
				// a bucket, whether it takes an upload straight from a client.
				// Refused, as a missing column is: served, the first upload
				// would be what found out.
				if err := s.Assets.Check(ctx); err != nil {
					return err
				}
			}

			l, err := net.Listen("tcp", c.Server.ListenAddr())
			if err != nil {
				return err
			}

			log.From(ctx).InfoContext(ctx, "grpc", slog.String("addr", l.Addr().String()))

			// Which process of the deployment runs the loops only one of them
			// may -- the sweeps, the outbox drain -- named rather than defaulted
			// for the reason the broker is: the default would be right for one
			// replica and silently wrong for two. Built on this command's
			// context, so that what it says later -- a hold lost with its
			// connection -- is in this process's log.
			lease, err := c.Spin.Build(ctx, c.Db)
			if err != nil {
				return err
			}

			// The background work and the server, together: one that fails
			// stops the other, and a signal both, within what `cmd.Stop` says
			// a stop takes.
			return cmd.Stop.Beside(ctx,
				func(ctx context.Context) error {
					return spin.Run(ctx, slices.Values(s.Spin), spin.WithLease(lease))
				},
				func(ctx context.Context) error { return s.Serve(ctx, *c, l) },
			)
		}),
	}
}
