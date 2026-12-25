package push

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/push/pushtest"
	"github.com/lesomnus/flux/msg/store"
)

func unb64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The example of RFC 8291, section 5 and appendix A.
func TestExampleOfTheRFC(t *testing.T) {
	const (
		plain = "When I grow up, I want to be a watermelon"
		want  = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
			"mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
			"pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
	)
	auth, salt := unb64(t, "BTBZMqHH6r4Tts7J_aSIgg"), unb64(t, "DGv6ra1nlYgDCS1FRnbzlw")
	server, err := ecdh.P256().NewPrivateKey(unb64(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	browser, err := ecdh.P256().NewPrivateKey(unb64(t, "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"))
	if err != nil {
		t.Fatal(err)
	}
	got, err := seal([]byte(plain), browser.PublicKey().Bytes(), auth, server, salt)
	if err != nil {
		t.Fatal(err)
	}
	if s := base64.RawURLEncoding.EncodeToString(got); s != want {
		t.Errorf("got  %s\nwant %s", s, want)
	}
	b := &pushtest.Browser{Key: browser, Auth: auth}
	if out, err := b.Open(unb64(t, want)); err != nil || string(out) != plain {
		t.Errorf("%q %v", out, err)
	}
}

func TestLargestPayloadFits(t *testing.T) {
	ps := pushtest.New()
	defer ps.Close()
	b := ps.Browser()
	body, err := encrypt(make([]byte, maxPlain), b.Key.PublicKey().Bytes(), b.Auth)
	if err != nil || len(body) != recordSize {
		t.Fatal(len(body), err)
	}
	if _, err := encrypt(make([]byte, maxPlain+1), b.Key.PublicKey().Bytes(), b.Auth); err == nil {
		t.Error("too much was taken")
	}
	// The largest that flux makes: every character of the longest names escaped.
	e := &store.Event{ID: uuid.NewString(), Seq: 1 << 60}
	text := strings.Repeat("\x01", 1000)
	e.Body, e.Sender.Name = &text, strings.Repeat("\u2028", 80)
	raw, _ := json.Marshal(payloadOf(&store.Missed{Text: textOf(&directory.Board{}, e),
		Key: store.RoomKey{Board: strings.Repeat("b", 64), Room: strings.Repeat("\x01", 200)}, Reason: "mention", Count: 200, Event: e,
	}, true))
	if len(raw) > maxPlain {
		t.Error(len(raw))
	}
}

func TestEndpoints(t *testing.T) {
	s := New(Config{Contact: "mailto:a@example.com"})
	ps := pushtest.New()
	defer ps.Close()
	sub := func(endpoint string) *Subscription {
		raw, _ := json.Marshal(ps.Browser().JSON())
		v := &Subscription{}
		_ = json.Unmarshal(raw, v)
		v.Endpoint = endpoint
		return v
	}
	for endpoint, ok := range map[string]bool{
		"https://fcm.googleapis.com/fcm/send/x":                   true,
		"https://updates.push.services.mozilla.com/wpush/v2/x":    true,
		"https://web.push.apple.com/x":                            true,
		"https://wns2-by3p.notify.windows.com/w/?token=x":         true,
		"https://push.apple.com/x":                                false,
		"https://evilpush.apple.com/x":                            false,
		"http://fcm.googleapis.com/x":                             false,
		"https://a@fcm.googleapis.com/x":                          false,
		"https://fcm.googleapis.com:8443/x":                       false,
		"https://fcm.googleapis.com.example.com/x":                false,
		"https://169.254.169.254/x":                               false,
		"https://example.com/x":                                   false,
		"":                                                        false,
		"https://fcm.googleapis.com/" + strings.Repeat("x", 1000): false,
	} {
		if _, err := s.Browser(sub(endpoint)); (err == nil) != ok {
			t.Errorf("%s: %v", endpoint, err)
		}
	}
	v := sub("https://fcm.googleapis.com/x")
	v.Keys.P256dh = base64.RawURLEncoding.EncodeToString(append([]byte{4}, make([]byte, 64)...))
	if _, err := s.Browser(v); err == nil {
		t.Error("a point that is not on the curve")
	}

	// With any host the guard is what is left.
	s = New(Config{Contact: "mailto:a@example.com", Hosts: []string{"*"}})
	hit := false
	inside := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit = true }))
	defer inside.Close()
	key, err := newVAPIDKey()
	if err != nil {
		t.Fatal(err)
	}
	b := ps.Browser()
	o, _ := s.post(t.Context(), &store.Push{
		Key: key, Payload: []byte("{}"),
		Browser: store.Browser{Endpoint: inside.URL, P256dh: b.Key.PublicKey().Bytes(), Auth: b.Auth},
	})
	if o != store.PushRetry || hit {
		t.Error("it reached an address inside", o, hit)
	}
}

