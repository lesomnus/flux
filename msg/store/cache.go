package store

import (
	"maps"
	"sync"
	"time"
)

// cache is a map whose entries expire. When it is full it forgets everything,
// which costs a burst of lookups and keeps it this short.
type cache[K comparable, V any] struct {
	mu  sync.RWMutex
	m   map[K]cached[V]
	max int
	ttl time.Duration
}

type cached[V any] struct {
	v   V
	exp time.Time
}

func newCache[K comparable, V any](max int, ttl time.Duration) *cache[K, V] {
	return &cache[K, V]{m: map[K]cached[V]{}, max: max, ttl: ttl}
}

func (c *cache[K, V]) get(k K) (V, bool) {
	c.mu.RLock()
	e, ok := c.m[k]
	c.mu.RUnlock()
	if !ok || time.Now().After(e.exp) {
		var zero V
		return zero, false
	}
	return e.v, true
}

func (c *cache[K, V]) put(k K, v V) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.m) >= c.max {
		clear(c.m)
	}
	c.m[k] = cached[V]{v: v, exp: time.Now().Add(c.ttl)}
}

// dropAll looks at everything there is.
func (c *cache[K, V]) dropAll(which func(K) bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	maps.DeleteFunc(c.m, func(k K, _ cached[V]) bool { return which(k) })
}

func (c *cache[K, V]) drop(k K) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.m, k)
}
