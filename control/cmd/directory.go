package cmd

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/protobuf-orm/ent/dialect/sql"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/timestamppb"
	"uuid"

	"github.com/lesomnus/payday/config"
	"github.com/lesomnus/payday/grpcx"
	"github.com/lesomnus/payday/web"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/billing"
	"github.com/lesomnus/flux/control/internal/ent"
	entboard "github.com/lesomnus/flux/control/internal/ent/board"
	"github.com/lesomnus/flux/control/internal/ent/entitlement"
	entkey "github.com/lesomnus/flux/control/internal/ent/operatorkey"
	enttenant "github.com/lesomnus/flux/control/internal/ent/tenant"
	entsecret "github.com/lesomnus/flux/control/internal/ent/tenantsecret"
	entusage "github.com/lesomnus/flux/control/internal/ent/tenantusage"
)

const (
	// changesOverlap is how far before now an answer of GetChanges says to go on
	// from. A row is stamped before its transaction commits, so one that commits
	// within this of its stamp is not missed.
	changesOverlap = 10 * time.Second
	// changesMax is how many of a kind one answer lists before it says "all".
	changesMax = 1000
)

// directory answers the message server. It reads the database with no wall in
// between, which is right for one reader: whoever holds the listener's token.
type directory struct {
	app.UnimplementedDirectoryServiceServer
	db     *ent.Client
	pass   *passes
	mirror *billing.Mirror
}

// Directory is the handler of the directory's own listener: the one service,
// behind the one credential.
func (s *Server) Directory(ctx context.Context, c DirectoryConfig) (http.Handler, error) {
	tokens, err := c.tokens()
	if err != nil {
		return nil, err
	}

	timeout := c.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	chain := grpcx.Serving(ctx, grpcx.WithDeadline(timeout)).WithUnary(bearing(tokens))
	g := Stop.NewServer(chain.ServerOptions()...)
	app.RegisterDirectoryServiceServer(g, &directory{db: s.Ent, pass: newPasses(tokens), mirror: s.Mirror})

	return web.New(config.ServerConfig{Http: config.HttpConfig{Addr: c.Addr, AllowWeb: true}}, g)
}

// bearing lets in whoever presents one of the tokens. A credential of anybody
// else's -- a session, a staff key -- is not looked at, so it is refused as
// nothing at all is.
func bearing(tokens []string) grpc.UnaryServerInterceptor {
	digests := make([][sha256.Size]byte, len(tokens))
	for i, t := range tokens {
		digests[i] = sha256.Sum256([]byte(t))
	}

	return func(ctx context.Context, req any, info *grpc.UnaryServerInfo, next grpc.UnaryHandler) (any, error) {
		ok := 0
		md, _ := metadata.FromIncomingContext(ctx)
		for _, v := range md.Get("authorization") {
			t, is := strings.CutPrefix(v, "Bearer ")
			if !is {
				continue
			}
			d := sha256.Sum256([]byte(t))
			for i := range digests {
				ok |= subtle.ConstantTimeCompare(d[:], digests[i][:])
			}
		}
		if ok != 1 {
			return nil, status.Error(codes.Unauthenticated, "the directory answers to its own token")
		}

		return next(ctx, req)
	}
}

func notThere(what string) error { return status.Errorf(codes.NotFound, "%s not found", what) }

// read tells a row that is not there from a database that did not answer, whose
// words stay here.
func read(err error, what string) error {
	switch {
	case err == nil:
		return nil
	case ent.IsNotFound(err):
		return notThere(what)
	default:
		return status.Errorf(codes.Unavailable, "%s: the directory cannot read its database: %s", what, "try again")
	}
}

func (d *directory) tenant(ctx context.Context, id uuid.UUID) (*ent.Tenant, []byte, error) {
	t, err := d.db.Tenant.Query().Where(enttenant.IdEQ(id), enttenant.DateClosedIsNil()).Only(ctx)
	if err != nil {
		return nil, nil, read(err, "tenant")
	}
	v, err := d.db.TenantSecret.Query().Where(entsecret.TenantIdEQ(id)).Only(ctx)
	if err != nil {
		return nil, nil, read(err, "tenant")
	}

	return t, v.Anonymous, nil
}

func (d *directory) GetTenant(ctx context.Context, req *app.DirectoryGetTenantRequest) (*app.DirectoryTenant, error) {
	id, err := uuid.Parse(req.GetId())
	if err != nil {
		return nil, notThere("tenant")
	}
	t, secret, err := d.tenant(ctx, id)
	if err != nil {
		return nil, err
	}

	g, err := d.mirror.Gates(ctx, id)
	if err != nil {
		return nil, read(err, "tenant")
	}

	return app.DirectoryTenant_builder{
		Id: t.Id.String(), Alias: t.Alias, AnonymousSecret: secret,
		Restricted: restricted(g), Webhooks: g.Webhooks,
	}.Build(), nil
}

