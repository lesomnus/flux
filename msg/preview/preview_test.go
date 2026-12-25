package preview

import (
	"compress/gzip"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/webhook"
)

func TestLinks(t *testing.T) {
	const md, plain = directory.FormatMarkdown, directory.FormatPlain
	for _, tt := range []struct {
		format     directory.Format
		body, want string
	}{
		{plain, "see https://a.example/x. And (http://b.example/y), ok", "https://a.example/x http://b.example/y"},
		{plain, "https://en.example/wiki/Go_(game) (https://a.example/)", "https://en.example/wiki/Go_(game) https://a.example/"},
		{plain, "https://a.example/#1 https://a.example/#2", "https://a.example/#1"},
		{plain, "`https://a.example`", "https://a.example"},
		{plain, "javascript:alert(1) ftp://a.example file:///etc/passwd https:// http://u:p@a.example", ""},
		{plain, "https://1.example https://2.example https://3.example https://4.example", "https://1.example https://2.example https://3.example"},
		{md, "[a](https://a.example/x) [https://b.example](https://b.example)", "https://a.example/x https://b.example"},
		{md, "`https://a.example` ||https://b.example|| ```\nhttps://c.example\n``` **https://d.example**", "https://d.example"},
		{md, "``` https://a.example", ""},
		{plain, "https://a.example/" + strings.Repeat("x", maxURL), ""},
	} {
		if got := strings.Join(Links(tt.body, tt.format, 3), " "); got != tt.want {
			t.Errorf("%q: %q", tt.body, got)
		}
	}
}

func FuzzLinks(f *testing.F) {
	f.Add("a [b](https://a.example/(x)) `c` ||d||")
	f.Fuzz(func(t *testing.T, body string) {
		for _, l := range Links(body, directory.FormatMarkdown, 5) {
			if u, err := url.Parse(l); err != nil || u.Scheme != "http" && u.Scheme != "https" || !strings.Contains(body, l) {
				t.Error(l, err)
			}
		}
	})
}

func FuzzParse(f *testing.F) {
	f.Add(`<title>a</title><meta property="og:title" content="b"><meta property=og:image content=//c.example/d>`, "text/html")
	f.Add("<title>\xc7\xd1", "text/html; charset=euc-kr")
	at, _ := url.Parse("https://a.example/")
	f.Fuzz(func(t *testing.T, page, typ string) {
		p := parse(strings.NewReader(page), typ, at)
		if p == nil {
			return
		}
		for text, max := range map[string]int{p.Title: maxTitle, p.Description: maxDescription, p.SiteName: maxSiteName} {
			if !utf8.ValidString(text) || utf8.RuneCountInString(text) > max || strings.ContainsAny(text, "\x00\n\u202e") {
				t.Errorf("%q", text)
			}
		}
		if p.Title == "" || p.Image != nil && !strings.HasPrefix(p.Image.URL, "https://") {
			t.Error(p)
		}
	})
}

func TestParse(t *testing.T) {
	at, _ := url.Parse("https://a.example/dir/page")
	for name, tt := range map[string]struct{ page, typ, title, image string }{
		"korean":      {"<title>\xc7\xd1\xb1\xdb</title>", "text/html; charset=euc-kr", "한글", ""},
		"says so":     {"<meta charset=euc-kr><title>\xc7\xd1\xb1\xdb</title>", "text/html", "한글", ""},
		"relative":    {`<title>x</title><meta property="og:image" content="../i.png">`, "text/html", "x", "https://a.example/i.png"},
		"insecure":    {`<title>x</title><meta property="og:image" content="http://b.example/i.png">`, "text/html", "x", ""},
		"script":      {`<title>x</title><meta property="og:image" content="javascript:alert(1)">`, "text/html", "x", ""},
		"data":        {`<title>x</title><meta property="og:image" content="data:image/png;base64,AA">`, "text/html", "x", ""},
		"inside":      {`<title>x</title><meta property="og:image" content="https://192.168.0.1/i.png">`, "text/html", "x", ""},
		"localhost":   {`<title>x</title><meta property="og:image" content="https://localhost/i.png">`, "text/html", "x", ""},
		"a number":    {`<title>x</title><meta property="og:image" content="https://2130706433/i.png">`, "text/html", "x", ""},
		"in the body": {`<title>x</title><body><meta property="og:title" content="y">`, "text/html", "x", ""},
		"bidi":        {"<title>a\u202eb\x00\n c</title>", "text/html; charset=utf-8", "ab c", ""},
		"twitter":     {`<title>x</title><meta name="twitter:title" content="y">`, "text/html", "y", ""},
	} {
		p := parse(strings.NewReader(tt.page), tt.typ, at)
		if p == nil {
			t.Errorf("%s: nothing", name)
			continue
		}
		image := ""
		if p.Image != nil {
			image = p.Image.URL
		}
		if p.Title != tt.title || image != tt.image {
			t.Errorf("%s: %q %q", name, p.Title, image)
		}
	}
	if p := parse(strings.NewReader("<p>x"), "text/html", at); p != nil {
		t.Error(p)
	}
}

