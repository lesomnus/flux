// Package page is the one page the control plane serves itself: enough to sign
// in and see as whom. The consoles are another project's.
package page

import (
	"embed"
)

//go:embed index.html
var Files embed.FS
