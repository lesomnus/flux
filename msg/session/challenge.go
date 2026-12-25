package session

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math/bits"
	"strconv"
	"strings"
	"time"
)

const (
	// PuzzleTTL is for how long a puzzle may be solved.
	PuzzleTTL   = 10 * time.Minute
	maxSolution = 64
	maxPuzzle   = 256
)

// Puzzle makes work for the participant of a session. Nothing is kept of it: it is signed,
// and good for that participant alone, so who solved it can use it again for nobody else.
//
// It is solved by a text for which SHA-256(puzzle + "." + text) begins with so many zero
// bits as its difficulty says.
func (i *Issuer) Puzzle(s *Session, difficulty int) string {
	text := fmt.Sprintf("v1.%d.%d.%s", time.Now().Add(PuzzleTTL).Unix(), difficulty, rand.Text())
	return text + "." + puzzleMAC(i.secrets[0].Key, s, text)
}

func puzzleMAC(key []byte, s *Session, text string) string {
	h := hmac.New(sha256.New, key)
	// No token that is signed with the key begins like this.
	h.Write([]byte("flux puzzle\x00" + s.Tenant + "\x00" + s.Board + "\x00" + s.Participant.ID + "\x00" + text))
	return hex.EncodeToString(h.Sum(nil))
}

// Solved checks a puzzle that was made for the participant of the session, by any server
// with the same secrets. A failure matches [ErrInvalid].
func (i *Issuer) Solved(s *Session, puzzle, solution string) error {
	bad := func(what string) error { return fmt.Errorf("%w: %s", ErrInvalid, what) }
	at := strings.LastIndexByte(puzzle, '.')
	if at < 0 || len(puzzle) > maxPuzzle || len(solution) > maxSolution {
		return bad("not a puzzle and its solution")
	}
	text, mac, good := puzzle[:at], puzzle[at+1:], false
	for _, secret := range i.secrets {
		good = good || hmac.Equal([]byte(mac), []byte(puzzleMAC(secret.Key, s, text)))
	}
	parts := strings.Split(text, ".")
	if !good || len(parts) != 4 {
		return bad("the puzzle is not one for this session")
	}
	until, _ := strconv.ParseInt(parts[1], 10, 64)
	difficulty, _ := strconv.Atoi(parts[2])
	if time.Now().Unix() >= until {
		return bad("the puzzle has expired")
	}
	if zeros(sha256.Sum256([]byte(puzzle+"."+solution))) < difficulty {
		return bad("the solution is wrong")
	}
	return nil
}

func zeros(sum [sha256.Size]byte) (n int) {
	for _, b := range sum {
		z := bits.LeadingZeros8(b)
		if n += z; z < 8 {
			break
		}
	}
	return n
}

// Prove returns a token that says that the session proved what its board asks for. It ends
// when the session does.
func (i *Issuer) Prove(s *Session) (string, *Session, error) {
	proven := *s
	proven.Proven = true
	token, err := i.sign(&proven)
	return token, &proven, err
}

// provenBefore reports whether a token is of a session that proved it, of the same
// participant on the same board. It has to be good still.
func (i *Issuer) provenBefore(token string, s *Session) bool {
	if token == "" || s.Participant == nil {
		return false
	}
	old, err := i.Verify(token)
	return err == nil && old.Proven && old.Tenant == s.Tenant && old.Board == s.Board &&
		old.Participant != nil && old.Participant.ID == s.Participant.ID
}
