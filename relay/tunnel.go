package main

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultMaxTunnels          = 64
	defaultMaxTunnelBufferSize = 2 * 1024 * 1024 // 2 MiB per-tunnel outbound queue cap
	tunnelReadChunkSize        = 32 * 1024       // 32 KiB per tunnel.data frame
	tunnelMaxInboundFrameBytes = 2 * 1024 * 1024
	defaultTunnelDialTimeout   = 10 * time.Second
)

type activeTunnel struct {
	id          string
	mu          sync.Mutex
	conn        net.Conn
	writeCh     chan []byte
	queuedBytes atomic.Int64
	done        chan struct{}
	closeOnce   sync.Once
	closed      atomic.Bool
}

func (t *activeTunnel) setConn(conn net.Conn) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed.Load() {
		return false
	}
	t.conn = conn
	return true
}

func (t *activeTunnel) close() {
	t.closeOnce.Do(func() {
		t.closed.Store(true)
		close(t.done)
		t.mu.Lock()
		c := t.conn
		t.conn = nil
		t.mu.Unlock()
		if c != nil {
			_ = c.Close()
		}
	})
}

// TunnelManager handles control-plane-initiated TCP tunnels (`tunnel.*` messages)
// with allowlist enforcement, bounded buffers, and strict goroutine lifecycle cleanup.
type TunnelManager struct {
	allowlist   *Allowlist
	send        func(any) error
	maxTunnels  int
	maxBufBytes int64
	dialTimeout time.Duration

	mu      sync.Mutex
	tunnels map[string]*activeTunnel
	closed  bool
	wg      sync.WaitGroup
}

func NewTunnelManager(allowlist *Allowlist, send func(any) error, maxTunnels int) *TunnelManager {
	if maxTunnels <= 0 {
		maxTunnels = defaultMaxTunnels
	}
	return &TunnelManager{
		allowlist:   allowlist,
		send:        send,
		maxTunnels:  maxTunnels,
		maxBufBytes: defaultMaxTunnelBufferSize,
		dialTimeout: defaultTunnelDialTimeout,
		tunnels:     make(map[string]*activeTunnel),
	}
}

func (m *TunnelManager) sendError(tunnelID, code string) {
	_ = m.send(map[string]any{
		"type":      "tunnel.error",
		"tunnel_id": tunnelID,
		"error":     code,
	})
}

func (m *TunnelManager) sendClose(tunnelID string) {
	_ = m.send(map[string]any{
		"type":      "tunnel.close",
		"tunnel_id": tunnelID,
	})
}

func (m *TunnelManager) Open(ctx context.Context, tunnelID, host string, port int) {
	if tunnelID == "" || len(tunnelID) > 64 {
		return
	}
	dialTargets, allowed := m.allowlist.Check(host, port)
	if !allowed {
		m.sendError(tunnelID, "tunnel_target_denied")
		return
	}

	tun := &activeTunnel{
		id:      tunnelID,
		writeCh: make(chan []byte, 128),
		done:    make(chan struct{}),
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		m.sendError(tunnelID, "tunnel_closed")
		return
	}
	if _, exists := m.tunnels[tunnelID]; exists {
		m.mu.Unlock()
		m.sendError(tunnelID, "tunnel_duplicate_id")
		return
	}
	if len(m.tunnels) >= m.maxTunnels {
		m.mu.Unlock()
		m.sendError(tunnelID, "tunnel_limit_exceeded")
		return
	}
	m.tunnels[tunnelID] = tun
	m.wg.Add(1)
	m.mu.Unlock()

	go func() {
		defer m.wg.Done()
		m.runTunnel(ctx, tun, dialTargets)
	}()
}

func (m *TunnelManager) dialFirst(ctx context.Context, addrs []string) (net.Conn, error) {
	var lastErr error
	dialer := &net.Dialer{
		Timeout:   m.dialTimeout,
		KeepAlive: 30 * time.Second,
	}
	for _, addr := range addrs {
		dialCtx, cancel := context.WithTimeout(ctx, m.dialTimeout)
		conn, err := dialer.DialContext(dialCtx, "tcp", addr)
		cancel()
		if err == nil {
			if tc, ok := conn.(*net.TCPConn); ok {
				_ = tc.SetNoDelay(true)
			}
			return conn, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = errors.New("no dial targets")
	}
	return nil, lastErr
}

func (m *TunnelManager) removeTunnel(tunnelID string, tun *activeTunnel) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	cur, ok := m.tunnels[tunnelID]
	if ok && cur == tun {
		delete(m.tunnels, tunnelID)
		return true
	}
	return false
}