// restricted is why nothing may be written, or nothing.
func restricted(g billing.Gates) string {
	if g.Readonly {
		return "billing"
	}

	return ""
}

func (d *directory) GetBoard(ctx context.Context, req *app.DirectoryGetBoardRequest) (*app.DirectoryBoard, error) {
	id, err := uuid.Parse(req.GetId())
	if err != nil {
		return nil, notThere("board")
	}
	b, err := d.db.Board.Query().Where(entboard.IdEQ(id), entboard.DateErasedIsNil()).Only(ctx)
	if err != nil {
		return nil, read(err, "board")
	}
	_, secret, err := d.tenant(ctx, b.TenantId)
	if err != nil {
		if status.Code(err) == codes.NotFound {
			return nil, notThere("board")
		}

		return nil, err
	}

	// What is not granted is off, whatever the board says: a grant that ends writes no
	// board anew. Messages that wait go on waiting, since nobody would have looked at
	// them otherwise.
	g, err := d.mirror.Gates(ctx, b.TenantId)
	if err != nil {
		return nil, read(err, "board")
	}

	drawn := render(b.Render)
	return app.DirectoryBoard_builder{
		Id:           b.Id.String(),
		Tenant:       b.TenantId.String(),
		Preset:       word(app.Preset(b.Preset).String()),
		Anonymity:    word(app.Anonymity(b.Anonymity).String()),
		PublicRead:   b.PublicRead,
		Write:        word(app.Who(b.Write).String()),
		React:        word(app.Who(b.React).String()),
		Pin:          named(app.Pinners(b.Pin), "PINNERS_"),
		UserIds:      b.UserIds,
		PresenceList: named(app.PresenceList(b.PresenceList), "PRESENCE_LIST_"),
		Origins:      b.Origins.GetItems(),
		Retention: app.DirectoryRetention_builder{
			MaxAgeSeconds: b.Retention.GetMaxAgeSeconds(),
			MaxEvents:     b.Retention.GetMaxEvents(),
			MaxBytes:      b.Retention.GetMaxBytes(),
		}.Build(),
		Features: app.DirectoryFeatures_builder{
			Typing:   b.Features.GetTyping(),
			Presence: b.Features.GetPresence(),
			RoomList: b.Features.GetRoomList(),
			Files:    b.Features.GetFiles() && g.Files && !g.Restricted,
			Search:   b.Features.GetSearch() && g.Search,

			Notifications: b.Features.GetNotifications(),
		}.Build(),
		Limits: app.DirectoryLimits_builder{
			Participant: b.Limits.GetParticipant(),
			Room:        b.Limits.GetRoom(),
		}.Build(),
		Moderation:      moderation(b.Moderation),
		Files:           files(b.Files),
		Notifications:   notifications(b.Notifications),
		Render:          drawn,
		Content:         drawn, // Deprecated: for message servers from before v0.1.0, until v0.2.0.
		Access:          named(b.MemberRooms.GetAccess(), "ROOM_ACCESS_"),
		MemberRooms:     memberRooms(b.MemberRooms),
		Direct:          direct(b.Direct),
		AnonymousSecret: secret,
		Restricted:      restricted(g),
		Webhooks:        g.Webhooks,
		DateUpdated:     timestamppb.New(b.DateUpdated),
	}.Build(), nil
}

// moderation is a board's as the message server reads it, which takes a missing
// value for its default and an empty rate for a mistake. A board of before there was
// any has nil.
func moderation(v *app.Moderation) *app.DirectoryModeration {
	o := app.DirectoryModeration_builder{
		Mode: "none", Reports: "anyone", HideAfter: v.GetHideAfter(), MaxLinks: v.GetMaxLinks(), Repeat: "off",
	}.Build()
	if m := v.GetMode(); m != app.ModerationMode_MODERATION_MODE_UNSPECIFIED {
		o.SetMode(strings.ToLower(strings.TrimPrefix(m.String(), "MODERATION_MODE_")))
	}
	if r := v.GetReports(); r != app.Reporters_REPORTERS_UNSPECIFIED {
		o.SetReports(word(r.String()))
	}
	if r := v.GetRepeat(); r != "" {
		o.SetRepeat(r)
	}

	return o
}

