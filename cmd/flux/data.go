package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

// cliActor is who the staff log says it was, when it was somebody at a shell.
const cliActor = "operator/cli"

// openStore reads the flags of a command that needs the database and nothing else.
func openStore(ctx context.Context, fs *flag.FlagSet, args []string, getenv func(string) string, check func() error) (*store.Store, error) {
	databaseURL := fs.String("database-url", "", "PostgreSQL URL ($FLUX_DATABASE_URL)")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	if *databaseURL == "" {
		*databaseURL = getenv("FLUX_DATABASE_URL")
	}
	if *databaseURL == "" {
		return nil, errors.New("no database: set FLUX_DATABASE_URL")
	}
	if err := check(); err != nil {
		return nil, err
	}
	st, err := store.Open(ctx, *databaseURL)
	if err != nil {
		return nil, fmt.Errorf("store: %w", err)
	}
	return st, nil
}

// export is `flux export`: what `POST T/export` and `POST T/participants/{p}/export`
// answer.
func export(ctx context.Context, args []string, getenv func(string) string, out io.Writer) error {
	fs := flag.NewFlagSet("flux export", flag.ContinueOnError)
	tenant := fs.String("tenant", "", "whose data")
	participant := fs.String("participant", "", "only what there is of this participant")
	user := fs.String("user", "", "the same, by the site's own id of a user")
	st, err := openStore(ctx, fs, args, getenv, func() error {
		switch {
		case *tenant == "":
			return errors.New("no tenant: give -tenant")
		case *participant != "" && *user != "":
			return errors.New("give -participant or -user, not both")
		}
		return nil
	})
	if errors.Is(err, flag.ErrHelp) {
		return nil
	}
	if err != nil {
		return err
	}
	defer st.Close()

	who := *participant
	if *user != "" {
		who = session.ParticipantID(*tenant, session.KindUser, *user)
	}
	if err := st.LogStaff(ctx, *tenant, store.StaffAction{Actor: cliActor, Action: "export", Participant: who}); err != nil {
		return err
	}
	w := bufio.NewWriter(out)
	if who == "" {
		err = st.ExportTenant(ctx, *tenant, w, nil)
	} else {
		err = st.ExportParticipant(ctx, *tenant, who, w, nil)
	}
	return errors.Join(err, w.Flush())
}

// purge is `flux purge`: `DELETE T/data` until it is done.
func purge(ctx context.Context, args []string, getenv func(string) string, out io.Writer) error {
	fs := flag.NewFlagSet("flux purge", flag.ContinueOnError)
	tenant := fs.String("tenant", "", "whose data to remove, all of it and for good")
	confirm := fs.String("confirm", "", "the same tenant once more")
	st, err := openStore(ctx, fs, args, getenv, func() error {
		if *tenant == "" || *confirm != *tenant {
			return errors.New("to remove everything of a tenant, name it with -tenant and once more with -confirm")
		}
		return nil
	})
	if errors.Is(err, flag.ErrHelp) {
		return nil
	}
	if err != nil {
		return err
	}
	defer st.Close()

	got, err := st.PurgeTenant(ctx, *tenant, time.Time{})
	fmt.Fprintf(out, "removed %d rooms and %d events of %s\n", got.Rooms, got.Events, *tenant)
	if got.Files > 0 {
		fmt.Fprintf(out, "%d files are left to the servers to remove from where they are\n", got.Files)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "flux: not everything is gone; run it again")
	}
	return err
}
