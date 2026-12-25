package session

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"

	"github.com/lesomnus/flux/msg/directory"
)

// importScope has a character that no id of a board has, so no seed of a visitor makes
// the same subject.
const importScope = "import:"

// ImportedAnon is somebody who wrote elsewhere under a name of that place, and whom nobody
// can become here.
func ImportedAnon(t *directory.Tenant, source, name string) *Participant {
	h := hmac.New(sha256.New, t.Secret)
	h.Write([]byte(importScope + "\x00" + source))
	subject := hex.EncodeToString(h.Sum(nil))
	return named(&Participant{ID: ParticipantID(t.ID, KindAnon, subject), Kind: KindAnon, Subject: subject}, name)
}

// ImportedUser is the user that the site calls by the id.
func ImportedUser(t *directory.Tenant, user, name string) *Participant {
	return named(&Participant{ID: ParticipantID(t.ID, KindUser, user), Kind: KindUser, Subject: user}, name)
}

// ImportedParticipant is one that is known by its id alone, and has no subject.
func ImportedParticipant(kind Kind, id, name string) *Participant {
	return named(&Participant{ID: id, Kind: kind}, name)
}

func named(p *Participant, name string) *Participant {
	p.Name = displayName(name, p.Kind, p.ID)
	return p
}
