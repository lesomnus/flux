package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/admin"
	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
	"github.com/lesomnus/flux/msg/store"
)

const (
	maxAdminRequest = 16 << 10
	maxReason       = 1000

	// deleteTimeout is longer than others since a room goes with all its events.
	deleteTimeout = time.Minute
)

// staffCall is what a call of the administration API starts from.
type staffCall struct {
	*http.Request
	w      http.ResponseWriter
	caller *admin.Caller
	// tenant is the one the call is about. It is set by [Server.staffTenant] and
	// [Server.staffBoard] alone, which check it against the credential.
	tenant string
	// board is nil for a call about a tenant.
	board *directory.Board
}

// boardID is the board that the call is held to, or empty for one about the whole tenant.
// It is what the store takes for either.
func (c *staffCall) boardID() string {
	if c.board == nil {
		return ""
	}
	return c.board.ID
}

// scope is the board that a call is about, given the one that its query or body names, if
// any. A call about a board may name that one again, and no other.
func (c *staffCall) scope(named string) (string, error) {
	of := c.boardID()
	switch {
	case of == "":
		return named, nil
	case named != "" && named != of:
		return "", refuse("invalid", "the call is about the board in its path")
	}
	return of, nil
}

func (c *staffCall) room() (store.RoomKey, error) {
	k := store.RoomKey{Tenant: c.tenant, Board: c.board.ID, Room: c.PathValue("room")}
	return k, checkRoom(k.Room)
}

func (c *staffCall) decode(v any) error { return decode(c.w, c.Request, maxAdminRequest, v) }

// staffFunc answers a call. A nil answer is 204, and [answered] is none, since the call
// has written its own.
type staffFunc func(ctx context.Context, c *staffCall) (any, error)