// files are nothing for a board of before there were any, which is the message
// server's defaults.
func files(v *app.Files) *app.DirectoryFiles {
	o := app.DirectoryFiles_builder{MaxBytes: v.GetMaxBytes(), MaxCount: v.GetMaxCount(), Types: v.GetTypes()}.Build()
	if u := v.GetUpload(); u != app.Who_WHO_UNSPECIFIED {
		o.SetUpload(word(u.String()))
	}

	return o
}

// notifications are nothing for a board of before there were any, as files are.
func notifications(v *app.Notifications) *app.DirectoryNotifications {
	o := app.DirectoryNotifications_builder{
		AutoFollow: v.GetAutoFollow(), WindowSeconds: v.GetWindowSeconds(), PauseSeconds: v.GetPauseSeconds(),
		Daily: v.GetDaily(), Snippet: v.GetSnippet(), DigestHour: v.GetDigestHour(),
	}.Build()
	if l := v.GetLevel(); l != app.NotifyLevel_NOTIFY_LEVEL_UNSPECIFIED {
		o.SetLevel(strings.ToLower(strings.TrimPrefix(l.String(), "NOTIFY_LEVEL_")))
	}

	return o
}

// render is nothing for a board of before there was any, as files are.
func render(v *app.Render) *app.DirectoryRender {
	o := app.DirectoryRender_builder{Images: v.GetImages(), Previews: v.GetPreviews(), Reactions: v.GetReactions()}.Build()
	if f := v.GetFormat(); f != app.BodyFormat_BODY_FORMAT_UNSPECIFIED {
		o.SetFormat(strings.ToLower(strings.TrimPrefix(f.String(), "BODY_FORMAT_")))
	}
	if i := v.GetPreviewImages(); i != app.PreviewImages_PREVIEW_IMAGES_UNSPECIFIED {
		o.SetPreviewImages(strings.ToLower(strings.TrimPrefix(i.String(), "PREVIEW_IMAGES_")))
	}
	if p := v.GetPolls(); p != app.Pollers_POLLERS_UNSPECIFIED {
		o.SetPolls(word(p.String()))
	}
	if w := v.GetVote(); w != app.Who_WHO_UNSPECIFIED {
		o.SetVote(word(w.String()))
	}

	return o
}

// memberRooms are nothing for a board of before there were any, as files are.
func memberRooms(v *app.MemberRooms) *app.DirectoryMemberRooms {
	return app.DirectoryMemberRooms_builder{Create: named(v.GetCreate(), "ROOM_MAKERS_"), Max: v.GetMax()}.Build()
}

// direct is nothing for a board of before there was any, as files are.
func direct(v *app.Direct) *app.DirectoryDirect {
	return app.DirectoryDirect_builder{
		From: named(v.GetFrom(), "DIRECT_FROM_"), Anonymous: v.GetAnonymous(), MaxPeople: v.GetMaxPeople(), Staff: named(v.GetStaff(), "DIRECT_STAFF_"),
	}.Build()
}

// named is an enum value without its prefix as the message server spells it, and empty
// for one that is not said.
func named(v fmt.Stringer, prefix string) string {
	if v, _ := strings.CutPrefix(v.String(), prefix); v != "UNSPECIFIED" {
		return strings.ToLower(v)
	}
	return ""
}

// word is an enum value as the message server spells it: WHO_ANYONE is anyone.
func word(v string) string {
	_, v, _ = strings.Cut(v, "_")
	return strings.ToLower(v)
}

var algs = map[app.KeyAlg]string{
	app.KeyAlg_KEY_ALG_EDDSA: "EdDSA",
	app.KeyAlg_KEY_ALG_ES256: "ES256",
	app.KeyAlg_KEY_ALG_RS256: "RS256",
	app.KeyAlg_KEY_ALG_HS256: "HS256",
}

func (d *directory) GetKey(ctx context.Context, req *app.DirectoryGetKeyRequest) (*app.DirectoryKey, error) {
	id, err := uuid.Parse(req.GetKid())
	if err != nil {
		return nil, notThere("key")
	}
	k, err := d.db.OperatorKey.Query().Where(entkey.IdEQ(id), entkey.DateErasedIsNil()).Only(ctx)
	if err != nil {
		return nil, read(err, "key")
	}
	if _, _, err := d.tenant(ctx, k.TenantId); err != nil {
		if status.Code(err) == codes.NotFound {
			return nil, notThere("key")
		}

		return nil, err
	}

	var secret []byte
	if k.Secret != nil {
		secret = *k.Secret
	}

	return app.DirectoryKey_builder{
		Kid:       k.Id.String(),
		Tenant:    k.TenantId.String(),
		Alg:       algs[app.KeyAlg(k.Alg)],
		PublicKey: k.PublicKey,
		Secret:    secret,
		Boards:    k.Boards,
	}.Build(), nil
}

