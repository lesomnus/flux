package core

import (
	"context"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	app "github.com/lesomnus/flux/control"
)

const (
	maxOrigins = 100
	maxName    = 200
	maxDesc    = 2000
	maxRate    = 1_000_000
	maxCount   = 1_000_000

	// As the message server has them (msg/directory/files.go): it takes no board
	// that is past them.
	maxFileBytes = 5 << 30
	maxFileCount = 20
	maxFileTypes = 100

	// And msg/directory/content.go.
	maxPreviews    = 5
	maxReactions   = 100
	maxReactionKey = 64

	// And msg/directory/private.go, which has no bound for the rooms.
	maxOwnRooms     = 10_000
	minDirectPeople = 2
	maxDirectPeople = 20
)

var aliasPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

type coreBoard struct {
	Core
	app.BoardServiceServer
}

func (s Core) Board() app.BoardServiceServer { return coreBoard{s, s.Next().Board()} }

// Add fills what was left out, so that a row says what the board does and
// nobody who reads one has to know the defaults.
func (s coreBoard) Add(ctx context.Context, req *app.BoardAddRequest) (*app.Board, error) {
	if req.GetTenant() == nil {
		ref, err := s.tenant(ctx, nil)
		if err != nil {
			return nil, err
		}
		req.SetTenant(ref)
	}
	if req.GetPreset() == app.Preset_PRESET_UNSPECIFIED {
		req.SetPreset(app.Preset_PRESET_COMMENTS)
	}
	if req.GetAnonymity() == app.Anonymity_ANONYMITY_UNSPECIFIED {
		req.SetAnonymity(app.Anonymity_ANONYMITY_BOARD)
	}
	if req.GetWrite() == app.Who_WHO_UNSPECIFIED {
		req.SetWrite(app.Who_WHO_ANYONE)
	}
	if req.GetReact() == app.Who_WHO_UNSPECIFIED {
		req.SetReact(app.Who_WHO_ANYONE)
	}
	if req.GetPin() == app.Pinners_PINNERS_UNSPECIFIED {
		req.SetPin(app.Pinners_PINNERS_WRITERS)
	}
	if req.GetPresenceList() == app.PresenceList_PRESENCE_LIST_UNSPECIFIED {
		req.SetPresenceList(app.PresenceList_PRESENCE_LIST_OFF)
	}
	if err := presenceList(req.GetPresenceList()); err != nil {
		return nil, err
	}
	if req.GetRetention() == nil {
		req.SetRetention(&app.Retention{})
	}
	req.SetFeatures(features(req.GetFeatures(), req.GetPreset()))
	if req.GetOrigins() == nil {
		req.SetOrigins(&app.Origins{})
	}
	if req.GetLimits() == nil {
		req.SetLimits(&app.Limits{})
	}
	if req.GetModeration() == nil {
		req.SetModeration(&app.Moderation{})
	}
	if req.GetFiles() == nil {
		req.SetFiles(&app.Files{})
	}
	if req.GetNotifications() == nil {
		req.SetNotifications(&app.Notifications{})
	}
	if req.GetContent() == nil {
		req.SetContent(&app.Content{})
	}
	if req.GetMemberRooms() == nil {
		req.SetMemberRooms(&app.MemberRooms{})
	}
	if req.GetDirect() == nil {
		req.SetDirect(&app.Direct{})
	}

	if err := alias(req.GetAlias()); err != nil {
		return nil, err
	}
	if err := s.settings(req.GetPreset(), req.GetAnonymity(), req.GetWrite(), req.GetReact(), req.GetPin(), req.GetRetention()); err != nil {
		return nil, err
	}
	if err := labels(req.GetName(), req.GetDesc()); err != nil {
		return nil, err
	}
	if err := origins(req.GetOrigins()); err != nil {
		return nil, err
	}
	if err := limits(req.GetLimits()); err != nil {
		return nil, err
	}
	if err := moderation(req.GetModeration()); err != nil {
		return nil, err
	}
	if err := files(req.GetFiles()); err != nil {
		return nil, err
	}
	if err := notifications(req.GetNotifications()); err != nil {
		return nil, err
	}
	if err := content(req.GetContent()); err != nil {
		return nil, err
	}
	if err := memberRooms(req.GetMemberRooms()); err != nil {
		return nil, err
	}
	if err := direct(req.GetDirect()); err != nil {
		return nil, err
	}

	if err := s.mayAdd(ctx, req); err != nil {
		return nil, err
	}

	return s.BoardServiceServer.Add(ctx, req)
}

