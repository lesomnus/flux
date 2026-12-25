// Package page is what the control plane serves where it was given no console
// (`console.dir`): enough to sign in and out by. The console is console/.
package page

import (
	"embed"
)

//go:embed index.html page.css
var Files embed.FS
