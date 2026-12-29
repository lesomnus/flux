package cmd_test

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"slices"
	"strings"
	"testing"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	app "github.com/lesomnus/flux/control"
	"github.com/lesomnus/flux/control/cli"
)

func TestABoardSaysEveryDefaultItWasGiven(t *testing.T) {
	u := setup(t)

	v, err := u.app.Board().Add(as(t, "@acme/admin"), app.BoardAddRequest_builder{Alias: "blog"}.Build())
	u.NoError(err)
	u.Equal(u.acme.Bytes(), v.GetTenant().GetId())
	u.Equal(app.Preset_PRESET_COMMENTS, v.GetPreset())
	u.Equal(app.Anonymity_ANONYMITY_BOARD, v.GetAnonymity())
	u.Equal(app.Who_WHO_ANYONE, v.GetWrite())
	u.Equal(app.Who_WHO_ANYONE, v.GetReact())
	u.True(v.GetFeatures().HasTyping())
	u.False(v.GetFeatures().GetTyping())

	v, err = u.app.Board().Add(as(t, "@acme/admin"), app.BoardAddRequest_builder{
		Alias: "lobby", Preset: app.Preset_PRESET_CHAT,
		Features: app.Features_builder{Presence: new(false)}.Build(),
	}.Build())
	u.NoError(err)
	u.True(v.GetFeatures().GetTyping())
	u.False(v.GetFeatures().GetPresence())
	u.True(v.HasLimits())
	u.Empty(v.GetLimits().GetRoom())
}

func TestTheRatesOfABoardAreReplacedWhole(t *testing.T) {
	u := setup(t)
	ctx := as(t, "@acme/admin")
	b, err := u.app.Board().Add(ctx, app.BoardAddRequest_builder{
		Alias: "blog", Limits: app.Limits_builder{Participant: "1000000/h:1000000", Room: "off"}.Build(),
	}.Build())
	u.NoError(err)
	u.Equal("1000000/h:1000000", b.GetLimits().GetParticipant())

	by := app.BoardRef_builder{Id: b.GetId()}.Build()
	b, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Name: new("x")}.Build())
	u.NoError(err)
	u.Equal("off", b.GetLimits().GetRoom())
	b, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Limits: app.Limits_builder{Participant: "5/s"}.Build()}.Build())
	u.NoError(err)
	u.Equal("5/s", b.GetLimits().GetParticipant())
	u.Empty(b.GetLimits().GetRoom())
	_, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Limits: app.Limits_builder{Room: "5"}.Build()}.Build())
	u.code(codes.InvalidArgument, err)
}