func (s coreBoard) Update(ctx context.Context, req *app.BoardUpdateRequest) (*app.Board, error) {
	if err := s.mayUpdate(ctx, req); err != nil {
		return nil, err
	}

	p := app.BoardPatchRequest_builder{Ref: req.GetRef()}.Build()
	if v := req.GetDateUpdated(); v != nil {
		p.SetDateUpdated(v)
	} else {
		p.SetDateUpdatedForce(true)
	}

	if req.HasAlias() {
		if err := alias(req.GetAlias()); err != nil {
			return nil, err
		}
		p.SetAlias(req.GetAlias())
	}
	if req.HasName() {
		p.SetName(req.GetName())
	}
	if req.HasDesc() {
		p.SetDesc(req.GetDesc())
	}
	if err := labels(req.GetName(), req.GetDesc()); err != nil {
		return nil, err
	}

	// What is not named passes the check as its default.
	preset, anonymity, write, react, pin := app.Preset_PRESET_COMMENTS, app.Anonymity_ANONYMITY_BOARD, app.Who_WHO_ANYONE, app.Who_WHO_ANYONE, app.Pinners_PINNERS_WRITERS
	if req.HasPreset() {
		preset = req.GetPreset()
		p.SetPreset(preset)
	}
	if req.HasAnonymity() {
		anonymity = req.GetAnonymity()
		p.SetAnonymity(anonymity)
	}
	if req.HasWrite() {
		write = req.GetWrite()
		p.SetWrite(write)
	}
	if req.HasReact() {
		react = req.GetReact()
		p.SetReact(react)
	}
	if req.HasPin() {
		pin = req.GetPin()
		p.SetPin(pin)
	}
	if err := s.settings(preset, anonymity, write, react, pin, req.GetRetention()); err != nil {
		return nil, err
	}
	if req.HasPublicRead() {
		p.SetPublicRead(req.GetPublicRead())
	}
	if req.HasUserIds() {
		p.SetUserIds(req.GetUserIds())
	}
	if req.HasPresenceList() {
		if err := presenceList(req.GetPresenceList()); err != nil {
			return nil, err
		}
		p.SetPresenceList(req.GetPresenceList())
	}
	if v := req.GetRetention(); v != nil {
		p.SetRetention(v)
	}
	if v := req.GetOrigins(); v != nil {
		if err := origins(v); err != nil {
			return nil, err
		}
		p.SetOrigins(v)
	}
	if v := req.GetLimits(); v != nil {
		if err := limits(v); err != nil {
			return nil, err
		}
		p.SetLimits(v)
	}
	if v := req.GetModeration(); v != nil {
		if err := moderation(v); err != nil {
			return nil, err
		}
		p.SetModeration(v)
	}
	if v := req.GetFiles(); v != nil {
		if err := files(v); err != nil {
			return nil, err
		}
		p.SetFiles(v)
	}
	if v := req.GetNotifications(); v != nil {
		if err := notifications(v); err != nil {
			return nil, err
		}
		p.SetNotifications(v)
	}
	if v := req.GetContent(); v != nil {
		if err := content(v); err != nil {
			return nil, err
		}
		p.SetContent(v)
	}
	if v := req.GetMemberRooms(); v != nil {
		if err := memberRooms(v); err != nil {
			return nil, err
		}
		p.SetMemberRooms(v)
	}
	if v := req.GetDirect(); v != nil {
		if err := direct(v); err != nil {
			return nil, err
		}
		p.SetDirect(v)
	}
	if v := req.GetFeatures(); v != nil {
		if !v.HasTyping() || !v.HasPresence() {
			// What is left out follows the board's preset, as in Add.
			if !req.HasPreset() {
				b, err := s.BoardServiceServer.Get(ctx, app.BoardGetRequest_builder{Ref: req.GetRef()}.Build())
				if err != nil {
					return nil, err
				}
				preset = b.GetPreset()
			}
			v = features(v, preset)
		}
		p.SetFeatures(v)
	}

	return s.BoardServiceServer.Patch(ctx, p)
}

