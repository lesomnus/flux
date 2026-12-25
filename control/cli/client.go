package cli

import (
	"context"

	"github.com/lesomnus/xli"

	"github.com/lesomnus/payday/pdcmd"

	"github.com/lesomnus/flux/control/cmd"
	"github.com/lesomnus/flux/control/server/pd"
)

// remote is this app's server, reached as the `client:` block says. It is asked
// when a command runs, by which time the configuration has been read.
type remote struct{ c *cmd.Config }

func (r remote) Connect(context.Context) (pdcmd.Conn, func(), error) {
	conn, err := r.c.Client.Dial()
	if err != nil {
		return nil, nil, err
	}

	return conn, func() { conn.Close() }, nil
}

// mountEntities puts a command for each RPC of each entity on root: `thing
// list`, `holder add`. See payday's `docs/guide/commands.md`.
func mountEntities(root *xli.Command, c *cmd.Config) error {
	// roster is in this binary as well, and has entities of its own.
	t, err := pdcmd.NewIn(remote{c}, pd.App)
	if err != nil {
		return err
	}

	return t.Mount(root)
}