func TestContact(t *testing.T) {
	for c, ok := range map[string]bool{
		"mailto:ops@example.com": true, "https://example.com/contact": true,
		"ops@example.com": false, "http://example.com": false, "mailto:x": false,
	} {
		if (CheckContact(c) == nil) != ok {
			t.Error(c)
		}
	}
}

func TestCut(t *testing.T) {
	for in, want := range map[string]string{"": "", "가나": "가나", "가나다": "가나…"} {
		if got := cut(in, 2); got != want {
			t.Errorf("%q: %q", in, got)
		}
	}
}

func TestLastDigest(t *testing.T) {
	now := time.Date(2026, 3, 1, 8, 59, 0, 0, time.UTC)
	if got := lastDigest(now, 9); got != time.Date(2026, 2, 28, 9, 0, 0, 0, time.UTC) {
		t.Error(got)
	}
	if got := lastDigest(now.Add(time.Minute), 9); got != time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC) {
		t.Error(got)
	}
}

// TestRealPushService goes through Mozilla's push service, as Firefox does: it asks for
// an endpoint over a socket, sends there, and opens what comes. It needs the internet, so it
// runs only when asked to.
func TestRealPushService(t *testing.T) {
	if os.Getenv("FLUX_TEST_REAL_PUSH") == "" {
		t.Skip("FLUX_TEST_REAL_PUSH is not set")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "wss://push.services.mozilla.com/", &websocket.DialOptions{Subprotocols: []string{"push-notification"}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	type frame map[string]any
	say := func(f frame) {
		raw, _ := json.Marshal(f)
		if err := ws.Write(ctx, websocket.MessageText, raw); err != nil {
			t.Fatal(err)
		}
	}
	hear := func(kind string) frame {
		for {
			_, raw, err := ws.Read(ctx)
			if err != nil {
				t.Fatal(kind, err)
			}
			f := frame{}
			_ = json.Unmarshal(raw, &f)
			if f["messageType"] == kind {
				return f
			}
		}
	}
	private, err := newVAPIDKey()
	if err != nil {
		t.Fatal(err)
	}
	public, _ := vapidPublic(private)
	say(frame{"messageType": "hello", "use_webpush": true, "uaid": "", "broadcasts": frame{}})
	hear("hello")
	say(frame{"messageType": "register", "channelID": uuid.NewString(), "key": public})
	reg := hear("register")
	endpoint, _ := reg["pushEndpoint"].(string)
	if endpoint == "" {
		t.Fatal(reg)
	}

	ps := pushtest.New() // for the keys of a browser
	defer ps.Close()
	b := ps.Browser()
	raw, _ := json.Marshal(b.JSON())
	v := &Subscription{}
	_ = json.Unmarshal(raw, v)
	v.Endpoint = endpoint
	s := New(Config{Contact: "https://example.com/"})
	to, err := s.Browser(v)
	if err != nil {
		t.Fatal(endpoint, err)
	}
	p := &store.Push{Key: private, Payload: []byte(`{"v":1,"room":"글"}`), Browser: to, Board: "b", Room: 1}
	if o, _ := s.post(ctx, p); o != store.PushDone {
		t.Fatal("not taken", o)
	}
	note := hear("notification")
	data, _ := note["data"].(string)
	sealed, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(data, "="))
	if err != nil {
		t.Fatal(err)
	}
	if out, err := b.Open(sealed); err != nil || string(out) != string(p.Payload) {
		t.Fatal(string(out), err)
	}
	// Another tenant's key is refused, though it knows the endpoint.
	if p.Key, err = newVAPIDKey(); err != nil {
		t.Fatal(err)
	}
	if o, _ := s.post(ctx, p); o != store.PushRefused {
		t.Error("another key was taken", o)
	}
	say(frame{"messageType": "unregister", "channelID": reg["channelID"]})
	hear("unregister")
	p.Key = private
	if o, _ := s.post(ctx, p); o != store.PushGone {
		t.Error("not gone after unregistering", o)
	}
}