func features(v *app.Features, preset app.Preset) *app.Features {
	chat := preset == app.Preset_PRESET_CHAT
	o := app.Features_builder{Typing: &chat, Presence: new(chat), RoomList: v.GetRoomList(), Files: v.GetFiles(), Search: v.GetSearch(), Notifications: v.GetNotifications()}.Build()
	if v.HasTyping() {
		o.SetTyping(v.GetTyping())
	}
	if v.HasPresence() {
		o.SetPresence(v.GetPresence())
	}

	return o
}

func (s coreBoard) settings(preset app.Preset, anonymity app.Anonymity, write, react app.Who, pin app.Pinners, r *app.Retention) error {
	if !named(app.Preset_name, int32(preset)) {
		return invalid("preset: no such preset")
	}
	if !named(app.Anonymity_name, int32(anonymity)) {
		return invalid("anonymity: no such scope")
	}
	if !named(app.Who_name, int32(write)) {
		return invalid("write: nobody such")
	}
	if !named(app.Who_name, int32(react)) {
		return invalid("react: nobody such")
	}
	if !named(app.Pinners_name, int32(pin)) {
		return invalid("pin: nobody such")
	}
	if r.GetMaxBytes() < 0 {
		return invalid("retention.max_bytes: negative")
	}

	return nil
}

func presenceList(v app.PresenceList) error {
	if !named(app.PresenceList_name, int32(v)) {
		return invalid("presence_list: no such list")
	}
	return nil
}

// named reports an enum value that says something: not the zero one, and not a
// number a later release may give a meaning.
func named(names map[int32]string, v int32) bool {
	_, ok := names[v]
	return ok && v != 0
}

func alias(v string) error {
	if !aliasPattern.MatchString(v) {
		return invalid("alias: must match %s", aliasPattern)
	}

	return nil
}

func labels(name, desc string) error {
	if len(name) > maxName {
		return invalid("name: longer than %d bytes", maxName)
	}
	if len(desc) > maxDesc {
		return invalid("desc: longer than %d bytes", maxDesc)
	}

	return nil
}

// origins checks the list and spells each as a browser does.
func origins(v *app.Origins) error {
	items := v.GetItems()
	if len(items) > maxOrigins {
		return invalid("origins: more than %d", maxOrigins)
	}

	vs := make([]string, len(items))
	for i, o := range items {
		o = strings.ToLower(o)
		u, err := url.Parse(o)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || o != u.Scheme+"://"+u.Host {
			return invalid("origins[%d]: not an origin: scheme://host[:port] with http or https, and nothing after", i)
		}
		if (u.Scheme == "https" && u.Port() == "443") || (u.Scheme == "http" && u.Port() == "80") {
			o = u.Scheme + "://" + strings.TrimSuffix(u.Host, ":"+u.Port())
		}
		vs[i] = o
	}
	v.SetItems(vs)

	return nil
}

var ratePattern = regexp.MustCompile(`^([1-9][0-9]{0,6})/[smh](:([1-9][0-9]{0,6}))?$`)

// limits refuses what the message server's `ratelimit.Parse` would. This module
// does not have that one, so the two are held together by what they are tested with.
func limits(v *app.Limits) error {
	for name, r := range map[string]string{"participant": v.GetParticipant(), "room": v.GetRoom()} {
		if err := rate("limits."+name, r); err != nil {
			return err
		}
	}

	return nil
}