func TestABoardIsRefusedWhatItCannotBe(t *testing.T) {
	u := setup(t)
	for name, req := range map[string]app.BoardAddRequest_builder{
		"no alias":      {},
		"alias":         {Alias: "Has Spaces"},
		"a path":        {Alias: "a", Origins: app.Origins_builder{Items: []string{"https://a.test/x"}}.Build()},
		"a scheme":      {Alias: "a", Origins: app.Origins_builder{Items: []string{"ftp://a.test"}}.Build()},
		"no scheme":     {Alias: "a", Origins: app.Origins_builder{Items: []string{"a.test"}}.Build()},
		"a slash":       {Alias: "a", Origins: app.Origins_builder{Items: []string{"https://a.test/"}}.Build()},
		"no such who":   {Alias: "a", Write: 99},
		"no pinners":    {Alias: "a", Pin: new(app.Pinners(99))},
		"no such list":  {Alias: "a", PresenceList: new(app.PresenceList(99))},
		"a rate":        {Alias: "a", Limits: app.Limits_builder{Participant: "often"}.Build()},
		"no such unit":  {Alias: "a", Limits: app.Limits_builder{Room: "10/d"}.Build()},
		"a zero rate":   {Alias: "a", Limits: app.Limits_builder{Room: "0/m"}.Build()},
		"a zero burst":  {Alias: "a", Limits: app.Limits_builder{Room: "1/m:0"}.Build()},
		"a huge rate":   {Alias: "a", Limits: app.Limits_builder{Room: "1000001/s"}.Build()},
		"no such mode":  {Alias: "a", Moderation: app.Moderation_builder{Mode: 99}.Build()},
		"no reporters":  {Alias: "a", Moderation: app.Moderation_builder{Reports: 99}.Build()},
		"a repeat":      {Alias: "a", Moderation: app.Moderation_builder{Repeat: "twice"}.Build()},
		"many links":    {Alias: "a", Moderation: app.Moderation_builder{MaxLinks: 1 << 31}.Build()},
		"a big file":    {Alias: "a", Files: app.Files_builder{MaxBytes: 5<<30 + 1}.Build()},
		"many files":    {Alias: "a", Files: app.Files_builder{MaxCount: 21}.Build()},
		"no uploader":   {Alias: "a", Files: app.Files_builder{Upload: 99}.Build()},
		"no such type":  {Alias: "a", Files: app.Files_builder{Types: []string{"*/png"}}.Build()},
		"two types":     {Alias: "a", Files: app.Files_builder{Types: []string{"image/png, image/gif"}}.Build()},
		"no such level": {Alias: "a", Notifications: app.Notifications_builder{Level: 99}.Build()},
		"a long window": {Alias: "a", Notifications: app.Notifications_builder{WindowSeconds: 3601}.Build()},
		"a long pause":  {Alias: "a", Notifications: app.Notifications_builder{PauseSeconds: 86401}.Build()},
		"too many":      {Alias: "a", Notifications: app.Notifications_builder{Daily: 1001}.Build()},
		"hour 24":       {Alias: "a", Notifications: app.Notifications_builder{DigestHour: 24}.Build()},
		"no format":     {Alias: "a", Render: app.Render_builder{Format: 99}.Build()},
		"no pictures":   {Alias: "a", Render: app.Render_builder{PreviewImages: 99}.Build()},
		"no pollers":    {Alias: "a", Render: app.Render_builder{Polls: 99}.Build()},
		"no voters":     {Alias: "a", Render: app.Render_builder{Vote: 99}.Build()},
		"six previews":  {Alias: "a", Render: app.Render_builder{Previews: 6}.Build()},
		"no key":        {Alias: "a", Render: app.Render_builder{Reactions: []string{"+", ""}}.Build()},
		"a long key":    {Alias: "a", Render: app.Render_builder{Reactions: []string{strings.Repeat("x", 65)}}.Build()},
		"no access":     {Alias: "a", MemberRooms: app.MemberRooms_builder{Access: 99}.Build()},
		"no makers":     {Alias: "a", MemberRooms: app.MemberRooms_builder{Create: 99}.Build()},
		"many rooms":    {Alias: "a", MemberRooms: app.MemberRooms_builder{Max: 10_001}.Build()},
		"from nobody":   {Alias: "a", Direct: app.Direct_builder{From: 99}.Build()},
		"one person":    {Alias: "a", Direct: app.Direct_builder{MaxPeople: 1}.Build()},
		"21 people":     {Alias: "a", Direct: app.Direct_builder{MaxPeople: 21}.Build()},
		"no staff":      {Alias: "a", Direct: app.Direct_builder{Staff: 99}.Build()},
		"many keys":     {Alias: "a", Render: app.Render_builder{Reactions: make([]string, 101)}.Build()},
		"negative max":  {Alias: "a", Retention: app.Retention_builder{MaxBytes: -1}.Build()},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := u.app.Board().Add(as(t, "@acme/admin"), req.Build())
			u.code(codes.InvalidArgument, err)
		})
	}
}

