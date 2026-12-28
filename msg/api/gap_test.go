package api

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/lesomnus/flux/msg/store"
)

// Each socket that is behind reads when it is told, so those of a large room are not told
// at once.
func TestLargeRoomsAreToldBitByBit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		told := func(r *room) (n int) {
			for c := range r.conns {
				n += c.out.len()
			}
			return n
		}
		with := func(n int) *room {
			r := &room{conns: map[*conn]*sock{}}
			for range n {
				r.conns[&conn{out: queue{more: make(chan struct{}, 1)}}] = &sock{typing: true}
			}
			return r
		}
		stop := make(chan struct{})
		small, large := with(gapAtOnce), with(1010)
		small.tellHead(store.Room{}, stop)
		large.tellHead(store.Room{}, stop)
		synctest.Wait()
		if a, b := told(small), told(large); a != gapAtOnce || b == 0 || b > 30 {
			t.Errorf("at first %d of the small and %d of the large were told", a, b)
		}
		time.Sleep(gapSpread / 2)
		large.mu.Lock()
		for c := range large.conns { // one that leaves is not told
			if c.out.len() == 0 {
				delete(large.conns, c)
				break
			}
		}
		large.mu.Unlock()
		time.Sleep(gapSpread)
		if n := told(large); n != 1009 {
			t.Errorf("%d were told in the end", n)
		}

		ends := with(1010)
		ends.tellHead(store.Room{}, stop)
		close(stop)
		time.Sleep(2 * gapSpread)
		if n := told(ends); n > 60 {
			t.Errorf("%d were told after the end", n)
		}
	})
}

func (q *queue) len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	return len(q.frames)
}
