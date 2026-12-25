package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// machine reads what the processes of the bench used. Every reading is optional: a
// remote server leaves the fields out.
type machine struct {
	servers  []string // process ids
	pgCgroup string
	mark     string // a file to make at the first reading, when measuring starts
}

type usage struct {
	at                                time.Time
	client, server, serverSys, pg     float64 // CPU seconds
	busy, total                       float64
	hasServer, hasPG, hasSys, hasSelf bool
}

const ticks = 100 // USER_HZ, the same on every Linux that Go runs on

func newMachine(pids, pgContainer string) (*machine, error) {
	m := &machine{}
	if pids != "" {
		m.servers = strings.Split(pids, ",")
	}
	if pgContainer != "" {
		found, _ := filepath.Glob("/sys/fs/cgroup/system.slice/docker-" + pgContainer + "*.scope/cpu.stat")
		if len(found) != 1 {
			return nil, fmt.Errorf("no cgroup of container %q; give its id", pgContainer)
		}
		m.pgCgroup = found[0]
	}
	return m, nil
}

func procCPU(pid string) (all, sys float64, ok bool) {
	raw, err := os.ReadFile("/proc/" + pid + "/stat")
	if err != nil {
		return 0, 0, false
	}
	// The name of the command may have spaces in it; it ends at the last ")".
	f := strings.Fields(string(raw[strings.LastIndexByte(string(raw), ')')+1:]))
	u, _ := strconv.ParseFloat(f[11], 64)
	s, _ := strconv.ParseFloat(f[12], 64)
	return (u + s) / ticks, s / ticks, true
}

func (m *machine) read() usage {
	if m.mark != "" {
		_ = os.WriteFile(m.mark, nil, 0o644)
		m.mark = ""
	}
	u := usage{at: time.Now()}
	u.client, _, u.hasSelf = procCPU("self")
	for _, pid := range m.servers {
		all, sys, ok := procCPU(pid)
		u.server, u.serverSys, u.hasServer = u.server+all, u.serverSys+sys, ok
	}
	if raw, err := os.ReadFile(m.pgCgroup); m.pgCgroup != "" && err == nil {
		var usec float64
		fmt.Sscanf(string(raw), "usage_usec %f", &usec)
		u.pg, u.hasPG = usec/1e6, true
	}
	if raw, err := os.ReadFile("/proc/stat"); err == nil {
		line, _, _ := strings.Cut(string(raw), "\n")
		for i, f := range strings.Fields(line)[1:] {
			v, _ := strconv.ParseFloat(f, 64)
			if i >= 8 { // guest time is counted in user time already
				break
			}
			u.total += v / ticks
			if i != 3 && i != 4 { // idle, iowait
				u.busy += v / ticks
			}
		}
		u.hasSys = true
	}
	return u
}

// CPU is how many cores each party used on average. Other is what ran beside the
// bench: the noise of the measurement.
type CPU struct {
	Client    float64 `json:"client"`
	Server    float64 `json:"server,omitempty"`
	ServerSys float64 `json:"server_kernel,omitempty"`
	Postgres  float64 `json:"postgres,omitempty"`
	Other     float64 `json:"other,omitempty"`
	Idle      float64 `json:"idle"`
}

func between(a, b usage) *CPU {
	if !a.hasSelf || !a.hasSys {
		return nil
	}
	s := b.at.Sub(a.at).Seconds()
	c := &CPU{Client: round((b.client - a.client) / s), Idle: round((b.total - b.busy - a.total + a.busy) / s)}
	if a.hasServer && b.hasServer {
		c.Server = round((b.server - a.server) / s)
		c.ServerSys = round((b.serverSys - a.serverSys) / s)
	}
	if a.hasPG && b.hasPG {
		c.Postgres = round((b.pg - a.pg) / s)
	}
	if a.hasServer && a.hasPG {
		c.Other = max(0, round((b.busy-a.busy)/s-c.Client-c.Server-c.Postgres))
	}
	return c
}

func round(v float64) float64 { return float64(int64(v*100+.5)) / 100 }

// serverRSS is the resident memory of the servers, 0 when it is not known.
func (m *machine) serverRSS() (sum int64) {
	for _, pid := range m.servers {
		raw, err := os.ReadFile("/proc/" + pid + "/status")
		if err != nil {
			return 0
		}
		_, rest, _ := strings.Cut(string(raw), "VmRSS:")
		var kb int64
		fmt.Sscanf(rest, "%d", &kb)
		sum += kb << 10
	}
	return sum
}