func (s *Server) adminRoutes() {
	const (
		tenant = "/v1/admin/tenants/{tenant}"
		board  = "/v1/admin/boards/{board}"
		room   = board + "/rooms/{room}"
		person = "/participants/{participant}" // of a tenant or a board
	)
	staff := func(pattern string, role admin.Role, h staffFunc) {
		s.mux.HandleFunc(pattern, s.staff(role, h))
	}
	ofTenant := func(pattern string, role admin.Role, h staffFunc) { staff(pattern, role, s.staffTenant(h)) }
	ofBoard := func(pattern string, role admin.Role, h staffFunc) { staff(pattern, role, s.staffBoard(h)) }
	// What is stored with its board can be asked for of the tenant or of one board.
	ofBoth := func(method, path string, role admin.Role, h staffFunc) {
		ofTenant(method+tenant+path, role, h)
		ofBoard(method+board+path, role, h)
	}
	operator := func(pattern string, h staffFunc) { staff(pattern, admin.RoleAdmin, operatorOnly(h)) }

	staff("GET /v1/admin/me", admin.RoleModerator, s.adminMe)

	ofBoard("GET "+board+"/rooms", admin.RoleModerator, s.adminRooms)
	ofBoard("GET "+room, admin.RoleModerator, s.adminRoom)
	ofBoard("PATCH "+room, admin.RoleModerator, s.adminSetRoom)
	ofBoard("DELETE "+room, admin.RoleAdmin, s.adminDeleteRoom)
	ofBoard("GET "+room+"/presence", admin.RoleModerator, s.adminPresence)
	ofBoard("GET "+room+"/members", admin.RoleModerator, s.adminMembers)
	ofBoard("POST "+room+"/members", admin.RoleAdmin, s.adminSetMembers)
	ofBoard("POST "+board+"/direct", admin.RoleAdmin, s.adminDirect)
	ofBoard("GET "+room+"/events", admin.RoleModerator, s.adminEvents)
	ofBoard("POST "+room+"/import", admin.RoleAdmin, s.adminImport)
	ofBoard("POST "+room+"/events/{event}/redact", admin.RoleModerator, s.adminRedact)
	ofBoard("POST "+room+"/events/{event}/dismiss", admin.RoleModerator, s.adminDismiss)
	ofBoard("POST "+room+"/events/{event}/pin", admin.RoleModerator, s.adminPin(store.TypePin))
	ofBoard("POST "+room+"/events/{event}/unpin", admin.RoleModerator, s.adminPin(store.TypeUnpin))
	ofBoard("GET "+board+"/filters", admin.RoleModerator, s.adminFilters)
	ofBoard("POST "+board+"/filters", admin.RoleModerator, s.adminAddFilters)
	ofBoard("DELETE "+board+"/filters/{id}", admin.RoleModerator, s.adminDeleteFilter)
	ofBoard("GET "+board+"/usage", admin.RoleModerator, s.adminUsage)
	ofBoard("GET "+board+"/analytics", admin.RoleModerator, s.adminStatsDays)
	ofBoard("GET "+board+"/analytics/rooms", admin.RoleModerator, s.adminStatsRooms)
	ofBoard("GET "+board+"/analytics/writers", admin.RoleModerator, s.adminStatsWriters)

	ofBoth("GET ", "/grants", admin.RoleModerator, s.adminGrants)
	ofBoth("POST ", "/grants", admin.RoleAdmin, s.adminGrant)
	ofBoth("DELETE ", "/grants/{id}", admin.RoleAdmin, s.adminRevoke)
	ofBoth("GET ", "/bans", admin.RoleModerator, s.adminBans)
	ofBoth("POST ", "/bans", admin.RoleModerator, s.adminBan)
	ofBoth("DELETE ", "/bans/{id}", admin.RoleModerator, s.adminUnban)
	ofTenant("GET "+tenant+"/participants", admin.RoleModerator, s.adminParticipants)
	ofBoth("GET ", person, admin.RoleModerator, s.adminParticipant)
	ofBoth("GET ", person+"/events", admin.RoleModerator, s.adminParticipantEvents)
	ofTenant("POST "+tenant+person+"/export", admin.RoleAdmin, s.adminExportParticipant)
	ofTenant("POST "+tenant+person+"/erase", admin.RoleAdmin, s.adminErase)
	ofTenant("POST "+tenant+"/export", admin.RoleAdmin, s.adminExport)
	ofTenant("GET "+tenant+"/usage", admin.RoleModerator, s.adminUsage)
	ofTenant("GET "+tenant+"/analytics", admin.RoleModerator, s.adminStatsDays)
	ofTenant("GET "+tenant+"/analytics/rooms", admin.RoleModerator, s.adminStatsRooms)
	ofTenant("GET "+tenant+"/analytics/writers", admin.RoleModerator, s.adminStatsWriters)
	ofTenant("GET "+tenant+"/log", admin.RoleAdmin, s.adminLog)

	ofBoth("GET ", "/search", admin.RoleModerator, s.adminSearch)
	ofBoth("GET ", "/reports", admin.RoleModerator, s.adminReports)
	ofBoth("GET ", "/held", admin.RoleModerator, s.adminHeld)
	ofBoth("POST ", "/held/approve", admin.RoleModerator, s.adminApprove)
	ofBoth("POST ", "/held/reject", admin.RoleModerator, s.adminReject)
	ofBoth("GET ", "/webhooks", admin.RoleAdmin, s.adminWebhooks)
	ofBoth("POST ", "/webhooks", admin.RoleAdmin, s.adminAddWebhook)
	ofBoth("PATCH ", "/webhooks/{id}", admin.RoleAdmin, s.adminSetWebhook)
	ofBoth("DELETE ", "/webhooks/{id}", admin.RoleAdmin, s.adminDeleteWebhook)
	ofBoth("POST ", "/webhooks/{id}/test", admin.RoleAdmin, s.adminTestWebhook)
	ofBoth("GET ", "/webhooks/{id}/deliveries", admin.RoleAdmin, s.adminDeliveries)

	s.guardRoutes(ofBoard, ofTenant)

	operator("GET /v1/admin/tenants", s.adminTenants)
	operator("GET /v1/admin/usage", s.adminDeploymentUsage)
	operator("GET /v1/admin/analytics", s.adminDeploymentStatsDays)
	operator("GET /v1/admin/analytics/tenants", s.adminStatsTenants)
	operator("GET /v1/admin/stats", s.adminStats)
	operator("DELETE "+tenant+"/data", s.adminPurge)
}

// staff finds out who calls, and that they have the role.
func (s *Server) staff(role admin.Role, h staffFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// Any page may ask: it has to have the credential, and there are no cookies.
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Expose-Headers", "Retry-After")
		w.Header().Set("Cache-Control", "no-store")

		// A change is not cut short when the client leaves, so that it is told to
		// other processes once it is made.
		ctx := r.Context()
		if r.Method != http.MethodGet {
			ctx = context.WithoutCancel(ctx)
		}
		timeout := opTimeout
		if r.Method == http.MethodDelete {
			timeout = deleteTimeout
		}
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()

		out, err := func() (any, error) {
			caller, err := s.authenticate(ctx, bearer(r))
			if err != nil {
				return nil, err
			}
			if !caller.Has(role) {
				return nil, refuse("forbidden", "it takes the role "+string(role))
			}
			return h(store.WithActorName(ctx, caller.Name), &staffCall{Request: r, w: w, caller: caller})
		}()
		switch {
		case err != nil:
			s.fail(w, r, err)
		case out == nil:
			w.WriteHeader(http.StatusNoContent)
		case out == answered:
		default:
			reply(w, out)
		}
	}
}

