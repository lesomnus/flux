package api

import (
	"context"
	"errors"
	"net/http"

	"github.com/lesomnus/flux/msg/directory"
	"github.com/lesomnus/flux/msg/session"
)

const maxCaptchaToken = 8 << 10

// challenged is whether a session has to prove something before it writes.
func challenged(c *directory.Challenge, sess *session.Session) bool {
	return c.Kind != directory.ChallengeNone && sess != nil && sess.Participant != nil &&
		sess.Participant.Kind == session.KindAnon && !sess.Proven && !trusted(sess.Participant)
}

// proven refuses who still has to. The request has the roles that staff gave by now.
func (s *Server) proven(q *request, g *directory.Guard) error {
	if !challenged(&g.Challenge, q.sess) {
		return nil
	}
	return refuseChallenge()
}

func refuseChallenge() error {
	return &apiError{Code: "forbidden", Reason: "challenge", Message: "prove that you are no robot first"}
}

// challenge is what the session is to prove, or nil.
func (s *Server) challenge(g *directory.Guard, sess *session.Session) any {
	c := &g.Challenge
	if !challenged(c, sess) {
		return nil
	}
	s.metrics.proofs.Inc("asked")
	if c.Kind == directory.ChallengeCaptcha {
		return map[string]any{"kind": c.Kind, "provider": c.Provider, "site_key": c.SiteKey}
	}
	return map[string]any{
		"kind": c.Kind, "puzzle": s.Sessions.Puzzle(sess, c.Difficulty), "difficulty": c.Difficulty,
		"expires_in": int(session.PuzzleTTL.Seconds()),
	}
}

// withSession serves a call that is about the session it is made with, and counts as
// opening one.
func (s *Server) withSession(h func(ctx context.Context, w http.ResponseWriter, r *http.Request, q *request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		allowOrigin(w, r, nil)
		w.Header().Set("Cache-Control", "no-store")
		out, err := func() (any, error) {
			if err := s.limitAddress(s.limits.sessions, s.Limits.Sessions, r); err != nil {
				return nil, err
			}
			sess, err := s.Sessions.Verify(bearer(r))
			if err != nil {
				return nil, err
			}
			b, err := s.board(r.Context(), sess.Board, r.Header.Get("Origin"))
			if err != nil {
				return nil, err
			}
			if b.Tenant != sess.Tenant {
				return nil, refuse("forbidden", "the session is for another board")
			}
			ctx, cancel := context.WithTimeout(r.Context(), opTimeout)
			defer cancel()
			if sess, err = s.withGrants(ctx, b, sess); err != nil {
				return nil, err
			}
			q := &request{board: b, sess: sess}
			q.key.Tenant, q.key.Board = b.Tenant, b.ID
			return h(ctx, w, r, q)
		}()
		if err != nil {
			s.fail(w, r, err)
			return
		}
		reply(w, out)
	}
}

// getChallenge answers a new one, for a session whose puzzle expired or that was opened
// before the board asked for any.
func (s *Server) getChallenge(ctx context.Context, _ http.ResponseWriter, _ *http.Request, q *request) (any, error) {
	g, err := s.guardOf(ctx, q.board)
	if err != nil {
		return nil, err
	}
	return map[string]any{"challenge": s.challenge(g, q.sess)}, nil
}

func (s *Server) postProof(ctx context.Context, w http.ResponseWriter, r *http.Request, q *request) (any, error) {
	var body struct {
		Puzzle   string `json:"puzzle"`
		Solution string `json:"solution"`
		Captcha  string `json:"captcha"`
	}
	if err := decode(w, r, maxSessionRequest, &body); err != nil {
		return nil, err
	}
	g, err := s.guardOf(ctx, q.board)
	if err != nil {
		return nil, err
	}
	// The token must not carry the roles that staff gave, so that they can be taken back.
	plain, err := s.Sessions.Verify(bearer(r))
	if err != nil {
		return nil, err
	}
	if !challenged(&g.Challenge, q.sess) {
		return s.sessionAnswer(ctx, q.board, bearer(r), plain)
	}
	switch g.Challenge.Kind {
	case directory.ChallengePoW:
		if err = s.Sessions.Solved(plain, body.Puzzle, body.Solution); errors.Is(err, session.ErrInvalid) {
			err = refuseText("proof", err.Error())
		}
	case directory.ChallengeCaptcha:
		if body.Captcha == "" || len(body.Captcha) > maxCaptchaToken {
			err = refuseText("proof", "captcha is the token that the widget gave")
		} else {
			err = s.captcha(ctx, &g.Challenge, body.Captcha)
		}
	}
	if err != nil {
		if e := (*apiError)(nil); errors.As(err, &e) && e.Reason == "proof" {
			s.metrics.proofs.Inc("wrong")
		}
		return nil, err
	}
	s.metrics.proofs.Inc("proven")
	token, sess, err := s.Sessions.Prove(plain)
	if err != nil {
		return nil, err
	}
	return s.sessionAnswer(ctx, q.board, token, sess)
}
