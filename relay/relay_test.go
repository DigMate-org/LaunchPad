package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAllowlistDefaultAndExplicitRules(t *testing.T) {
	// Default: ONLY loopback SSH (127.0.0.1:22, [::1]:22, localhost:22).
	al, err := NewAllowlist(nil, nil, true)
	if err != nil {
		t.Fatalf("NewAllowlist default failed: %v", err)
	}

	allowedCases := []struct {
		host string
		port int
		want string
	}{
		{"127.0.0.1", 22, "127.0.0.1:22"},
		{"::1", 22, "[::1]:22"},
		{"[::1]", 22, "[::1]:22"},
		{"::ffff:127.0.0.1", 22, "127.0.0.1:22"},
		{"localhost", 22, "127.0.0.1:22"},
		{"LOCALHOST.", 22, "127.0.0.1:22"},
	}
	for _, tc := range allowedCases {
		targets, ok := al.Check(tc.host, tc.port)
		if !ok || len(targets) == 0 || targets[0] != tc.want {
			t.Errorf("default allowlist expected %s:%d -> allowed (%s), got ok=%v targets=%v", tc.host, tc.port, tc.want, ok, targets)
		}
	}

	deniedCases := []struct {
		host string
		port int
	}{
		{"127.0.0.1", 2222},
		{"127.0.0.1", 80},
		{"127.0.0.2", 22},
		{"::1", 2222},
		{"localhost", 2222},
		{"192.168.1.10", 22},
		{"10.0.0.1", 22},
		{"example.com", 22},
		{"", 22},
		{"127.0.0.1", 0},
		{"127.0.0.1", 70000},
		{"127.0.0.1\n", 22},
	}
	for _, tc := range deniedCases {
		if _, ok := al.Check(tc.host, tc.port); ok {
			t.Errorf("default allowlist unexpectedly allowed %q:%d", tc.host, tc.port)
		}
	}

	// Explicit targets & CIDRs (including IPv4 CIDR, IPv6 CIDR, non-22 port, hostname).
	al2, err := NewAllowlist(
		[]string{"127.0.0.1:2222", "board-01.lan:2200", "[fd00::1]:22"},
		[]string{"192.168.50.0/24:22", "[fd12::/64]:2222"},
		false,
	)
	if err != nil {
		t.Fatalf("NewAllowlist explicit failed: %v", err)
	}
	if _, ok := al2.Check("127.0.0.1", 22); ok {
		t.Error("expected default loopback disabled when includeDefaultLoopback=false")
	}
	if _, ok := al2.Check("127.0.0.1", 2222); !ok {
		t.Error("expected explicit 127.0.0.1:2222 allowed")
	}
	if _, ok := al2.Check("board-01.lan", 2200); !ok {
		t.Error("expected explicit hostname board-01.lan:2200 allowed")
	}
	if _, ok := al2.Check("board-01.lan", 22); ok {
		t.Error("expected wrong port on allowed hostname denied")
	}
	if _, ok := al2.Check("192.168.50.42", 22); !ok {
		t.Error("expected CIDR 192.168.50.42:22 allowed")
	}
	if _, ok := al2.Check("192.168.50.42", 2222); ok {
		t.Error("expected CIDR wrong port denied")
	}
	if _, ok := al2.Check("192.168.51.42", 22); ok {
		t.Error("expected out-of-CIDR IP denied")
	}
	if _, ok := al2.Check("fd12::abcd", 2222); !ok {
		t.Error("expected IPv6 CIDR fd12::abcd:2222 allowed")
	}
	if _, ok := al2.Check("fd00::1", 22); !ok {
		t.Error("expected IPv6 literal target fd00::1:22 allowed")
	}

	// Malformed rules must return errors.
	for _, bad := range []string{"127.0.0.1", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:022", ":22"} {
		if _, err := NewAllowlist([]string{bad}, nil, true); err == nil {
			t.Errorf("expected error for malformed allow-target %q", bad)
		}
	}
	for _, bad := range []string{"192.168.1.0/24", "not-a-cidr:22", "192.168.1.0/24:0"} {
		if _, err := NewAllowlist(nil, []string{bad}, true); err == nil {
			t.Errorf("expected error for malformed allow-cidr %q", bad)
		}
	}
}

