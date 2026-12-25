package cmd

import (
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"
)

const (
	passPrefix = "fxp_"
	passLife   = 5 * time.Minute
)

// pass is what one says. The message server does not read it: it hands it back
// to the directory.
type pass struct {
	Holder     string `json:"h"`
	Alias      string `json:"l,omitempty"`
	Name       string `json:"n,omitempty"`
	Tenant     string `json:"t"`
	Operator   bool   `json:"o,omitempty"`
	Moderate   bool   `json:"m,omitempty"`
	Administer bool   `json:"a,omitempty"`
	Expires    int64  `json:"e"`
}

// passes signs under keys drawn from the directory's tokens, which every replica
// has. The first signs and each reads, so replacing a token ends no pass early.
type passes struct{ keys [][]byte }

func newPasses(tokens []string) *passes {
	p := &passes{}
	for _, t := range tokens {
		k, err := hkdf.Key(sha256.New, []byte(t), nil, "flux staff pass", 32)
		if err != nil {
			panic(err) // the length is one hkdf has
		}
		p.keys = append(p.keys, k)
	}

	return p
}

func (p *passes) sign(v pass) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err) // strings, bools and a number
	}
	body := base64.RawURLEncoding.EncodeToString(b)

	return passPrefix + body + "." + base64.RawURLEncoding.EncodeToString(mac(p.keys[0], body))
}

func (p *passes) read(s string) (pass, bool) {
	s, ok := strings.CutPrefix(s, passPrefix)
	if !ok {
		return pass{}, false
	}
	body, sum, ok := strings.Cut(s, ".")
	if !ok {
		return pass{}, false
	}
	got, err := base64.RawURLEncoding.DecodeString(sum)
	if err != nil {
		return pass{}, false
	}

	for _, k := range p.keys {
		if !hmac.Equal(got, mac(k, body)) {
			continue
		}
		b, err := base64.RawURLEncoding.DecodeString(body)
		if err != nil {
			return pass{}, false
		}
		var v pass
		if json.Unmarshal(b, &v) != nil || time.Now().Unix() >= v.Expires {
			return pass{}, false
		}

		return v, true
	}

	return pass{}, false
}

func mac(key []byte, body string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(body))
	return h.Sum(nil)
}