func (m *TunnelManager) runTunnel(ctx context.Context, tun *activeTunnel, dialTargets []string) {
	dialCtx, cancelDial := context.WithCancel(ctx)
	defer cancelDial()
	go func() {
		select {
		case <-tun.done:
			cancelDial()
		case <-dialCtx.Done():
		}
	}()

	conn, err := m.dialFirst(dialCtx, dialTargets)
	if err != nil {
		removed := m.removeTunnel(tun.id, tun)
		tun.close()
		if removed {
			code := "tunnel_connect_failed"
			var netErr net.Error
			if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
				code = "tunnel_connect_timeout"
			}
			m.sendError(tun.id, code)
		}
		return
	}

	if !tun.setConn(conn) {
		_ = conn.Close()
		m.removeTunnel(tun.id, tun)
		return
	}

	if err := m.send(map[string]any{
		"type":      "tunnel.opened",
		"tunnel_id": tun.id,
	}); err != nil {
		m.removeTunnel(tun.id, tun)
		tun.close()
		return
	}

	var pumpWG sync.WaitGroup
	pumpWG.Add(1)
	go func() {
		defer pumpWG.Done()
		for {
			select {
			case <-tun.done:
				return
			case data := <-tun.writeCh:
				tun.queuedBytes.Add(-int64(len(data)))
				if len(data) == 0 {
					continue
				}
				if _, err := conn.Write(data); err != nil {
					tun.close()
					return
				}
			}
		}
	}()

	buf := make([]byte, tunnelReadChunkSize)
	for {
		n, readErr := conn.Read(buf)
		if n > 0 {
			if err := m.send(map[string]any{
				"type":      "tunnel.data",
				"tunnel_id": tun.id,
				"data_b64":  base64.StdEncoding.EncodeToString(buf[:n]),
			}); err != nil {
				break
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				// Clean close still notifies peer once via tunnel.close below.
			}
			break
		}
	}

	removed := m.removeTunnel(tun.id, tun)
	tun.close()
	pumpWG.Wait()
	if removed {
		m.sendClose(tun.id)
	}
}

func (m *TunnelManager) WriteData(tunnelID, dataB64 string) {
	if tunnelID == "" || dataB64 == "" {
		return
	}
	if len(dataB64) > (tunnelMaxInboundFrameBytes*4)/3+8 {
		m.CloseTunnel(tunnelID)
		m.sendError(tunnelID, "tunnel_frame_too_large")
		return
	}
	raw, err := base64.StdEncoding.DecodeString(dataB64)
	if err != nil {
		m.CloseTunnel(tunnelID)
		m.sendError(tunnelID, "tunnel_invalid_data")
		return
	}
	if len(raw) == 0 {
		return
	}

	m.mu.Lock()
	tun := m.tunnels[tunnelID]
	m.mu.Unlock()
	if tun == nil || tun.closed.Load() {
		return
	}

	if tun.queuedBytes.Add(int64(len(raw))) > m.maxBufBytes {
		removed := m.removeTunnel(tunnelID, tun)
		tun.close()
		if removed {
			m.sendError(tunnelID, "tunnel_buffer_overflow")
		}
		return
	}

	select {
	case <-tun.done:
		tun.queuedBytes.Add(-int64(len(raw)))
	case tun.writeCh <- raw:
	default:
		tun.queuedBytes.Add(-int64(len(raw)))
		removed := m.removeTunnel(tunnelID, tun)
		tun.close()
		if removed {
			m.sendError(tunnelID, "tunnel_buffer_overflow")
		}
	}
}

func (m *TunnelManager) CloseTunnel(tunnelID string) {
	m.mu.Lock()
	tun := m.tunnels[tunnelID]
	delete(m.tunnels, tunnelID)
	m.mu.Unlock()
	if tun != nil {
		tun.close()
	}
}

func (m *TunnelManager) CloseAll() {
	m.mu.Lock()
	m.closed = true
	active := make([]*activeTunnel, 0, len(m.tunnels))
	for id, tun := range m.tunnels {
		active = append(active, tun)
		delete(m.tunnels, id)
	}
	m.mu.Unlock()
	for _, tun := range active {
		tun.close()
	}
	m.wg.Wait()
}

func (m *TunnelManager) ActiveCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.tunnels)
}
