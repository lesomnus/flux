package api

import (
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/store"
)

// refuseRestricted refuses an event of the type while the tenant of the board may not
// write. Taking something back goes on, by whoever may: it is what a moderator who takes
// part does, and it leaves less than there was.
func refuseRestricted(b *directory.Board, typ string) error {
	if b.Restricted == "" || typ == store.TypeRedaction {
		return nil
	}
	return &apiError{Code: "restricted", Message: "nothing can be written on this site for now", Reason: b.Restricted}
}
