package cli

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/lesomnus/xli"
	"github.com/lesomnus/xli/flg"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/lesomnus/payday/pdid"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/cmd"
)

// NewCmdSeed puts a board and a shared secret in a tenant, straight into the
// database, for a development stack somebody can try at once.
func NewCmdSeed(c *cmd.Config) *xli.Command {
	return &xli.Command{
		Name:  "seed",
		Brief: "put a demo board and key in a tenant, for development",

		Flags: flg.Flags{
			&flg.String{Name: "tenant", Brief: "the alias of the tenant, which is waited for"},
			&flg.String{Name: "board", Brief: "the alias of the board"},
			&flg.String{Name: "board-id", Brief: "its id; made if not said"},
			&flg.String{Name: "kid", Brief: "the id of an HS256 key; none is made if not said"},
			&flg.String{Name: "secret", Brief: "that key's secret, 32 characters or more"},
		},

		Handler: xli.OnRun(func(ctx context.Context, self *xli.Command, _ xli.Next) error {
			get := func(name string) string {
				v, _ := flg.Find[string](self, name)
				return v
			}
			id := func(name string) ([]byte, error) {
				v := get(name)
				if v == "" {
					return nil, nil
				}
				k, err := pdid.Parse(v)
				if err != nil {
					return nil, fmt.Errorf("--%s: %w", name, err)
				}
				return k.Bytes(), nil
			}
			tenant, board := get("tenant"), get("board")
			if tenant == "" || board == "" {
				return errors.New("--tenant and --board: say which")
			}
			boardId, err := id("board-id")
			if err != nil {
				return err
			}
			kid, err := id("kid")
			if err != nil {
				return err
			}
			if kid != nil && len(get("secret")) < 32 {
				return errors.New("--secret: 32 characters or more")
			}

			s, err := cmd.Build(ctx, *c)
			if err != nil {
				return err
			}
			defer s.Close()

			// The server writes a tenant down when it reads that roster has flux in
			// it, a moment after it starts.
			var t *app.Tenant
			for i := 0; ; i++ {
				if t, err = s.Ungated.Tenant().Get(ctx, app.TenantGetByAlias(tenant)); err == nil {
					break
				}
				if i >= 60 {
					return fmt.Errorf("tenant %q: %w", tenant, err)
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(time.Second):
				}
			}
			of := app.TenantRef_builder{Id: t.GetId()}.Build()

			b, err := s.Ungated.Board().Add(ctx, app.BoardAddRequest_builder{
				Id: boardId, Tenant: of, Alias: board, Name: board, PublicRead: true,
			}.Build())
			switch {
			case status.Code(err) == codes.AlreadyExists:
				self.Printf("board %s: there already\n", board)
			case err != nil:
				return fmt.Errorf("board: %w", err)
			default:
				k, err := pdid.From(b.GetId())
				if err != nil {
					return err
				}
				self.Printf("board %s is %s\n", board, k)
			}

			if kid == nil {
				return nil
			}
			_, err = s.Ungated.OperatorKey().Add(ctx, app.OperatorKeyAddRequest_builder{
				Id: kid, Tenant: of, Name: "demo", Alg: app.KeyAlg_KEY_ALG_HS256, Secret: []byte(get("secret")),
			}.Build())
			switch {
			case status.Code(err) == codes.AlreadyExists:
				self.Printf("key %s: there already\n", get("kid"))
			case err != nil:
				return fmt.Errorf("key: %w", err)
			default:
				self.Printf("key %s signs for it, HS256\n", get("kid"))
			}

			return nil
		}),
	}
}