func rate(field, r string) error {
	if r == "" || r == "off" {
		return nil
	}
	m := ratePattern.FindStringSubmatch(r)
	if m == nil || tooMany(m[1]) || tooMany(m[3]) {
		return invalid("%s: not a rate: N/s, N/m or N/h, with :BURST or without, each %d at most, or off", field, maxRate)
	}

	return nil
}

// moderation checks and fills in what was left out, so that a row says all of it.
func moderation(v *app.Moderation) error {
	if v.GetMode() == app.ModerationMode_MODERATION_MODE_UNSPECIFIED {
		v.SetMode(app.ModerationMode_MODERATION_MODE_NONE)
	}
	if v.GetReports() == app.Reporters_REPORTERS_UNSPECIFIED {
		v.SetReports(app.Reporters_REPORTERS_ANYONE)
	}
	if v.GetRepeat() == "" {
		v.SetRepeat("off")
	}
	switch {
	case !named(app.ModerationMode_name, int32(v.GetMode())):
		return invalid("moderation.mode: no such mode")
	case !named(app.Reporters_name, int32(v.GetReports())):
		return invalid("moderation.reports: nobody such")
	case v.GetHideAfter() > maxCount || v.GetMaxLinks() > maxCount:
		return invalid("moderation: hide_after and max_links are %d at most", maxCount)
	}

	return rate("moderation.repeat", v.GetRepeat())
}

// notifications checks and fills in what was left out, as moderation does. The bounds and
// the defaults are the message server's (msg/directory/notifications.go).
func notifications(v *app.Notifications) error {
	if v.GetLevel() == app.NotifyLevel_NOTIFY_LEVEL_UNSPECIFIED {
		v.SetLevel(app.NotifyLevel_NOTIFY_LEVEL_ALL)
	}
	if v.GetWindowSeconds() == 0 {
		v.SetWindowSeconds(60)
	}
	if v.GetPauseSeconds() == 0 {
		v.SetPauseSeconds(600)
	}
	if v.GetDaily() == 0 {
		v.SetDaily(20)
	}
	switch {
	case !named(app.NotifyLevel_name, int32(v.GetLevel())):
		return invalid("notifications.level: no such level")
	case v.GetWindowSeconds() > 3600:
		return invalid("notifications.window_seconds: an hour at most")
	case v.GetPauseSeconds() > 86400:
		return invalid("notifications.pause_seconds: a day at most")
	case v.GetDaily() > 1000:
		return invalid("notifications.daily: 1000 at most")
	case v.GetDigestHour() > 23:
		return invalid("notifications.digest_hour: from 0 to 23")
	}

	return nil
}

// memberRooms checks and fills in what was left out, as moderation does.
func memberRooms(v *app.MemberRooms) error {
	if v.GetAccess() == app.RoomAccess_ROOM_ACCESS_UNSPECIFIED {
		v.SetAccess(app.RoomAccess_ROOM_ACCESS_OPEN)
	}
	if v.GetCreate() == app.RoomMakers_ROOM_MAKERS_UNSPECIFIED {
		v.SetCreate(app.RoomMakers_ROOM_MAKERS_OFF)
	}
	if v.GetMax() == 0 {
		v.SetMax(20)
	}
	switch {
	case !named(app.RoomAccess_name, int32(v.GetAccess())):
		return invalid("member_rooms.access: no such access")
	case !named(app.RoomMakers_name, int32(v.GetCreate())):
		return invalid("member_rooms.create: nobody such")
	case v.GetMax() > maxOwnRooms:
		return invalid("member_rooms.max: %d at most", maxOwnRooms)
	}
	return nil
}

// direct checks and fills in what was left out, as moderation does.
func direct(v *app.Direct) error {
	if v.GetFrom() == app.DirectFrom_DIRECT_FROM_UNSPECIFIED {
		v.SetFrom(app.DirectFrom_DIRECT_FROM_OFF)
	}
	if v.GetMaxPeople() == 0 {
		v.SetMaxPeople(8)
	}
	if v.GetStaff() == app.DirectStaff_DIRECT_STAFF_UNSPECIFIED {
		v.SetStaff(app.DirectStaff_DIRECT_STAFF_REPORTED)
	}
	switch {
	case !named(app.DirectFrom_name, int32(v.GetFrom())):
		return invalid("direct.from: nobody such")
	case v.GetMaxPeople() < minDirectPeople || v.GetMaxPeople() > maxDirectPeople:
		return invalid("direct.max_people: from %d to %d", minDirectPeople, maxDirectPeople)
	case !named(app.DirectStaff_name, int32(v.GetStaff())):
		return invalid("direct.staff: no such choice")
	}
	return nil
}