func TestStatePersistenceAndAssertionSignature(t *testing.T) {
	pubPEM, privPEM, err := GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("GenerateEd25519Keypair: %v", err)
	}
	if !strings.HasPrefix(pubPEM, "-----BEGIN PUBLIC KEY-----") {
		t.Fatalf("expected SPKI public key PEM, got: %s", pubPEM)
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "nested", "state.json")
	st := &RelayState{
		CenterURL:          "https://bot.example.com",
		NodeID:             "relay-test-01",
		PublicKeyPEM:       pubPEM,
		PrivateKeyPEM:      privPEM,
		PairingTokenSHA256: HashToken("bnode_0123456789ab.secret"),
	}
	if err := SaveState(path, st); err != nil {
		t.Fatalf("SaveState: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("Stat state: %v", err)
		}
		if mode := info.Mode().Perm(); mode != 0o600 {
			t.Fatalf("expected state file mode 0600, got %o", mode)
		}
	}

	loaded, err := LoadState(path)
	if err != nil {
		t.Fatalf("LoadState: %v", err)
	}
	if loaded == nil || loaded.NodeID != st.NodeID || loaded.CenterURL != st.CenterURL || loaded.PublicKeyPEM != pubPEM {
		t.Fatalf("loaded state mismatch: %+v", loaded)
	}

	now := time.UnixMilli(1700000000123)
	assertion, err := SignNodeAssertion(loaded.NodeID, loaded.PrivateKeyPEM, now)
	if err != nil {
		t.Fatalf("SignNodeAssertion: %v", err)
	}
	if assertion.NodeID != "relay-test-01" || assertion.TimestampMs != 1700000000123 || len(assertion.Nonce) < 16 {
		t.Fatalf("unexpected assertion fields: %+v", assertion)
	}

	block, _ := pem.Decode([]byte(pubPEM))
	pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		t.Fatalf("ParsePKIXPublicKey: %v", err)
	}
	pub := pubAny.(ed25519.PublicKey)
	sigBytes, err := base64.RawURLEncoding.DecodeString(assertion.Signature)
	if err != nil {
		t.Fatalf("decode signature: %v", err)
	}
	payload := fmt.Sprintf("bot.node-auth/1\n%s\n%d\n%s", assertion.NodeID, assertion.TimestampMs, assertion.Nonce)
	if !ed25519.Verify(pub, []byte(payload), sigBytes) {
		t.Fatal("Ed25519 verification failed for bot.node-auth/1 assertion")
	}

	sddl, err := buildWindowsUserOnlySDDL("S-1-5-21-3623811015-3361044348-30300820-1013")
	if err != nil {
		t.Fatalf("buildWindowsUserOnlySDDL valid SID failed: %v", err)
	}
	if sddl != "D:P(A;;FA;;;S-1-5-21-3623811015-3361044348-30300820-1013)(A;;FA;;;SY)" {
		t.Fatalf("unexpected Windows SDDL: %q", sddl)
	}
	for _, badSID := range []string{"", "S-1-", "S-2-5-18", "S-1-5-21-1000)", "S-1-5-21--1", "S-1-5-21-1-"} {
		if _, err := buildWindowsUserOnlySDDL(badSID); err == nil {
			t.Errorf("expected error for invalid SID %q", badSID)
		}
	}
}

// Minimal RFC 6455 test server frame helpers for Go-only end-to-end client tests.
func serverUpgradeWS(w http.ResponseWriter, r *http.Request) (net.Conn, *bufio.Reader, error) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "bad upgrade", http.StatusBadRequest)
		return nil, nil, errors.New("not websocket")
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	accept := wsAcceptKey(key)
	hj, ok := w.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("hijack unsupported")
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, nil, err
	}
	resp := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := io.WriteString(conn, resp); err != nil {
		_ = conn.Close()
		return nil, nil, err
	}
	return conn, rw.Reader, nil
}

func serverWriteFrame(conn net.Conn, opcode byte, payload []byte) error {
	var hdr [10]byte
	hdr[0] = 0x80 | (opcode & 0x0f)
	n := len(payload)
	off := 2
	switch {
	case n < 126:
		hdr[1] = byte(n)
	case n <= 0xffff:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		off = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		off = 10
	}
	buf := append(hdr[:off], payload...)
	_, err := conn.Write(buf)
	return err
}

func serverWriteJSON(conn net.Conn, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return serverWriteFrame(conn, wsOpText, raw)
}

func serverReadFrame(br *bufio.Reader) (byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		return 0, nil, err
	}
	opcode := hdr[0] & 0x0f
	masked := (hdr[1] & 0x80) != 0
	if !masked {
		return 0, nil, errors.New("client frame must be masked")
	}
	length := uint64(hdr[1] & 0x7f)
	if length == 126 {
		var ext [2]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	} else if length == 127 {
		var ext [8]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	var maskKey [4]byte
	if _, err := io.ReadFull(br, maskKey[:]); err != nil {
		return 0, nil, err
	}
	payload := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(br, payload); err != nil {
			return 0, nil, err
		}
		for i := range payload {
			payload[i] ^= maskKey[i&3]
		}
	}
	return opcode, payload, nil
}

