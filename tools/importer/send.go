package importer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	// These are half of what one call takes, and less of a wait for whoever writes meanwhile.
	batchLines = 500
	batchBytes = 2 << 20
	// tries is how often a call is made that finds nobody, or a server that is busy.
	tries = 5
)

// ErrToken is of a token that flux does not take, or not any more. Nothing after it will do.
var ErrToken = errors.New("flux does not know the token; a pass of the control plane ends after minutes, so get another and run this again")

// Target is the board that everything goes to.
type Target struct {
	// URL is of flux, Token of its staff, with the role admin.
	URL   string
	Token string
	Board string
	HTTP  *http.Client
	// Wait is between the tries, and grows.
	Wait time.Duration
}

// Result is what the server says of the lines.
type Result struct {
	Imported   int   `json:"imported"`
	Duplicates int   `json:"duplicates"`
	Dangling   int   `json:"dangling"`
	Expiring   int   `json:"expiring"`
	HeadSeq    int64 `json:"head_seq"`
}

func (r *Result) add(o Result) {
	r.Imported += o.Imported
	r.Duplicates += o.Duplicates
	r.Dangling += o.Dangling
	r.Expiring += o.Expiring
	r.HeadSeq = o.HeadSeq
}

func (r Result) String() string {
	s := fmt.Sprintf("%d events written", r.Imported)
	if r.Duplicates > 0 {
		s += fmt.Sprintf(", %d were there", r.Duplicates)
	}
	if r.Dangling > 0 {
		s += fmt.Sprintf(", %d about something that is gone", r.Dangling)
	}
	if r.Expiring > 0 {
		s += fmt.Sprintf(", %d OLDER THAN THE BOARD KEEPS: the next sweep removes them", r.Expiring)
	}
	return s
}

// Import sends the lines of a room in as many calls as it takes. Those of one that failed,
// and what is after it, can be sent again with all of the others.
func (t *Target) Import(ctx context.Context, room string, lines [][]byte) (Result, error) {
	var (
		sum   Result
		batch []byte
		n     int
	)
	flush := func() error {
		if n == 0 {
			return nil
		}
		var out Result
		err := t.call(ctx, "POST", room, "/import", "application/x-ndjson", batch, &out)
		if err == nil {
			sum.add(out)
		}
		batch, n = nil, 0
		return err
	}
	for _, l := range lines {
		if n == batchLines || n > 0 && len(batch)+len(l) > batchBytes {
			if err := flush(); err != nil {
				return sum, err
			}
		}
		batch = append(append(batch, l...), '\n')
		n++
	}
	return sum, flush()
}

func (t *Target) call(ctx context.Context, method, room, path, kind string, body []byte, out any) error {
	return t.callBoard(ctx, method, "/rooms/"+url.PathEscape(room)+path, kind, body, out)
}

func (t *Target) callBoard(ctx context.Context, method, path, kind string, body []byte, out any) error {
	to := strings.TrimRight(t.URL, "/") + "/v1/admin/boards/" + url.PathEscape(t.Board) + path
	wait := t.Wait
	if wait == 0 {
		wait = time.Second
	}
	for try := 1; ; try++ {
		again, err := t.once(ctx, method, to, kind, body, out)
		if err == nil || again < 0 || try == tries {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(max(wait, min(again, time.Minute))):
		}
		wait *= 2
	}
}

// refusal is an answer that is not 200.
type refusal struct {
	status        int
	code, message string
}

func (r *refusal) Error() string {
	return strings.TrimSpace(fmt.Sprintf("flux answers %d %s: %s", r.status, r.code, r.message))
}

// once makes a call. It is worth another try when the duration, which the server may ask
// for, is not negative: whatever came of it, the ids have it done once.
func (t *Target) once(ctx context.Context, method, to, kind string, body []byte, out any) (time.Duration, error) {
	req, err := http.NewRequestWithContext(ctx, method, to, bytes.NewReader(body))
	if err != nil {
		return -1, err
	}
	req.Header.Set("Authorization", "Bearer "+t.Token)
	req.Header.Set("Content-Type", kind)
	res, err := t.HTTP.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return 0, err
	}
	if res.StatusCode == http.StatusOK {
		return -1, json.Unmarshal(raw, out)
	}
	if res.StatusCode == http.StatusUnauthorized {
		return -1, ErrToken
	}
	var e struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal(raw, &e)
	err = &refusal{res.StatusCode, e.Error.Code, e.Error.Message}
	if res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500 {
		after, _ := strconv.Atoi(res.Header.Get("Retry-After"))
		return time.Duration(max(after, 0)) * time.Second, err
	}
	return -1, err
}