func TestAnUpdateChangesWhatItNames(t *testing.T) {
	u := setup(t)
	ctx := as(t, "@acme/admin")
	b, err := u.app.Board().Add(ctx, app.BoardAddRequest_builder{
		Alias: "blog", Name: "Blog", PublicRead: true,
		Origins: app.Origins_builder{Items: []string{"HTTPS://A.test:443"}}.Build(),
	}.Build())
	u.NoError(err)
	u.Equal([]string{"https://a.test"}, b.GetOrigins().GetItems())

	by := app.BoardRef_builder{Id: b.GetId()}.Build()
	v, err := u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{
		Ref: by, DateUpdated: b.GetDateUpdated(),
		Write:     new(app.Who_WHO_WRITERS),
		Retention: app.Retention_builder{MaxEvents: 100}.Build(),
	}.Build())
	u.NoError(err)
	u.Equal(app.Who_WHO_WRITERS, v.GetWrite())
	u.Equal(uint32(100), v.GetRetention().GetMaxEvents())
	u.Equal("Blog", v.GetName())
	u.True(v.GetPublicRead())
	u.Len(v.GetOrigins().GetItems(), 1)

	// A list is emptied by naming it empty.
	v, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Origins: &app.Origins{}}.Build())
	u.NoError(err)
	u.Empty(v.GetOrigins().GetItems())

	// Written since it was read.
	_, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, DateUpdated: b.GetDateUpdated(), Name: new("x")}.Build())
	u.Error(err)
	_, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Write: new(app.Who_WHO_UNSPECIFIED)}.Build())
	u.code(codes.InvalidArgument, err)
	_, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Pin: new(app.Pinners(99))}.Build())
	u.code(codes.InvalidArgument, err)

	_, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, PresenceList: new(app.PresenceList_PRESENCE_LIST_UNSPECIFIED)}.Build())
	u.code(codes.InvalidArgument, err)

	v, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Pin: new(app.Pinners_PINNERS_MODERATORS), UserIds: new(true), PresenceList: new(app.PresenceList_PRESENCE_LIST_REQUIRED)}.Build())
	u.NoError(err)
	u.Equal(app.PresenceList_PRESENCE_LIST_REQUIRED, v.GetPresenceList())
	u.Equal(app.Pinners_PINNERS_MODERATORS, v.GetPin())
	u.True(v.GetUserIds())
	// Neither is touched by an update that does not name it, and `false` is a name.
	v, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, Name: new("Log")}.Build())
	u.NoError(err)
	u.Equal(app.Pinners_PINNERS_MODERATORS, v.GetPin())
	u.True(v.GetUserIds())
	u.Equal(app.PresenceList_PRESENCE_LIST_REQUIRED, v.GetPresenceList())
	v, err = u.app.Board().Update(ctx, app.BoardUpdateRequest_builder{Ref: by, UserIds: new(false)}.Build())
	u.NoError(err)
	u.False(v.GetUserIds())
}

func TestATenantSeesItsOwnBoardsAndKeysAlone(t *testing.T) {
	u := setup(t)
	acme, beta := as(t, "@acme/admin"), as(t, "@beta/admin")

	b, err := u.app.Board().Add(acme, app.BoardAddRequest_builder{Alias: "blog"}.Build())
	u.NoError(err)
	k, err := u.app.OperatorKey().Issue(acme, app.OperatorKeyIssueRequest_builder{Alg: new(app.KeyAlg_KEY_ALG_HS256)}.Build())
	u.NoError(err)

	board := app.BoardRef_builder{Id: b.GetId()}.Build()
	key := app.OperatorKeyRef_builder{Id: k.GetKey().GetId()}.Build()
	_, err = u.app.Board().Get(beta, app.BoardGetRequest_builder{Ref: board}.Build())
	u.code(codes.NotFound, err)
	_, err = u.app.Board().Update(beta, app.BoardUpdateRequest_builder{Ref: board, Name: new("mine")}.Build())
	u.code(codes.NotFound, err)
	_, err = u.app.OperatorKey().Get(beta, app.OperatorKeyGetRequest_builder{Ref: key}.Build())
	u.code(codes.NotFound, err)
	_, err = u.app.OperatorKey().Rename(beta, app.OperatorKeyRenameRequest_builder{Ref: key, Name: new("mine")}.Build())
	u.code(codes.NotFound, err)
	_, err = u.app.OperatorKey().Erase(beta, key)
	if err != nil {
		u.code(codes.NotFound, err)
	}
	_, err = u.app.OperatorKey().Get(acme, app.OperatorKeyGetRequest_builder{Ref: key}.Build())
	u.NoError(err)

	vs, err := u.app.Board().List(beta, &app.BoardListRequest{})
	u.NoError(err)
	u.Empty(vs.GetItems())

	// Nor writes into another by naming it.
	_, err = u.app.Board().Add(beta, app.BoardAddRequest_builder{Tenant: tref(u.acme), Alias: "theirs"}.Build())
	u.code(codes.NotFound, err)
	_, err = u.app.OperatorKey().Issue(beta, app.OperatorKeyIssueRequest_builder{Tenant: tref(u.acme), Alg: new(app.KeyAlg_KEY_ALG_HS256)}.Build())
	u.code(codes.NotFound, err)
}