func TestClientPairTunnelAllowlistRPCDenyAndRevoke(t *testing.T) {
	// Local TCP echo target representing an allowlisted SSH server port.
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo: %v", err)
	}
	defer echoLn.Close()
	echoPort := echoLn.Addr().(*net.TCPAddr).Port
	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				buf := make([]byte, 4096)
				for {
					n, err := conn.Read(buf)
					if n > 0 {
						_, _ = conn.Write(append([]byte("echo:"), buf[:n]...))
					}
					if err != nil {
						return
					}
				}
			}(c)
		}
	}()

	var (
		mu             sync.Mutex
		pairCount      int
		sessionCount   int
		storedPubKey   ed25519.PublicKey
		wsConnAttempts atomic.Int32
		testDone       = make(chan error, 1)
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cluster/nodes/pair":
			if r.Header.Get("Authorization") != "Bearer bnode_aabbccddeeff.secret123" {
				http.Error(w, `{"error":"node_unauthorized"}`, http.StatusUnauthorized)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["driver"] != "relay" {
				http.Error(w, `{"error":"invalid_node_driver"}`, http.StatusBadRequest)
				return
			}
			pubPEM, _ := body["public_key"].(string)
			block, _ := pem.Decode([]byte(pubPEM))
			pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
			if err != nil {
				http.Error(w, `{"error":"invalid_node_public_key"}`, http.StatusBadRequest)
				return
			}
			mu.Lock()
			pairCount++
			storedPubKey = pubAny.(ed25519.PublicKey)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"node_id":               "relay-e2e-1",
				"session_id":            "sess1",
				"session_token":         "bnsess_111111111111.token1",
				"session_expires_at":    time.Now().Add(time.Hour).Format(time.RFC3339),
				"heartbeat_interval_ms": 2000,
			})

		case "/cluster/nodes/session":
			var body struct {
				NodeID    string            `json:"node_id"`
				Assertion NodeAuthAssertion `json:"assertion"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			pub := storedPubKey
			mu.Unlock()
			sigBytes, _ := base64.RawURLEncoding.DecodeString(body.Assertion.Signature)
			payload := fmt.Sprintf("bot.node-auth/1\n%s\n%d\n%s", body.NodeID, body.Assertion.TimestampMs, body.Assertion.Nonce)
			if pub == nil || !ed25519.Verify(pub, []byte(payload), sigBytes) {
				http.Error(w, `{"error":"node_unauthorized"}`, http.StatusUnauthorized)
				return
			}
			mu.Lock()
			sessionCount++
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"node_id":               "relay-e2e-1",
				"session_id":            "sess2",
				"session_token":         "bnsess_222222222222.token2",
				"session_expires_at":    time.Now().Add(time.Hour).Format(time.RFC3339),
				"heartbeat_interval_ms": 2000,
			})

		case "/cluster/nodes/ws":
			attempt := wsConnAttempts.Add(1)
			if attempt == 2 && r.Header.Get("Authorization") == "Bearer bnsess_111111111111.token1" {
				// Simulate expired session forcing Ed25519 session re-exchange.
				http.Error(w, `{"error":"node_session_invalid"}`, http.StatusUnauthorized)
				return
			}
			conn, br, err := serverUpgradeWS(w, r)
			if err != nil {
				return
			}
			defer conn.Close()

			readMsg := func() (map[string]any, error) {
				for {
					op, data, err := serverReadFrame(br)
					if err != nil {
						return nil, err
					}
					if op == wsOpPing {
						_ = serverWriteFrame(conn, wsOpPong, data)
						continue
					}
					if op == wsOpPong {
						continue
					}
					var m map[string]any
					if err := json.Unmarshal(data, &m); err != nil {
						return nil, err
					}
					if m["type"] == "hello" || m["type"] == "heartbeat" {
						continue
					}
					return m, nil
				}
			}

			reportResult := func(resErr error) {
				select {
				case testDone <- resErr:
				default:
				}
			}

			if attempt == 1 {
				// 1) Denied target must fail with tunnel_target_denied.
				_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.open", "tunnel_id": "t-deny", "host": "10.0.0.99", "port": 22})
				msg, err := readMsg()
				if err != nil || msg["type"] != "tunnel.error" || msg["error"] != "tunnel_target_denied" {
					reportResult(fmt.Errorf("expected tunnel_target_denied, got %v (err=%v)", msg, err))
					return
				}

				// 2) rpc.request and op.submit must both be explicitly refused.
				_ = serverWriteJSON(conn, map[string]any{"type": "rpc.request", "request_id": "r1"})
				msg, err = readMsg()
				if err != nil || msg["type"] != "rpc.error" || msg["error"] != "relay_rpc_not_supported" {
					reportResult(fmt.Errorf("expected relay_rpc_not_supported for rpc.request, got %v (err=%v)", msg, err))
					return
				}
				_ = serverWriteJSON(conn, map[string]any{"type": "op.submit", "operation_id": "op1", "method": "GET", "path": "/v1/projects"})
				msg, err = readMsg()
				if err != nil || msg["type"] != "op.result" || msg["error"] != "relay_rpc_not_supported" {
					reportResult(fmt.Errorf("expected relay_rpc_not_supported for op.submit, got %v (err=%v)", msg, err))
					return
				}

				// 3) Allowlisted target opens TCP tunnel and relays bytes cleanly.
				_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.open", "tunnel_id": "t-ok", "host": "127.0.0.1", "port": echoPort})
				msg, err = readMsg()
				if err != nil || msg["type"] != "tunnel.opened" || msg["tunnel_id"] != "t-ok" {
					reportResult(fmt.Errorf("expected tunnel.opened, got %v (err=%v)", msg, err))
					return
				}
				_ = serverWriteJSON(conn, map[string]any{
					"type":      "tunnel.data",
					"tunnel_id": "t-ok",
					"data_b64":  base64.StdEncoding.EncodeToString([]byte("ping-relay")),
				})
				msg, err = readMsg()
				if err != nil || msg["type"] != "tunnel.data" {
					reportResult(fmt.Errorf("expected tunnel.data, got %v (err=%v)", msg, err))
					return
				}
				decoded, _ := base64.StdEncoding.DecodeString(msg["data_b64"].(string))
				if string(decoded) != "echo:ping-relay" {
					reportResult(fmt.Errorf("unexpected echo payload %q", string(decoded)))
					return
				}
				_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.close", "tunnel_id": "t-ok"})
				// Force disconnect to test reconnect + session re-exchange.
				return
			}

			// Attempt 3 (after 401 forced Ed25519 session exchange): revoke with close code 4003.
			if r.Header.Get("Authorization") != "Bearer bnsess_222222222222.token2" {
				reportResult(fmt.Errorf("expected refreshed session token, got %q", r.Header.Get("Authorization")))
				return
			}
			// Drain initial hello/heartbeat from the client before sending close 4003 so closing the TCP socket
			// cannot emit a Linux RST over unread receive-buffer bytes and race with client ws.ReadMessage().
			_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
			for i := 0; i < 2; i++ {
				if _, _, err := serverReadFrame(br); err != nil {
					break
				}
			}
			closePayload := make([]byte, 2+len("node_revoked"))
			binary.BigEndian.PutUint16(closePayload[:2], wsCloseCodeRevoked)
			copy(closePayload[2:], "node_revoked")
			_ = serverWriteFrame(conn, wsOpClose, closePayload)
			// Wait briefly for the client's close frame / EOF so the close frame is delivered cleanly without RST.
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			for {
				op, _, err := serverReadFrame(br)
				if err != nil || op == wsOpClose {
					break
				}
			}
			reportResult(nil)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	statePath := filepath.Join(t.TempDir(), "state.json")
	al, err := NewAllowlist([]string{fmt.Sprintf("127.0.0.1:%d", echoPort)}, nil, true)
	if err != nil {
		t.Fatalf("NewAllowlist: %v", err)
	}
	client, err := NewClient(Config{
		CenterURL:    srv.URL,
		PairingToken: "bnode_aabbccddeeff.secret123",
		StatePath:    statePath,
		Allowlist:    al,
		Logger:       log.New(io.Discard, "", 0),
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	runErr := client.Run(ctx)
	if !errors.Is(runErr, ErrNodeRevoked) {
		t.Fatalf("expected ErrNodeRevoked on 4003 close, got %v", runErr)
	}
	select {
	case err := <-testDone:
		if err != nil {
			t.Fatalf("server assertion failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("server test sequence did not complete")
	}

	mu.Lock()
	defer mu.Unlock()
	if pairCount != 1 {
		t.Fatalf("expected pairCount=1, got %d", pairCount)
	}
	if sessionCount != 1 {
		t.Fatalf("expected sessionCount=1 after 401 reconnect, got %d", sessionCount)
	}
}
