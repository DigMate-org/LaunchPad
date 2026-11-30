package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	wsGUID            = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsOpContinuation  = 0x0
	wsOpText          = 0x1
	wsOpBinary        = 0x2
	wsOpClose         = 0x8
	wsOpPing          = 0x9
	wsOpPong          = 0xa
	wsMaxMessageBytes = 16 * 1024 * 1024
)

type WSHandshakeError struct {
	StatusCode int
	Body       string
}

func (e *WSHandshakeError) Error() string {
	return fmt.Sprintf("websocket upgrade failed (HTTP %d): %s", e.StatusCode, strings.TrimSpace(e.Body))
}

type WSCloseError struct {
	Code   uint16
	Reason string
}

func (e *WSCloseError) Error() string {
	if e.Reason != "" {
		return fmt.Sprintf("websocket closed (%d: %s)", e.Code, e.Reason)
	}
	return fmt.Sprintf("websocket closed (%d)", e.Code)
}

// WSConn is a zero-dependency RFC 6455 WebSocket client connection.
type WSConn struct {
	conn       net.Conn
	br         *bufio.Reader
	writeMu    sync.Mutex
	closeOnce  sync.Once
	closed     bool
	closeMu    sync.Mutex
	onActivity func()
}

func wsAcceptKey(key string) string {
	h := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

func headerContainsToken(headerVal, token string) bool {
	for _, part := range strings.Split(headerVal, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

func defaultPortForScheme(scheme string) string {
	switch strings.ToLower(scheme) {
	case "wss", "https":
		return "443"
	default:
		return "80"
	}
}

func dialWSRawConn(ctx context.Context, target *url.URL, dialTimeout time.Duration) (net.Conn, error) {
	host := target.Hostname()
	port := target.Port()
	if port == "" {
		port = defaultPortForScheme(target.Scheme)
	}
	targetAddr := net.JoinHostPort(host, port)

	// Respect HTTP_PROXY / HTTPS_PROXY / NO_PROXY via standard http.ProxyFromEnvironment.
	proxyProbeURL := *target
	if strings.EqualFold(proxyProbeURL.Scheme, "wss") {
		proxyProbeURL.Scheme = "https"
	} else {
		proxyProbeURL.Scheme = "http"
	}
	proxyURL, err := http.ProxyFromEnvironment(&http.Request{URL: &proxyProbeURL})
	if err != nil {
		return nil, fmt.Errorf("proxy lookup failed: %w", err)
	}

	dialer := &net.Dialer{
		Timeout:   dialTimeout,
		KeepAlive: 30 * time.Second,
	}

	var conn net.Conn
	if proxyURL != nil {
		proxyHost := proxyURL.Hostname()
		proxyPort := proxyURL.Port()
		if proxyPort == "" {
			proxyPort = defaultPortForScheme(proxyURL.Scheme)
		}
		proxyAddr := net.JoinHostPort(proxyHost, proxyPort)
		rawProxyConn, err := dialer.DialContext(ctx, "tcp", proxyAddr)
		if err != nil {
			return nil, fmt.Errorf("dial proxy %s: %w", proxyAddr, err)
		}
		if strings.EqualFold(proxyURL.Scheme, "https") {
			tlsProxy := tls.Client(rawProxyConn, &tls.Config{
				ServerName: proxyHost,
				MinVersion: tls.VersionTLS12,
			})
			if err := tlsProxy.HandshakeContext(ctx); err != nil {
				_ = rawProxyConn.Close()
				return nil, fmt.Errorf("proxy TLS handshake: %w", err)
			}
			rawProxyConn = tlsProxy
		}

		// Perform RFC 9110 CONNECT tunnel to target host:port.
		if deadline, ok := ctx.Deadline(); ok {
			_ = rawProxyConn.SetDeadline(deadline)
		} else {
			_ = rawProxyConn.SetDeadline(time.Now().Add(dialTimeout))
		}
		var b strings.Builder
		fmt.Fprintf(&b, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n", targetAddr, targetAddr)
		if proxyURL.User != nil {
			creds := proxyURL.User.String()
			fmt.Fprintf(&b, "Proxy-Authorization: Basic %s\r\n", base64.StdEncoding.EncodeToString([]byte(creds)))
		}
		b.WriteString("\r\n")
		if _, err := io.WriteString(rawProxyConn, b.String()); err != nil {
			_ = rawProxyConn.Close()
			return nil, fmt.Errorf("proxy CONNECT write: %w", err)
		}
		pbr := bufio.NewReader(rawProxyConn)
		resp, err := http.ReadResponse(pbr, &http.Request{Method: http.MethodConnect})
		if err != nil {
			_ = rawProxyConn.Close()
			return nil, fmt.Errorf("proxy CONNECT response: %w", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_ = rawProxyConn.Close()
			return nil, fmt.Errorf("proxy CONNECT rejected: HTTP %d", resp.StatusCode)
		}
		_ = rawProxyConn.SetDeadline(time.Time{})
		conn = rawProxyConn
	} else {
		rawConn, err := dialer.DialContext(ctx, "tcp", targetAddr)
		if err != nil {
			return nil, err
		}
		conn = rawConn
	}

	if tc, ok := conn.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}

	if strings.EqualFold(target.Scheme, "wss") {
		tlsConn := tls.Client(conn, &tls.Config{
			ServerName: host,
			MinVersion: tls.VersionTLS12,
		})
		hsCtx, cancel := context.WithTimeout(ctx, dialTimeout)
		defer cancel()
		if err := tlsConn.HandshakeContext(hsCtx); err != nil {
			_ = conn.Close()
			return nil, err
		}
		return tlsConn, nil
	}
	return conn, nil
}

func DialWS(ctx context.Context, rawURL string, headers http.Header, dialTimeout time.Duration) (*WSConn, error) {
	if dialTimeout <= 0 {
		dialTimeout = 15 * time.Second
	}
	target, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	switch strings.ToLower(target.Scheme) {
	case "http":
		target.Scheme = "ws"
	case "https":
		target.Scheme = "wss"
	case "ws", "wss":
	default:
		return nil, fmt.Errorf("unsupported websocket scheme %q", target.Scheme)
	}

	conn, err := dialWSRawConn(ctx, target, dialTimeout)
	if err != nil {
		return nil, err
	}

	keyBytes := make([]byte, 16)
	if _, err := rand.Read(keyBytes); err != nil {
		_ = conn.Close()
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(keyBytes)
	expectedAccept := wsAcceptKey(key)

	reqURI := target.RequestURI()
	if reqURI == "" {
		reqURI = "/"
	}

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(dialTimeout))
	}

	var reqBuf strings.Builder
	fmt.Fprintf(&reqBuf, "GET %s HTTP/1.1\r\n", reqURI)
	fmt.Fprintf(&reqBuf, "Host: %s\r\n", target.Host)
	reqBuf.WriteString("Upgrade: websocket\r\n")
	reqBuf.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&reqBuf, "Sec-WebSocket-Key: %s\r\n", key)
	reqBuf.WriteString("Sec-WebSocket-Version: 13\r\n")
	for k, vals := range headers {
		if strings.EqualFold(k, "Host") ||
			strings.EqualFold(k, "Upgrade") ||
			strings.EqualFold(k, "Connection") ||
			strings.EqualFold(k, "Sec-WebSocket-Key") ||
			strings.EqualFold(k, "Sec-WebSocket-Version") {
			continue
		}
		for _, v := range vals {
			cleanV := strings.ReplaceAll(strings.ReplaceAll(v, "\r", ""), "\n", "")
			fmt.Fprintf(&reqBuf, "%s: %s\r\n", k, cleanV)
		}
	}
	reqBuf.WriteString("\r\n")

	if _, err := io.WriteString(conn, reqBuf.String()); err != nil {
		_ = conn.Close()
		return nil, err
	}

	br := bufio.NewReaderSize(conn, 64*1024)
	dummyReq := &http.Request{Method: http.MethodGet, URL: target}
	resp, err := http.ReadResponse(br, dummyReq)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}

	if resp.StatusCode != http.StatusSwitchingProtocols {
		bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		_ = conn.Close()
		return nil, &WSHandshakeError{
			StatusCode: resp.StatusCode,
			Body:       string(bodyBytes),
		}
	}

	if !strings.EqualFold(resp.Header.Get("Upgrade"), "websocket") ||
		!headerContainsToken(resp.Header.Get("Connection"), "upgrade") ||
		resp.Header.Get("Sec-WebSocket-Accept") != expectedAccept {
		_ = conn.Close()
		return nil, errors.New("invalid websocket 101 handshake response")
	}

	_ = conn.SetDeadline(time.Time{})
	return &WSConn{
		conn: conn,
		br:   br,
	}, nil
}

func (c *WSConn) SetActivityHook(fn func()) {
	c.onActivity = fn
}

func (c *WSConn) SetReadDeadline(t time.Time) error {
	return c.conn.SetReadDeadline(t)
}

func (c *WSConn) writeFrame(opcode byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	c.closeMu.Lock()
	isClosed := c.closed
	c.closeMu.Unlock()
	if isClosed {
		return net.ErrClosed
	}

	n := len(payload)
	if opcode >= 0x8 && n > 125 {
		return errors.New("control frame payload exceeds 125 bytes")
	}

	var header [14]byte
	header[0] = 0x80 | (opcode & 0x0f)
	offset := 2
	switch {
	case n < 126:
		header[1] = 0x80 | byte(n)
	case n <= 0xffff:
		header[1] = 0x80 | 126
		binary.BigEndian.PutUint16(header[2:4], uint16(n))
		offset = 4
	default:
		header[1] = 0x80 | 127
		binary.BigEndian.PutUint64(header[2:10], uint64(n))
		offset = 10
	}

	var maskKey [4]byte
	if _, err := rand.Read(maskKey[:]); err != nil {
		return err
	}
	copy(header[offset:offset+4], maskKey[:])
	offset += 4

	frame := make([]byte, offset+n)
	copy(frame[:offset], header[:offset])
	for i := 0; i < n; i++ {
		frame[offset+i] = payload[i] ^ maskKey[i&3]
	}

	_ = c.conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
	_, err := c.conn.Write(frame)
	return err
}

func (c *WSConn) WriteText(data []byte) error {
	return c.writeFrame(wsOpText, data)
}

func (c *WSConn) WriteJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.WriteText(raw)
}

