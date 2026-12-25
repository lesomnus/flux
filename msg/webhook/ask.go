package webhook

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
)

// MessageCheck is the kind of a question about a message that is not stored yet. It is
// asked at once and once, and no webhook can be for it.
const MessageCheck = "message.check"

const (
	// maxAsked is how many connections to one endpoint are kept for the next question.
	maxAsked = 64
	// maxVerdict is of an answer, which may have a text of 16 KiB with every character
	// escaped.
	maxVerdict = 128 << 10
)

// Ask posts a question, signed like a delivery and to the same places, and returns what
// is answered with a 2xx. How long it may take is up to ctx, and 5 s at most.
func (s *Sender) Ask(ctx context.Context, to, secret, tenant, board, room string, data any) ([]byte, error) {
	raw, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	p := payload{ID: uuid.NewString(), Kind: MessageCheck, At: time.Now().UTC(), Tenant: tenant, Board: &board, Room: &room, Data: raw}
	body, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, to, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("the url is not good")
	}
	sign(req, secret, p.ID, p.Kind, body)
	return s.answer(req)
}

// PostForm sends a form to an endpoint that a tenant chose, and returns what is answered
// with a 2xx.
func (s *Sender) PostForm(ctx context.Context, to string, form url.Values) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, to, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, errors.New("the url is not good")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", "flux-webhook/1")
	return s.answer(req)
}

func (s *Sender) answer(req *http.Request) ([]byte, error) {
	res, err := s.asking.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, errors.New("no answer in time")
		}
		return nil, errors.New(explain(err))
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxVerdict+1))
	switch {
	case res.StatusCode/100 != 2:
		return nil, fmt.Errorf("answered %d", res.StatusCode)
	case err != nil:
		return nil, errors.New("the answer broke off")
	case len(body) > maxVerdict:
		return nil, errors.New("the answer is too long")
	}
	return body, nil
}