func spki(t *testing.T, k any) string {
	b, err := x509.MarshalPKIXPublicKey(k)
	if err != nil {
		t.Fatal(err)
	}

	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: b}))
}

func TestAKeyIsWhatItsAlgorithmNeeds(t *testing.T) {
	u := setup(t)
	ctx := as(t, "@acme/admin")
	ed, _, _ := ed25519.GenerateKey(rand.Reader)
	p256, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	p384, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	rsa2k, _ := rsa.GenerateKey(rand.Reader, 2048)
	private, _ := x509.MarshalPKCS8PrivateKey(p256)

	for _, tc := range []struct {
		name string
		alg  app.KeyAlg
		key  string
		ok   bool
	}{
		{"ed25519", app.KeyAlg_KEY_ALG_EDDSA, spki(t, ed), true},
		{"p256", app.KeyAlg_KEY_ALG_ES256, spki(t, &p256.PublicKey), true},
		{"rsa", app.KeyAlg_KEY_ALG_RS256, spki(t, &rsa2k.PublicKey), true},
		{"another curve", app.KeyAlg_KEY_ALG_ES256, spki(t, &p384.PublicKey), false},
		{"another kind", app.KeyAlg_KEY_ALG_EDDSA, spki(t, &p256.PublicKey), false},
		{"nothing", app.KeyAlg_KEY_ALG_EDDSA, "", false},
		{"a public key for a shared secret", app.KeyAlg_KEY_ALG_HS256, spki(t, ed), false},
		{"no algorithm", app.KeyAlg_KEY_ALG_UNSPECIFIED, spki(t, ed), false},
		{"a private key", app.KeyAlg_KEY_ALG_ES256, string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: private})), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v, err := u.app.OperatorKey().Issue(ctx, app.OperatorKeyIssueRequest_builder{Alg: &tc.alg, PublicKey: &tc.key}.Build())
			if !tc.ok {
				u.code(codes.InvalidArgument, err)
				return
			}
			u.NoError(err)
			u.Equal(str(v.GetKey().GetId()), v.GetKid())
			u.Equal(tc.key, v.GetKey().GetPublicKey())
			u.Empty(v.GetSecret())
		})
	}
}

func TestASharedSecretIsToldOnce(t *testing.T) {
	u := setup(t)
	ctx := as(t, "@acme/admin")

	v, err := u.app.OperatorKey().Issue(ctx, app.OperatorKeyIssueRequest_builder{Name: new("site"), Alg: new(app.KeyAlg_KEY_ALG_HS256)}.Build())
	u.NoError(err)
	u.Regexp(`^fxs_[A-Za-z0-9_-]{43}$`, v.GetSecret())
	u.Empty(v.GetKey().GetSecret())

	got, err := u.app.OperatorKey().Get(ctx, app.OperatorKeyGetRequest_builder{
		Ref:    app.OperatorKeyRef_builder{Id: v.GetKey().GetId()}.Build(),
		Select: app.OperatorKeySelect_builder{All: new(true), Secret: new(true)}.Build(),
	}.Build())
	if err == nil {
		u.Empty(got.GetSecret())
	}

	// And nobody makes one by hand, with a kid or a secret of their choosing.
	_, err = u.app.OperatorKey().Add(ctx, app.OperatorKeyAddRequest_builder{Alg: app.KeyAlg_KEY_ALG_HS256, Secret: []byte("x")}.Build())
	u.code(codes.Unimplemented, err)
}

func TestTheAnonymousSecretIsNobodysToRead(t *testing.T) {
	u := setup(t)
	ctx := as(t, "@acme/admin")

	v, err := u.app.TenantSecret().Get(ctx, app.TenantSecretGetRequest_builder{
		Ref: app.TenantSecretRef_builder{Of: app.TenantSecretRefByOf_builder{Tenant: tref(u.acme)}.Build()}.Build(),
	}.Build())
	if err == nil {
		u.Empty(v.GetAnonymous())
	}
	_, err = u.app.TenantSecret().Add(ctx, app.TenantSecretAddRequest_builder{Tenant: tref(u.acme), Anonymous: []byte("mine")}.Build())
	u.code(codes.Unimplemented, err)
	_, err = u.app.TenantSecret().Patch(ctx, app.TenantSecretPatchRequest_builder{Anonymous: []byte("mine")}.Build())
	u.code(codes.Unimplemented, err)
}

