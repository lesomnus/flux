package cli_test

import (
	"testing"

	"github.com/lesomnus/flux/control/cli"
	"github.com/lesomnus/flux/control/cmd"
)

// roster is linked into this binary as well, and its entities are not flux's commands.
func TestTheCommandsAreOfFluxsOwnEntities(t *testing.T) {
	names := map[string]bool{}
	root, err := cli.Cmd(&cmd.Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range root.Commands {
		names[c.Name] = true
	}
	if !names["board"] || names["nomination"] {
		t.Fatalf("%v", names)
	}
}