func (d *directory) GetChanges(ctx context.Context, req *app.DirectoryGetChangesRequest) (*app.DirectoryChanges, error) {
	// Read before the rows are, so that what is written meanwhile is in the next.
	next := timestamppb.New(time.Now().Add(-changesOverlap))
	if req.GetSince() == nil {
		return app.DirectoryChanges_builder{Next: next}.Build(), nil
	}
	if err := req.GetSince().CheckValid(); err != nil {
		return nil, status.Errorf(codes.InvalidArgument, "since: %s", err)
	}
	since := req.GetSince().AsTime()

	// Erased rows are among them: an erasure is a write.
	boards, err := d.db.Board.Query().Where(entboard.DateUpdatedGTE(since)).
		Order(entboard.ByDateUpdated(sql.OrderDesc())).Limit(changesMax + 1).Select(entboard.FieldId).All(ctx)
	if err != nil {
		return nil, read(err, "changes")
	}
	keys, err := d.db.OperatorKey.Query().Where(entkey.DateUpdatedGTE(since)).
		Order(entkey.ByDateUpdated(sql.OrderDesc())).Limit(changesMax + 1).Select(entkey.FieldId).All(ctx)
	if err != nil {
		return nil, read(err, "changes")
	}
	tenants, err := d.db.Tenant.Query().Where(enttenant.DateUpdatedGTE(since)).
		Limit(changesMax + 1).Select(enttenant.FieldId).All(ctx)
	if err != nil {
		return nil, read(err, "changes")
	}
	secrets, err := d.db.TenantSecret.Query().Where(entsecret.DateUpdatedGTE(since)).
		Limit(changesMax + 1).Select(entsecret.FieldTenantId).All(ctx)
	if err != nil {
		return nil, read(err, "changes")
	}
	gates, err := d.gates(ctx, since)
	if err != nil {
		return nil, read(err, "changes")
	}
	if max(len(boards), len(keys), len(tenants), len(secrets), len(gates)) > changesMax {
		return app.DirectoryChanges_builder{Next: next, All: true}.Build(), nil
	}

	o := app.DirectoryChanges_builder{Next: next}
	for _, v := range boards {
		o.Boards = append(o.Boards, v.Id.String())
	}
	for _, v := range keys {
		o.Keys = append(o.Keys, v.Id.String())
	}
	seen := map[uuid.UUID]bool{}
	for _, v := range tenants {
		seen[v.Id] = true
	}
	for _, v := range secrets {
		seen[v.TenantId] = true
	}
	for _, id := range gates {
		seen[id] = true
	}
	for id := range seen {
		o.Tenants = append(o.Tenants, id.String())
	}

	return o.Build(), nil
}

// gates are the tenants that may do something else than they might then: a grant was
// written, began or ended, the last two of which write nothing.
func (d *directory) gates(ctx context.Context, since time.Time) ([]uuid.UUID, error) {
	if d.mirror == nil {
		return nil, nil
	}
	now := time.Now()
	rows, err := d.db.Entitlement.Query().Where(entitlement.Or(
		entitlement.DateUpdatedGTE(since),
		entitlement.And(entitlement.DateEffectiveGTE(since), entitlement.DateEffectiveLTE(now)),
		entitlement.And(entitlement.DateExpiredGTE(since), entitlement.DateExpiredLTE(now)),
	)).Limit(changesMax + 1).Select(entitlement.FieldTenantId).All(ctx)
	if err != nil {
		return nil, err
	}
	arrived, err := d.db.TenantUsage.Query().Where(entusage.DateArrivedGTE(since)).
		Limit(changesMax + 1).Select(entusage.FieldTenantId).All(ctx)
	if err != nil {
		return nil, err
	}

	ids := make([]uuid.UUID, 0, len(rows)+len(arrived))
	for _, v := range rows {
		ids = append(ids, v.TenantId)
	}
	for _, v := range arrived {
		ids = append(ids, v.TenantId)
	}

	return ids, nil
}

func (d *directory) GetStaff(_ context.Context, req *app.DirectoryGetStaffRequest) (*app.DirectoryStaff, error) {
	v, ok := d.pass.read(req.GetPass())
	if !ok {
		return nil, notThere("staff")
	}

	return app.DirectoryStaff_builder{
		Holder:      v.Holder,
		HolderAlias: v.Alias,
		HolderName:  v.Name,
		Tenant:      v.Tenant,
		Operator:    v.Operator,
		Moderate:    v.Moderate,
		Administer:  v.Administer,
		DateExpired: timestamppb.New(time.Unix(v.Expires, 0)),
	}.Build(), nil
}