// content checks and fills in what was left out, as moderation does, but for the format:
// that is stored as unsaid, which the message server takes for markdown.
func content(v *app.Content) error {
	if v.GetPreviewImages() == app.PreviewImages_PREVIEW_IMAGES_UNSPECIFIED {
		v.SetPreviewImages(app.PreviewImages_PREVIEW_IMAGES_LINK)
	}
	if v.GetPolls() == app.Pollers_POLLERS_UNSPECIFIED {
		v.SetPolls(app.Pollers_POLLERS_OFF)
	}
	if v.GetVote() == app.Who_WHO_UNSPECIFIED {
		v.SetVote(app.Who_WHO_USERS)
	}
	switch {
	case v.GetFormat() != app.BodyFormat_BODY_FORMAT_UNSPECIFIED && !named(app.BodyFormat_name, int32(v.GetFormat())):
		return invalid("content.format: no such format")
	case !named(app.PreviewImages_name, int32(v.GetPreviewImages())):
		return invalid("content.preview_images: no such way")
	case !named(app.Pollers_name, int32(v.GetPolls())):
		return invalid("content.polls: nobody such")
	case !named(app.Who_name, int32(v.GetVote())):
		return invalid("content.vote: nobody such")
	case v.GetPreviews() > maxPreviews:
		return invalid("content.previews: %d at most", maxPreviews)
	case len(v.GetReactions()) > maxReactions:
		return invalid("content.reactions: more than %d", maxReactions)
	}
	for i, k := range v.GetReactions() {
		if k == "" || len(k) > maxReactionKey {
			return invalid("content.reactions[%d]: from 1 to %d bytes", i, maxReactionKey)
		}
	}

	return nil
}

var fileTypePattern = regexp.MustCompile(`^(\*/\*|[a-z0-9][a-z0-9!#$&^_.+-]*/(\*|[a-z0-9][a-z0-9!#$&^_.+-]*))$`)

// files checks and fills in what was left out, as moderation does.
func files(v *app.Files) error {
	if v.GetMaxBytes() == 0 {
		v.SetMaxBytes(10 << 20)
	}
	if v.GetMaxCount() == 0 {
		v.SetMaxCount(10)
	}
	if v.GetUpload() == app.Who_WHO_UNSPECIFIED {
		v.SetUpload(app.Who_WHO_USERS)
	}
	if len(v.GetTypes()) == 0 {
		v.SetTypes([]string{"image/*", "audio/*", "video/*", "application/pdf", "text/plain"})
	}
	switch {
	case v.GetMaxBytes() < 0 || v.GetMaxBytes() > maxFileBytes:
		return invalid("files.max_bytes: 5 GiB at most")
	case v.GetMaxCount() > maxFileCount:
		return invalid("files.max_count: %d at most", maxFileCount)
	case len(v.GetTypes()) > maxFileTypes:
		return invalid("files.types: more than %d", maxFileTypes)
	case !named(app.Who_name, int32(v.GetUpload())):
		return invalid("files.upload: nobody such")
	}

	vs := make([]string, len(v.GetTypes()))
	for i, t := range v.GetTypes() {
		vs[i] = strings.ToLower(t)
		if !fileTypePattern.MatchString(vs[i]) {
			return invalid("files.types[%d]: not a media type, a kind such as image/*, or */*", i)
		}
	}
	v.SetTypes(vs)

	return nil
}

func tooMany(digits string) bool {
	n, _ := strconv.Atoi(digits) // digits alone, and seven at most
	return n > maxRate
}
