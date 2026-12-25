// Package billing is what a tenant may do, as the billing service's grants say it:
// levyan's, of which this database holds a copy (docs/billing.md).
package billing

import (
	"context"
	"time"

	"github.com/protobuf-orm/ent/dialect"
	"uuid"

	"github.com/lesomnus/payday/entitle"
	"github.com/lesomnus/payday/pdid"

	"github.com/lesomnus/flux/control/internal/ent"
	entusage "github.com/lesomnus/flux/control/internal/ent/tenantusage"
	"github.com/lesomnus/flux/control/server/pd"
)

// The keys that flux reads. One that is not granted is not had.
const (
	Files    = "flux.files"
	Search   = "flux.search"
	Webhooks = "flux.webhooks"
	Holds    = "flux.holds"

	// Limits that are told of and never refuse.
	QuotaEvents     = "flux.quota.events"
	QuotaEventBytes = "flux.quota.event_bytes"
	QuotaFileBytes  = "flux.quota.file_bytes"
	QuotaBoards     = "flux.quota.boards"

	// What levyan gives a tenant nobody pays for.
	Restricted = "flux.restricted"
	Readonly   = "flux.readonly"
)

// The meters flux reports, as a product of levyan has to have them.
const (
	MeterEvents     = "flux.events"
	MeterEventBytes = "flux.event_bytes"
	MeterFileBytes  = "flux.file_bytes"
	MeterBoards     = "flux.boards"
)

// Gates is what a tenant may do.
type Gates struct {
	Files, Search, Webhooks, Holds bool

	// Restricted is that nothing is begun that makes a bill larger: no new board, no
	// feature turned on, no files.
	Restricted bool
	// Readonly is that nothing is written.
	Readonly bool

	// Nil is no quota.
	Events, EventBytes, FileBytes, Boards *int64
}

// Open is where nobody bills, or has not begun to.
var Open = Gates{Files: true, Search: true, Webhooks: true, Holds: true}

// Of is what the grants of one tenant come to at a moment.
func Of(rows []entitle.Row, at time.Time) Gates {
	has := func(key string) bool { return entitle.Decide(key, rows, at).Value.Has() }
	quota := func(key string) *int64 {
		if n, ok := entitle.Decide(key, rows, at).Value.Number(); ok {
			return &n
		}

		return nil
	}

	return Gates{
		Files: has(Files), Search: has(Search), Webhooks: has(Webhooks), Holds: has(Holds),
		Restricted: has(Restricted), Readonly: has(Readonly),
		Events: quota(QuotaEvents), EventBytes: quota(QuotaEventBytes), FileBytes: quota(QuotaFileBytes), Boards: quota(QuotaBoards),
	}
}

// Mirror reads the copy. A nil one is a deployment that bills nobody: everything is
// allowed, whatever an earlier copy left behind.
type Mirror struct{ drv dialect.Driver }

func NewMirror(drv dialect.Driver) *Mirror { return &Mirror{drv} }

// Gates is what the tenant may do now: everything, until the billing service has been
// told of it, since before that there is nobody who could have granted anything.
func (m *Mirror) Gates(ctx context.Context, tenant uuid.UUID) (Gates, error) {
	if m == nil {
		return Open, nil
	}
	arrived, err := ent.NewClient(ent.Driver(m.drv)).TenantUsage.Query().
		Where(entusage.TenantIdEQ(tenant), entusage.DateArrivedNotNil()).Exist(ctx)
	if err != nil || !arrived {
		return Open, err
	}
	rows, err := pd.Entitlements(m.drv).Rows(ctx, pdid.Id(tenant), "", false)
	if err != nil {
		return Gates{}, err
	}

	return Of(rows, time.Now()), nil
}