func TestFetch(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/ok", func(w http.ResponseWriter, r *http.Request) {
		if r.UserAgent() != UserAgent || r.Header.Get("Referer") != "" || r.Header.Get("Cookie") != "" {
			t.Error(r.Header)
		}
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, "<title>ok</title>")
	})
	mux.HandleFunc("/n/", func(w http.ResponseWriter, r *http.Request) { // as many redirects as there are xs
		http.SetCookie(w, &http.Cookie{Name: "a", Value: "b", Path: "/"})
		if rest := strings.TrimPrefix(r.URL.Path, "/n/"); rest != "" {
			http.Redirect(w, r, "/n/"+rest[1:], 302)
			return
		}
		http.Redirect(w, r, "/ok", 302)
	})
	mux.Handle("/file", http.RedirectHandler("file:///etc/passwd", 302))
	mux.HandleFunc("/bomb", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Content-Encoding", "gzip")
		z := gzip.NewWriter(w)
		io.WriteString(z, "<title>bomb</title><!--")
		zeros := make([]byte, 1<<20)
		for range 200 {
			if _, err := z.Write(zeros); err != nil {
				return
			}
		}
	})
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, "<title>slow</title>")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	mux.HandleFunc("/404", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(404)
		io.WriteString(w, "<title>not found</title>")
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	f := newFetcher(true)
	for path, want := range map[string]string{"/ok": "ok", "/n/xx": "ok", "/bomb": "bomb", "/404": ""} {
		p, err := f.page(t.Context(), srv.URL+path)
		if err != nil || (p == nil) != (want == "") || p != nil && p.Title != want {
			t.Error(path, p, err)
		}
	}
	for _, path := range []string{"/n/xxx", "/file"} {
		if p, err := f.page(t.Context(), srv.URL+path); err == nil {
			t.Error(path, p)
		}
	}
	at := time.Now()
	if _, err := f.page(t.Context(), srv.URL+"/slow"); err != nil || time.Since(at) > 2*pageTimeout {
		t.Error(err, time.Since(at))
	}

	// The address is looked at after the name was resolved, whichever it was.
	guarded := newFetcher(false)
	for _, u := range []string{"http://127.0.0.1/", "http://localhost/", "https://[::1]/", "http://10.1.2.3/", "http://169.254.169.254/", "http://100.64.0.1/"} {
		if _, err := guarded.page(t.Context(), u); !webhook.Inside(err) {
			t.Errorf("%s: %v", u, err)
		}
	}
	for _, u := range []string{srv.URL + "/ok", "http://a.example:443/", "https://a.example:22/", "http://u:p@a.example/"} {
		if _, err := guarded.page(t.Context(), u); !errors.Is(err, errURL) {
			t.Errorf("%s: %v", u, err)
		}
	}
	// A redirect is checked as the first one is.
	to, _ := http.NewRequest("GET", srv.URL, nil)
	if err := guarded.client.CheckRedirect(to, []*http.Request{to}); !errors.Is(err, errURL) {
		t.Error(err)
	}
}
