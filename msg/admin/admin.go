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

// Any asks one after the other until one knows the credential. When none does and
// one of them could not tell, that is an outage.
type Any []Authenticator

func (as Any) Authenticate(ctx context.Context, credential string) (*Caller, error) {
	failed := ErrUnauthenticated
	for _, a := range as {
		c, err := a.Authenticate(ctx, credential)
		if err == nil {
			return c, nil
		}
		if !errors.Is(err, ErrUnauthenticated) {
			failed = err
		}
	}
	return nil, failed
}

// Role is what a member of a tenant's staff may do. An admin may do all that a
// moderator may.
type Role string

const (
	RoleModerator Role = "moderator"
	RoleAdmin     Role = "admin"
)

func (r Role) Valid() bool { return r == RoleModerator || r == RoleAdmin }

// Caller is either one of the staff of one tenant or an operator of the
// deployment, who sees every tenant.
type Caller struct {
	// ID names the credential in the staff log.
	ID string
	// Name is what people call them, for the staff log. It may be empty.
	Name     string
	Operator bool
	// Tenant is empty for an operator.
	Tenant string
	// Role is what they may do in the tenants they see. An operator without one is an
	// admin.
	Role Role
}

// Sees reports whether the tenant is any business of the caller.
func (c *Caller) Sees(tenant string) bool {
	return c.Operator || c.Tenant != "" && c.Tenant == tenant
}

// Has reports whether the caller has the role, wherever it has any.
func (c *Caller) Has(r Role) bool {
	has := c.EffectiveRole()
	return has.Valid() && (has == r || has == RoleAdmin)
}

func (c *Caller) EffectiveRole() Role {
	if c.Operator && c.Role == "" {
		return RoleAdmin
	}
	return c.Role
}

// String is how the staff log names the caller.
func (c *Caller) String() string {
	if c.Operator {
		return "operator/" + c.ID
	}
	return "staff/" + c.ID
}
