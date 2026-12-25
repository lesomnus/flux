package store

import "testing"

func TestPoolSize(t *testing.T) {
	for url, want := range map[string]int32{
		"postgres://u:p@h/d":                  poolSize,
		"postgres://u:p@h/d?pool_max_conns=7": 7,
		"host=h user=u pool_max_conns=7":      7,
	} {
		c, err := poolConfig(url)
		if err != nil {
			t.Fatal(err)
		}
		if c.MaxConns != want {
			t.Errorf("%s: %d connections, want %d", url, c.MaxConns, want)
		}
	}
}
