package cli

// The databases this app opens: PostgreSQL, and SQLite for a checkout and for
// tests. They are imported here and not in `cmd`, so that what imports `cmd`
// carries neither.
import (
	_ "github.com/lesomnus/payday/config/dbpgx"
	_ "github.com/lesomnus/payday/config/dbsqlite3"

	// And the lease that several processes on one PostgreSQL agree by
	// (`spin.lease: postgres`), for the loops that one of them runs.
	_ "github.com/lesomnus/payday/config/leasepg"
)
