// Package admin says who may use the administration API.
package admin

import (
	"context"
	"errors"
)

// ErrUnauthenticated says that the credential is nobody's. Any other error of an
// [Authenticator] is an outage, and is not taken for a "no".
var ErrUnauthenticated = errors.New("admin: unauthenticated")

// Authenticator finds whose a bearer credential is. It is asked on every call, so
// an implementation that asks over a network is expected to cache.
type Authenticator interface {
	Authenticate(ctx context.Context, credential string) (*Caller, error)
}

// Role is what a member of a tenant's staff may do. An admin may do all that a
// moderator may.
type Role string

const (
	RoleModerator Role = "moderator"
	RoleAdmin     Role = "admin"
)

func (r Role) Valid() bool { return r == RoleModerator || r == RoleAdmin }

// Caller is either one of the staff of one tenant or the operator of the
// deployment, who may do everything to every tenant.
type Caller struct {
	// ID names the credential in the staff log.
	ID       string
	Operator bool
	// Tenant and Role are empty for the operator.
	Tenant string
	Role   Role
}

// Sees reports whether the tenant is any business of the caller.
func (c *Caller) Sees(tenant string) bool {
	return c.Operator || c.Tenant != "" && c.Tenant == tenant
}

// Has reports whether the caller has the role, wherever it has any.
func (c *Caller) Has(r Role) bool {
	return c.Operator || c.Role.Valid() && (c.Role == r || c.Role == RoleAdmin)
}

// String is how the staff log names the caller.
func (c *Caller) String() string {
	if c.Operator {
		return "operator/" + c.ID
	}
	return "staff/" + c.ID
}