func TestAKeyIsForTheBoardsItNames(t *testing.T) {
	u := setup(t)
	acme := as(t, "@acme/admin")
	add := func(who, name string) *app.Board {
		b, err := u.app.Board().Add(as(t, who), app.BoardAddRequest_builder{Alias: name}.Build())
		u.NoError(err)
		return b
	}
	blog, chat, gone, theirs := add("@acme/admin", "blog"), add("@acme/admin", "chat"), add("@acme/admin", "gone"), add("@beta/admin", "blog")
	_, err := u.app.Board().Erase(acme, app.BoardRef_builder{Id: gone.GetId()}.Build())
	u.NoError(err)
	hs := new(app.KeyAlg_KEY_ALG_HS256)

	a, b := str(blog.GetId()), str(chat.GetId())
	k, err := u.app.OperatorKey().Issue(acme, app.OperatorKeyIssueRequest_builder{Alg: hs, Boards: []string{a, strings.ToUpper(b), a}}.Build())
	u.NoError(err)
	u.Equal([]string{a, b}, k.GetKey().GetBoards())
	vs, err := u.app.OperatorKey().List(acme, &app.OperatorKeyListRequest{})
	u.NoError(err)
	u.Equal([]string{a, b}, vs.GetItems()[0].GetBoards())

	d := u.directory()
	_, v := d.get("GetKey", `{"kid":"`+k.GetKid()+`"}`)
	u.Equal([]any{a, b}, v["boards"])

	// One that is limited stays so when none of its boards is left.
	for _, v := range []*app.Board{blog, chat} {
		_, err = u.app.Board().Erase(acme, app.BoardRef_builder{Id: v.GetId()}.Build())
		u.NoError(err)
	}
	_, v = d.get("GetKey", `{"kid":"`+k.GetKid()+`"}`)
	u.Equal([]any{a, b}, v["boards"])

	c := str(add("@acme/admin", "news").GetId())
	for name, ids := range map[string][]string{
		"an empty one": {""}, "a prefix": {c[:8] + "*"}, "every": {"*"}, "an alias": {"news"},
		"another tenant's": {c, str(theirs.GetId())}, "one erased": {str(gone.GetId())},
		"too many": slices.Repeat([]string{c}, 101),
	} {
		_, err := u.app.OperatorKey().Issue(acme, app.OperatorKeyIssueRequest_builder{Alg: hs, Boards: ids}.Build())
		u.Equal(codes.InvalidArgument, status.Code(err), "%s: %v", name, err)
	}
	// Nor for whoever sees every tenant.
	_, err = u.s.Ungated.OperatorKey().Issue(t.Context(), app.OperatorKeyIssueRequest_builder{Tenant: tref(u.acme), Alg: hs, Boards: []string{str(theirs.GetId())}}.Build())
	u.code(codes.InvalidArgument, err)
}

// A database from before v0.1.0 has the column `content` where `render` is now.
func TestBoardsKeepTheirRenderWhenItIsRenamed(t *testing.T) {
	u := setup(t)
	acme := as(t, "@acme/admin")
	b, err := u.app.Board().Add(acme, app.BoardAddRequest_builder{Alias: "old", Render: app.Render_builder{Format: app.BodyFormat_BODY_FORMAT_PLAIN, Previews: 3}.Build()}.Build())
	u.NoError(err)
	_, err = u.s.Db.Exec("ALTER TABLE board RENAME COLUMN render TO content")
	u.NoError(err)
	for range 2 { // and once more, as at every start
		u.NoError(cli.Migrate(t.Context(), u.s))
		b, err = u.app.Board().Get(acme, app.BoardGetRequest_builder{Ref: app.BoardRef_builder{Id: b.GetId()}.Build()}.Build())
		u.NoError(err)
		u.Equal(app.BodyFormat_BODY_FORMAT_PLAIN, b.GetRender().GetFormat())
		u.Equal(uint32(3), b.GetRender().GetPreviews())
	}
}
