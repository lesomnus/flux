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

// Content is what messages of a board may have in them. The zero value is markdown
// without images, whose links are not looked at.
type Content struct {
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

func (c *Content) normalize() error {
	def(&c.Format, FormatMarkdown)
	def(&c.PreviewImages, ImagesLinked)
	def(&c.Polls, PollsOff)
	def(&c.Vote, AccessUsers)
	switch {
	case c.Format != FormatPlain && c.Format != FormatMarkdown:
		return fmt.Errorf("content: unknown format %q", c.Format)
	case c.Previews < 0 || c.Previews > maxPreviews:
		return errors.New("content: previews are 5 a message at most")
	case c.PreviewImages != ImagesLinked && c.PreviewImages != ImagesProxied && c.PreviewImages != ImagesNone:
		return fmt.Errorf("content: preview_images are link, proxy or none, not %q", c.PreviewImages)
	case !c.Polls.Valid() && c.Polls != PollsOff:
		return fmt.Errorf("content: unknown polls %q", c.Polls)
	case !c.Vote.Valid():
		return fmt.Errorf("content: unknown vote %q", c.Vote)
	case len(c.Reactions) > maxReactions:
		return errors.New("content: 100 reactions at most")
	}
	for _, key := range c.Reactions {
		if key == "" || len(key) > 64 || !utf8.ValidString(key) {
			return fmt.Errorf("content: %q is not the key of a reaction", key)
		}
	}
	return nil
}

var emojiName = regexp.MustCompile(`^[a-z0-9_]{2,32}$`)

// ValidEmoji reports whether an emoji may have the name.
func ValidEmoji(name string) bool { return emojiName.MatchString(name) }