func (c *WSConn) WritePing(payload []byte) error {
	return c.writeFrame(wsOpPing, payload)
}

func (c *WSConn) WritePong(payload []byte) error {
	return c.writeFrame(wsOpPong, payload)
}

func (c *WSConn) CloseWithCode(code uint16, reason string) error {
	var err error
	c.closeOnce.Do(func() {
		reasonBytes := []byte(reason)
		if len(reasonBytes) > 120 {
			reasonBytes = reasonBytes[:120]
		}
		payload := make([]byte, 2+len(reasonBytes))
		binary.BigEndian.PutUint16(payload[:2], code)
		copy(payload[2:], reasonBytes)
		_ = c.writeFrame(wsOpClose, payload)

		c.closeMu.Lock()
		c.closed = true
		c.closeMu.Unlock()
		err = c.conn.Close()
	})
	return err
}

func (c *WSConn) Close() error {
	var err error
	c.closeOnce.Do(func() {
		c.closeMu.Lock()
		c.closed = true
		c.closeMu.Unlock()
		err = c.conn.Close()
	})
	return err
}

// ReadMessage reads the next complete text or binary WebSocket message, transparently answering pings.
func (c *WSConn) ReadMessage() (byte, []byte, error) {
	var fragOpcode byte
	var fragBuf []byte

	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return 0, nil, err
		}
		if c.onActivity != nil {
			c.onActivity()
		}

		fin := (hdr[0] & 0x80) != 0
		rsv := hdr[0] & 0x70
		opcode := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		length := uint64(hdr[1] & 0x7f)

		if rsv != 0 {
			_ = c.CloseWithCode(1002, "rsv_unsupported")
			return 0, nil, errors.New("websocket protocol error: non-zero RSV bits")
		}
		if masked {
			_ = c.CloseWithCode(1002, "server_frame_masked")
			return 0, nil, errors.New("websocket protocol error: server frame masked")
		}

		if length == 126 {
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		} else if length == 127 {
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}

		isControl := opcode >= 0x8
		if isControl && (!fin || length > 125) {
			_ = c.CloseWithCode(1002, "invalid_control_frame")
			return 0, nil, errors.New("websocket protocol error: invalid control frame")
		}
		if !isControl && length > wsMaxMessageBytes {
			_ = c.CloseWithCode(1009, "message_too_large")
			return 0, nil, errors.New("websocket frame exceeds max size")
		}

		payload := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(c.br, payload); err != nil {
				return 0, nil, err
			}
		}

		switch opcode {
		case wsOpPing:
			_ = c.WritePong(payload)
			continue
		case wsOpPong:
			continue
		case wsOpClose:
			var code uint16 = 1005
			var reason string
			if len(payload) >= 2 {
				code = binary.BigEndian.Uint16(payload[:2])
				reason = string(payload[2:])
			}
			_ = c.CloseWithCode(code, reason)
			return 0, nil, &WSCloseError{Code: code, Reason: reason}
		case wsOpContinuation:
			if fragOpcode == 0 {
				_ = c.CloseWithCode(1002, "unexpected_continuation")
				return 0, nil, errors.New("websocket protocol error: unexpected continuation frame")
			}
			if len(fragBuf)+len(payload) > wsMaxMessageBytes {
				_ = c.CloseWithCode(1009, "message_too_large")
				return 0, nil, errors.New("websocket fragmented message exceeds max size")
			}
			fragBuf = append(fragBuf, payload...)
			if fin {
				op := fragOpcode
				msg := fragBuf
				fragOpcode = 0
				fragBuf = nil
				return op, msg, nil
			}
		case wsOpText, wsOpBinary:
			if fragOpcode != 0 {
				_ = c.CloseWithCode(1002, "interleaved_data_frame")
				return 0, nil, errors.New("websocket protocol error: interleaved data frame")
			}
			if fin {
				return opcode, payload, nil
			}
			fragOpcode = opcode
			fragBuf = payload
		default:
			_ = c.CloseWithCode(1002, "unsupported_opcode")
			return 0, nil, fmt.Errorf("websocket protocol error: unsupported opcode %d", opcode)
		}
	}
}
