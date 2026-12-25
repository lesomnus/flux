package files

import (
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"

	_ "golang.org/x/image/webp"
)

// maxHeader is how far into an image its size is looked for. Photos have a preview and
// more before it.
const maxHeader = 1 << 20

// Shape reads how large an image is from its first bytes and decodes nothing of it. It
// is 0 for what is not a PNG, JPEG, GIF or WebP. A photo that is to be turned is as it
// was taken.
func Shape(r io.Reader) (width, height int) {
	c, _, err := image.DecodeConfig(io.LimitReader(r, maxHeader))
	if err != nil {
		return 0, 0
	}
	return c.Width, c.Height
}
