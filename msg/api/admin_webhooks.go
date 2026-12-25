package api

import (
	"context"
	"slices"
	"strings"
	"unicode"

	"github.com/lesomnus/flux/msg/store"
	"github.com/lesomnus/flux/msg/webhook"
)

const (
	minSecret = 16
	maxSecret = 200
)

// webhookBody is what a webhook is made of, or what to change of it.
type webhookBody struct {
	Board    string   `json:"board"`
	URL      *string  `json:"url"`
	Secret   *string  `json:"secret"`
	Kinds    []string `json:"kinds"`
	Disabled *bool    `json:"disabled"`
}

func (s *Server) webhookBody(c *staffCall) (*webhookBody, error) {
	var b webhookBody
	if err := c.decode(&b); err != nil {
		return nil, err
	}
	var err error
	if b.Board, err = c.scope(b.Board); err != nil {
		return nil, err
	}
	if b.URL != nil {
		if err := s.Webhooks.CheckURL(*b.URL); err != nil {
			return nil, refuse("invalid", err.Error())
		}
	}
	if v := b.Secret; v != nil && (len(*v) < minSecret || len(*v) > maxSecret || strings.ContainsFunc(*v, unicode.IsControl)) {
		return nil, refuse("invalid", "a secret is 16 to 200 bytes of text")
	}
	if b.Kinds != nil {
		if len(b.Kinds) == 0 {
			return nil, refuse("invalid", "kinds is empty")
		}
		for _, k := range b.Kinds {
			if !slices.Contains(webhook.Kinds, k) {
				return nil, refuse("invalid", "kinds are "+strings.Join(webhook.Kinds, ", "))
			}
		}
		slices.Sort(b.Kinds)
		b.Kinds = slices.Compact(b.Kinds)
	}
	return &b, nil
}

// mayHaveWebhooks refuses to add or turn one on for a tenant whose plan has none.
func (s *Server) mayHaveWebhooks(ctx context.Context, c *staffCall) error {
	t, err := s.Directory.Tenant(ctx, c.tenant)
	if err == nil && t.NoWebhooks {
		return refuse("forbidden", "the plan of the tenant does not include webhooks")
	}
	return err
}

func (s *Server) adminWebhooks(ctx context.Context, c *staffCall) (any, error) {
	rows, err := s.Store.Webhooks(ctx, c.tenant, c.boardID())
	if rows == nil {
		rows = []store.Webhook{}
	}
	return page("webhooks", rows, "", err)
}

func (s *Server) adminAddWebhook(ctx context.Context, c *staffCall) (any, error) {
	b, err := s.webhookBody(c)
	if err != nil {
		return nil, err
	}
	if err := s.mayHaveWebhooks(ctx, c); err != nil {
		return nil, err
	}
	if b.URL == nil || b.Kinds == nil {
		return nil, refuse("invalid", "url and kinds are needed")
	}
	if err := s.place(ctx, c, b.Board, ""); err != nil {
		return nil, err
	}
	secret := webhook.NewSecret()
	if b.Secret != nil {
		secret = *b.Secret
	}
	v, err := s.Store.AddWebhook(ctx, c.tenant, store.Webhook{
		Board: nonEmpty(b.Board), URL: *b.URL, Secret: secret, Kinds: b.Kinds, CreatedBy: c.caller.String(),
	})
	if err != nil {
		return nil, err
	}
	s.tellWebhooks(ctx, c)
	// The one time that the secret is shown.
	return struct {
		store.Webhook
		Secret string `json:"secret"`
	}{v, secret}, nil
}

func (s *Server) adminSetWebhook(ctx context.Context, c *staffCall) (any, error) {
	id, err := c.id()
	if err != nil {
		return nil, err
	}
	b, err := s.webhookBody(c)
	if err != nil {
		return nil, err
	}
	if b.URL == nil && b.Secret == nil && b.Kinds == nil && b.Disabled == nil {
		return nil, refuse("invalid", "nothing to change: give url, secret, kinds or disabled")
	}
	if b.Disabled != nil && !*b.Disabled {
		if err := s.mayHaveWebhooks(ctx, c); err != nil {
			return nil, err
		}
	}
	v, err := s.Store.SetWebhook(ctx, c.tenant, c.boardID(), id, store.WebhookPatch{
		URL: b.URL, Secret: b.Secret, Kinds: b.Kinds, Disabled: b.Disabled,
	}, c.caller.String())
	if err != nil {
		return nil, err
	}
	s.tellWebhooks(ctx, c)
	return v, nil
}

func (s *Server) adminDeleteWebhook(ctx context.Context, c *staffCall) (any, error) {
	id, err := c.id()
	if err != nil {
		return nil, err
	}
	if err := s.Store.DeleteWebhook(ctx, c.tenant, c.boardID(), id, c.caller.String()); err != nil {
		return nil, err
	}
	s.tellWebhooks(ctx, c)
	return nil, nil
}

func (s *Server) adminTestWebhook(ctx context.Context, c *staffCall) (any, error) {
	id, err := c.id()
	if err != nil {
		return nil, err
	}
	h, err := s.Store.Webhook(ctx, c.tenant, c.boardID(), id)
	if err != nil {
		return nil, err
	}
	return s.Webhooks.SendTest(ctx, c.tenant, h)
}

func (s *Server) adminDeliveries(ctx context.Context, c *staffCall) (any, error) {
	id, err := c.id()
	if err != nil {
		return nil, err
	}
	limit, err := c.limit()
	if err != nil {
		return nil, err
	}
	rows, next, err := s.Store.Deliveries(ctx, c.tenant, c.boardID(), id, c.URL.Query().Get("cursor"), limit)
	return page("deliveries", rows, next, err)
}

func (s *Server) tellWebhooks(ctx context.Context, c *staffCall) {
	s.hub.tellControl(ctx, signal{Kind: signalWebhooks, Tenant: c.tenant}, nil)
}