func (s *Server) authenticate(ctx context.Context, credential string) (*admin.Caller, error) {
	if credential == "" || s.Admin == nil {
		return nil, refuse("unauthenticated", "a credential of staff is needed")
	}
	c, err := s.Admin.Authenticate(ctx, credential)
	if errors.Is(err, admin.ErrUnauthenticated) {
		return nil, refuse("unauthenticated", "the credential is not good")
	}
	return c, err
}

// staffTenant is for calls that name a tenant. One that is not the caller's is
// answered like one that does not exist. All of these calls are about the whole tenant,
// whatever they can be narrowed down by, so they are not for a credential of some boards:
// it has those of [Server.staffBoard].
func (s *Server) staffTenant(h staffFunc) staffFunc {
	return func(ctx context.Context, c *staffCall) (any, error) {
		id := c.PathValue("tenant")
		if !c.caller.Sees(id) {
			return nil, refuse("not_found", "no such tenant")
		}
		if len(c.caller.Boards) > 0 {
			return nil, refuse("forbidden", "the credential is for some boards of the tenant alone")
		}
		if _, err := s.Directory.Tenant(ctx, id); errors.Is(err, directory.ErrNotFound) {
			return nil, refuse("not_found", "no such tenant")
		} else if err != nil {
			return nil, err
		}
		c.tenant = id
		return h(ctx, c)
	}
}

// staffBoard is for calls that name a board, whose tenant is the directory's say. One that
// the credential is not for is answered like one that does not exist.
func (s *Server) staffBoard(h staffFunc) staffFunc {
	return func(ctx context.Context, c *staffCall) (any, error) {
		id := c.PathValue("board")
		b, err := s.boardOf(ctx, id, func(tenant string) bool { return c.caller.Sees(tenant) && c.caller.Boards.Covers(id) })
		if err != nil {
			return nil, err
		}
		c.board, c.tenant = b, b.Tenant
		return h(ctx, c)
	}
}

func (s *Server) boardOf(ctx context.Context, id string, tenant func(string) bool) (*directory.Board, error) {
	b, err := s.Directory.Board(ctx, id)
	if errors.Is(err, directory.ErrNotFound) || err == nil && !tenant(b.Tenant) {
		return nil, refuse("not_found", "no such board")
	}
	return b, err
}

func operatorOnly(h staffFunc) staffFunc {
	return func(ctx context.Context, c *staffCall) (any, error) {
		if !c.caller.Operator {
			return nil, refuse("forbidden", "it is for the operator")
		}
		return h(ctx, c)
	}
}

func (s *Server) adminMe(_ context.Context, c *staffCall) (any, error) {
	out := map[string]any{"id": c.caller.ID, "operator": c.caller.Operator, "tenant": nil, "role": c.caller.EffectiveRole(), "boards": nil}
	if !c.caller.Operator {
		out["tenant"] = c.caller.Tenant
	}
	if len(c.caller.Boards) > 0 {
		out["boards"] = c.caller.Boards
	}
	return out, nil
}

func (c *staffCall) limit() (int, error) {
	return readLimit(c.Request)
}

// page is a page of a list under its name.
func page(name string, rows any, next string, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	out := map[string]any{name: rows}
	if next != "" {
		out["next"] = next
	}
	return out, nil
}

// optional tells a field that is null from one that is not there.
type optional[T any] struct {
	set bool
	v   *T
}

func (o *optional[T]) UnmarshalJSON(raw []byte) error {
	o.set = true
	return json.Unmarshal(raw, &o.v)
}

var participantPattern = regexp.MustCompile(`^p_[a-z2-7]{26}$`)

// subjectOf reads the participant that a body names, by its id or by the site's id
// of the user, who need not have written anything yet.
func subjectOf(tenant, participant, user string) (string, error) {
	switch {
	case participant != "" && user != "":
		return "", refuse("invalid", "give participant or user, not both")
	case user != "":
		return session.ParticipantID(tenant, session.KindUser, user), nil
	case participantPattern.MatchString(participant):
		return participant, nil
	}
	return "", refuse("invalid", "participant is not a participant id")
}

// place checks the board and the room that a body names.
func (s *Server) place(ctx context.Context, c *staffCall, board, room string) error {
	if board == "" {
		if room != "" {
			return refuse("invalid", "a room needs its board")
		}
		return nil
	}
	if _, err := s.boardOf(ctx, board, func(t string) bool { return t == c.tenant }); err != nil {
		return err
	}
	if room == "" {
		return nil
	}
	return checkRoom(room)
}

func checkReason(reason string) error {
	if len(reason) > maxReason || !utf8.ValidString(reason) || strings.ContainsRune(reason, 0) {
		return refuse("invalid", "reason is over 1000 bytes, or not text")
	}
	return nil
}

func (c *staffCall) id() (int64, error) {
	id, err := strconv.ParseInt(c.PathValue("id"), 10, 64)
	if err != nil {
		return 0, refuse("not_found", "no such id")
	}
	return id, nil
}

func nonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
