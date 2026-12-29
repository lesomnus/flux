package directory

import (
	"errors"
	"fmt"
	"regexp"
	"unicode/utf8"
)

// Format is what the bodies of a board are written in. The server does not look.
type Format string

const (
	FormatPlain    Format = "plain"
	FormatMarkdown Format = "markdown"
)

// PreviewImages is what becomes of the pictures of previews.
type PreviewImages string

const (
	// ImagesLinked has browsers get them from where they are.
	ImagesLinked PreviewImages = "link"
	// ImagesProxied has browsers get them through flux.
	ImagesProxied PreviewImages = "proxy"
	ImagesNone    PreviewImages = "none"
)

// PollsOff has nobody make polls.
const PollsOff Access = "off"

// AnyCustomEmoji among the reactions of a board stands for all of its own emoji.
const AnyCustomEmoji = ":*:"

const (
	maxPreviews  = 5
	maxReactions = 100
)

// Render is how messages of a board are drawn and what they may have in them, which is
// not the `content` of a message. The zero value is markdown
// without images, whose links are not looked at.
type Render struct {
	// Format is markdown when it is empty.
	Format Format `yaml:"format"`
	// Images lets markdown show images by their URL.
	Images bool `yaml:"images"`
	// Previews is how many links of a message are looked at; 0 is none.
	Previews      int           `yaml:"previews"`
	PreviewImages PreviewImages `yaml:"preview_images"`
	// Polls says who may make one, of those who may write, and Vote who may vote, of
	// those who may react.
	Polls Access `yaml:"polls"`
	Vote  Access `yaml:"vote"`
	// Reactions are the keys that may be reacted with, or empty for any.
	Reactions []string `yaml:"reactions"`
}

func (r *Render) normalize() error {
	def(&r.Format, FormatMarkdown)
	def(&r.PreviewImages, ImagesLinked)
	def(&r.Polls, PollsOff)
	def(&r.Vote, AccessUsers)
	switch {
	case r.Format != FormatPlain && r.Format != FormatMarkdown:
		return fmt.Errorf("render: unknown format %q", r.Format)
	case r.Previews < 0 || r.Previews > maxPreviews:
		return errors.New("render: previews are 5 a message at most")
	case r.PreviewImages != ImagesLinked && r.PreviewImages != ImagesProxied && r.PreviewImages != ImagesNone:
		return fmt.Errorf("render: preview_images are link, proxy or none, not %q", r.PreviewImages)
	case !r.Polls.Valid() && r.Polls != PollsOff:
		return fmt.Errorf("render: unknown polls %q", r.Polls)
	case !r.Vote.Valid():
		return fmt.Errorf("render: unknown vote %q", r.Vote)
	case len(r.Reactions) > maxReactions:
		return errors.New("render: 100 reactions at most")
	}
	for _, key := range r.Reactions {
		if key == "" || len(key) > 64 || !utf8.ValidString(key) {
			return fmt.Errorf("render: %q is not the key of a reaction", key)
		}
	}
	return nil
}

var emojiName = regexp.MustCompile(`^[a-z0-9_]{2,32}$`)

// ValidEmoji reports whether an emoji may have the name.
func ValidEmoji(name string) bool { return emojiName.MatchString(name) }
