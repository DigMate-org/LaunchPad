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
	"os/exec"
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

func TestRotatingLogFileAndPaths(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "logs", "relay.log")

	rl, err := OpenRotatingLogFile(logPath, 64)
	if err != nil {
		t.Fatalf("OpenRotatingLogFile: %v", err)
	}
	if _, err := rl.Write([]byte("line-1-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n")); err != nil {
		t.Fatalf("write 1: %v", err)
	}
	if _, err := rl.Write([]byte("line-2-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n")); err != nil {
		t.Fatalf("write 2: %v", err)
	}
	if _, err := rl.Write([]byte("line-3-cccc\n")); err != nil {
		t.Fatalf("write 3: %v", err)
	}
	if err := rl.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	if _, err := os.Stat(logPath + ".1"); err != nil {
		t.Fatalf("expected rotated backup file %s.1: %v", logPath, err)
	}
	tail, err := ReadLogTail(logPath, 1)
	if err != nil {
		t.Fatalf("ReadLogTail: %v", err)
	}
	if tail != "line-3-cccc\n" {
		t.Fatalf("unexpected tail: %q", tail)
	}

	// PID ownership removal check: removing with non-matching PID must leave the PID file intact.
	pidPath := DefaultPidPath(filepath.Join(dir, "state.json"))
	if filepath.Base(pidPath) != "relay.pid" {
		t.Fatalf("unexpected default pid path: %s", pidPath)
	}
	if filepath.Base(DefaultLogPath(filepath.Join(dir, "state.json"))) != "relay.log" {
		t.Fatalf("unexpected default log path")
	}
	if err := WritePIDFile(pidPath, &PIDRecord{PID: 999991, StatePath: filepath.Join(dir, "state.json")}); err != nil {
		t.Fatalf("WritePIDFile: %v", err)
	}
	RemovePIDFileIfOwned(pidPath, 111111)
	if _, err := os.Stat(pidPath); err != nil {
		t.Fatalf("RemovePIDFileIfOwned wrongly removed another PID's file: %v", err)
	}
	RemovePIDFileIfOwned(pidPath, 999991)
	if _, err := os.Stat(pidPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected owned PID file to be removed, err=%v", err)
	}

	expanded, err := ExpandHomePath("~/.bot-ssh-relay/nodes/n1/relay.log")
	if err != nil {
		t.Fatalf("ExpandHomePath: %v", err)
	}
	if strings.HasPrefix(expanded, "~") || !strings.HasSuffix(filepath.ToSlash(expanded), "/.bot-ssh-relay/nodes/n1/relay.log") {
		t.Fatalf("unexpected expanded home path: %q", expanded)
	}
}

func TestRotatingLogFileFailureRecovery(t *testing.T) {
	// 1. Read-only log directory during rotation: rotation fails, handle stays open,
	//    and logging continues appending to the current log file without nil-deref.
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		dir := t.TempDir()
		logDir := filepath.Join(dir, "ro-logs")
		logPath := filepath.Join(logDir, "relay.log")
		rl, err := OpenRotatingLogFile(logPath, 32)
		if err != nil {
			t.Fatalf("OpenRotatingLogFile: %v", err)
		}
		defer func() {
			_ = os.Chmod(logDir, 0o700)
			_ = rl.Close()
		}()
		if _, err := rl.Write([]byte("initial-line-12345678901234567890\n")); err != nil {
			t.Fatalf("initial write: %v", err)
		}
		if err := os.Chmod(logDir, 0o500); err != nil {
			t.Fatalf("chmod 0500: %v", err)
		}
		if _, err := rl.Write([]byte("after-ro-1\n")); err != nil {
			t.Fatalf("write during read-only rotation failed: %v", err)
		}
		if _, err := rl.Write([]byte("after-ro-2\n")); err != nil {
			t.Fatalf("second write after failed rotation failed: %v", err)
		}
		_ = os.Chmod(logDir, 0o700)
		tail, err := ReadLogTail(logPath, 10)
		if err != nil {
			t.Fatalf("ReadLogTail: %v", err)
		}
		if !strings.Contains(tail, "after-ro-1\n") || !strings.Contains(tail, "after-ro-2\n") {
			t.Fatalf("expected post-failure log lines to remain in %s, got: %q", logPath, tail)
		}
	}

	// 2. Deleted log directory (writable parent) during rotation: recreates directory and heals logPath on disk.
	{
		dir := t.TempDir()
		logDir := filepath.Join(dir, "deleted-logs")
		logPath := filepath.Join(logDir, "relay.log")
		rl, err := OpenRotatingLogFile(logPath, 32)
		if err != nil {
			t.Fatalf("OpenRotatingLogFile: %v", err)
		}
		defer rl.Close()
		if _, err := rl.Write([]byte("before-delete-12345678901234567890\n")); err != nil {
			t.Fatalf("write before delete: %v", err)
		}
		if err := os.RemoveAll(logDir); err != nil {
			t.Fatalf("RemoveAll: %v", err)
		}
		if _, err := rl.Write([]byte("healed-after-delete\n")); err != nil {
			t.Fatalf("write after dir delete failed: %v", err)
		}
		tail, err := ReadLogTail(logPath, 10)
		if err != nil {
			t.Fatalf("ReadLogTail healed: %v", err)
		}
		if !strings.Contains(tail, "healed-after-delete\n") {
			t.Fatalf("expected recreated log file to contain healed line, got: %q", tail)
		}
	}

	// 3. Unrecoverable rotation failure (Windows-style pre-close while path is blocked by a regular file):
	//    must return an error instead of panicking on nil r.file, and automatically recover once unblocked.
	{
		dir := t.TempDir()
		logDir := filepath.Join(dir, "blocked-logs")
		logPath := filepath.Join(logDir, "relay.log")
		rl, err := OpenRotatingLogFile(logPath, 32)
		if err != nil {
			t.Fatalf("OpenRotatingLogFile: %v", err)
		}
		defer rl.Close()
		if _, err := rl.Write([]byte("line-before-block-12345678901234567890\n")); err != nil {
			t.Fatalf("initial write: %v", err)
		}
		if err := os.RemoveAll(logDir); err != nil {
			t.Fatalf("RemoveAll: %v", err)
		}
		// Block logDir path with a regular file so neither MkdirAll nor OpenFile can succeed.
		if err := os.WriteFile(logDir, []byte("blocker"), 0o600); err != nil {
			t.Fatalf("write blocker file: %v", err)
		}
		rl.mu.Lock()
		rotErr := rl.rotateWithPreCloseLocked()
		rl.mu.Unlock()
		if rotErr == nil {
			t.Fatal("expected rotateWithPreCloseLocked to fail when log dir is blocked by a file")
		}
		// Subsequent Write must surface a clean error rather than panicking on nil r.file.
		if _, err := rl.Write([]byte("while-blocked\n")); err == nil {
			t.Fatal("expected Write to surface error while log path is blocked")
		}
		// Remove blocker file -> next Write must self-heal by reopening logPath!
		if err := os.Remove(logDir); err != nil {
			t.Fatalf("remove blocker: %v", err)
		}
		if _, err := rl.Write([]byte("recovered-after-unblock\n")); err != nil {
			t.Fatalf("expected Write to recover after unblocking log path, got: %v", err)
		}
		tail, err := ReadLogTail(logPath, 10)
		if err != nil {
			t.Fatalf("ReadLogTail recovered: %v", err)
		}
		if !strings.Contains(tail, "recovered-after-unblock\n") {
			t.Fatalf("expected recovered log line, got: %q", tail)
		}
	}
}

var (
	sharedRelayBinOnce sync.Once
	sharedRelayBinDir  string
	sharedRelayBinPath string
	sharedRelayBinErr  error
)

func TestMain(m *testing.M) {
	code := m.Run()
	if sharedRelayBinDir != "" {
		_ = os.RemoveAll(sharedRelayBinDir)
	}
	os.Exit(code)
}

func getCompiledRelayBinary(t *testing.T) string {
	t.Helper()
	goBin, err := exec.LookPath("go")
	if err != nil {
		t.Skip("go binary not in PATH")
	}
	sharedRelayBinOnce.Do(func() {
		dir, err := os.MkdirTemp("", "relay-test-bin-*")
		if err != nil {
			sharedRelayBinErr = err
			return
		}
		sharedRelayBinDir = dir
		binPath := filepath.Join(dir, "bot-ssh-relay")
		if runtime.GOOS == "windows" {
			binPath += ".exe"
		}
		out, err := exec.Command(goBin, "build", "-o", binPath, ".").CombinedOutput()
		if err != nil {
			sharedRelayBinErr = fmt.Errorf("go build failed: %w\n%s", err, string(out))
			return
		}
		sharedRelayBinPath = binPath
	})
	if sharedRelayBinErr != nil {
		t.Fatalf("%v", sharedRelayBinErr)
	}
	return sharedRelayBinPath
}

func TestDaemonStartStatusLogsRestartStop(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix signal daemon lifecycle test")
	}
	binPath := getCompiledRelayBinary(t)

	var (
		mu             sync.Mutex
		storedPubKey   ed25519.PublicKey
		connectedCount atomic.Int32
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cluster/nodes/pair":
			if r.Header.Get("Authorization") != "Bearer bnode_001122334455.daemonsecret" {
				http.Error(w, `{"error":"node_unauthorized"}`, http.StatusUnauthorized)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			pubPEM, _ := body["public_key"].(string)
			block, _ := pem.Decode([]byte(pubPEM))
			pubAny, _ := x509.ParsePKIXPublicKey(block.Bytes)
			mu.Lock()
			storedPubKey = pubAny.(ed25519.PublicKey)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"node_id":               "relay-daemon-1",
				"session_id":            "sess-pair",
				"session_token":         "bnsess_pair.token",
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
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"node_id":               "relay-daemon-1",
				"session_id":            "sess-run",
				"session_token":         "bnsess_run.token",
				"session_expires_at":    time.Now().Add(time.Hour).Format(time.RFC3339),
				"heartbeat_interval_ms": 2000,
			})
		case "/cluster/nodes/ws":
			conn, br, err := serverUpgradeWS(w, r)
			if err != nil {
				return
			}
			defer conn.Close()
			connectedCount.Add(1)
			for {
				op, data, err := serverReadFrame(br)
				if err != nil {
					return
				}
				if op == wsOpPing {
					_ = serverWriteFrame(conn, wsOpPong, data)
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	workDir := t.TempDir()
	stateFile := filepath.Join(workDir, "state.json")
	logFile := filepath.Join(workDir, "custom.log")
	pidFile := DefaultPidPath(stateFile)

	t.Cleanup(func() {
		_, _, _ = StopDaemon(pidFile, 3*time.Second)
	})

	// 1. Start in background with pairing token via env var, custom log file, and custom allow-target.
	startCmd := exec.Command(binPath, "start",
		"--center", srv.URL,
		"--state", stateFile,
		"--log-file", logFile,
		"--allow-target", "192.168.10.20:2222",
	)
	startCmd.Env = append(os.Environ(), "BOT_NODE_PAIRING_TOKEN=bnode_001122334455.daemonsecret")
	startOut, err := startCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("start failed: %v\n%s", err, string(startOut))
	}
	if !strings.Contains(string(startOut), "started in background") {
		t.Fatalf("unexpected start output: %s", string(startOut))
	}

	// Wait for background daemon to establish WS connection.
	deadline := time.Now().Add(8 * time.Second)
	for connectedCount.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if connectedCount.Load() < 1 {
		logText, _ := os.ReadFile(logFile)
		t.Fatalf("background daemon never connected; log:\n%s", string(logText))
	}

	// Verify state.json persisted allow_targets & log_file and never stored raw token.
	st, err := LoadState(stateFile)
	if err != nil || st == nil {
		t.Fatalf("LoadState: %v", err)
	}
	if len(st.AllowTargets) != 1 || st.AllowTargets[0] != "192.168.10.20:2222" || st.LogFile != logFile {
		t.Fatalf("unexpected persisted runtime options: %+v", st)
	}
	rawState, _ := os.ReadFile(stateFile)
	if strings.Contains(string(rawState), "daemonsecret") {
		t.Fatal("raw pairing token leaked into state.json")
	}

	rec1, err := ReadPIDFile(pidFile)
	if err != nil || rec1 == nil || rec1.PID <= 0 {
		t.Fatalf("expected valid PID file after start, got rec=%+v err=%v", rec1, err)
	}

	// 2. status exits 0 and reports running + log path.
	statusOut, err := exec.Command(binPath, "status", "--state", stateFile).CombinedOutput()
	if err != nil {
		t.Fatalf("status failed while running: %v\n%s", err, string(statusOut))
	}
	if !strings.Contains(string(statusOut), "running") || !strings.Contains(string(statusOut), logFile) {
		t.Fatalf("unexpected status output: %s", string(statusOut))
	}

	// 3. logs subcommand prints connection log entries from custom log file.
	logsOut, err := exec.Command(binPath, "logs", "--state", stateFile, "-n", "20").CombinedOutput()
	if err != nil {
		t.Fatalf("logs failed: %v\n%s", err, string(logsOut))
	}
	if !strings.Contains(string(logsOut), "connected as relay-daemon-1") {
		t.Fatalf("expected connected log line, got:\n%s", string(logsOut))
	}

	// 4. restart without repeating flags replaces PID and reconnects while preserving allow_targets + log_file.
	restartOut, err := exec.Command(binPath, "restart", "--state", stateFile).CombinedOutput()
	if err != nil {
		t.Fatalf("restart failed: %v\n%s", err, string(restartOut))
	}
	deadline = time.Now().Add(8 * time.Second)
	for connectedCount.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if connectedCount.Load() < 2 {
		logText, _ := os.ReadFile(logFile)
		t.Fatalf("restarted daemon never reconnected; log:\n%s", string(logText))
	}
	rec2, err := ReadPIDFile(pidFile)
	if err != nil || rec2 == nil || rec2.PID == rec1.PID {
		t.Fatalf("expected new PID after restart (old=%d, new=%+v)", rec1.PID, rec2)
	}
	stAfterRestart, _ := LoadState(stateFile)
	if len(stAfterRestart.AllowTargets) != 1 || stAfterRestart.AllowTargets[0] != "192.168.10.20:2222" {
		t.Fatalf("restart lost persisted allow_targets: %+v", stAfterRestart)
	}

	// 5. stop terminates daemon cleanly and status then exits 1 (stopped).
	stopOut, err := exec.Command(binPath, "stop", "--state", stateFile).CombinedOutput()
	if err != nil {
		t.Fatalf("stop failed: %v\n%s", err, string(stopOut))
	}
	if !strings.Contains(string(stopOut), "stopped") {
		t.Fatalf("unexpected stop output: %s", string(stopOut))
	}
	if _, err := os.Stat(pidFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected PID file removed after stop, err=%v", err)
	}
	if err := exec.Command(binPath, "status", "--state", stateFile).Run(); err == nil {
		t.Fatal("expected status to exit non-zero when stopped")
	}
}

func TestReissuePreservesPersistedPolicyAndSanitizesDaemonEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix signal daemon lifecycle test")
	}
	binPath := getCompiledRelayBinary(t)

	// Local TCP echo server on non-22 port to verify live allowlist enforcement across token reissue.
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
				buf := make([]byte, 256)
				n, _ := conn.Read(buf)
				if n > 0 {
					_, _ = conn.Write(buf[:n])
				}
			}(c)
		}
	}()

	var (
		mu              sync.Mutex
		activeToken     = "bnode_111111111111.tok1"
		storedPubKey    ed25519.PublicKey
		expectResetMode bool
		lastHelloMetric map[string]any
		connectedCount  atomic.Int32
		tunnelCheckCh   = make(chan error, 8)
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cluster/nodes/pair":
			mu.Lock()
			expectedAuth := "Bearer " + activeToken
			mu.Unlock()
			if r.Header.Get("Authorization") != expectedAuth {
				http.Error(w, `{"error":"node_unauthorized"}`, http.StatusUnauthorized)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			pubPEM, _ := body["public_key"].(string)
			block, _ := pem.Decode([]byte(pubPEM))
			pubAny, _ := x509.ParsePKIXPublicKey(block.Bytes)
			mu.Lock()
			storedPubKey = pubAny.(ed25519.PublicKey)
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"node_id":               "relay-reissue-1",
				"session_id":            "sess-pair",
				"session_token":         "bnsess_reissue.pair",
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
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"node_id":               "relay-reissue-1",
				"session_id":            "sess-run",
				"session_token":         "bnsess_reissue.run",
				"session_expires_at":    time.Now().Add(time.Hour).Format(time.RFC3339),
				"heartbeat_interval_ms": 2000,
			})
		case "/cluster/nodes/ws":
			conn, br, err := serverUpgradeWS(w, r)
			if err != nil {
				return
			}
			defer conn.Close()
			connNum := connectedCount.Add(1)

			readTunnelMsg := func() (map[string]any, error) {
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
					if m["type"] == "hello" {
						if metrics, ok := m["metrics"].(map[string]any); ok {
							mu.Lock()
							lastHelloMetric = metrics
							mu.Unlock()
						}
						continue
					}
					if m["type"] == "heartbeat" {
						continue
					}
					return m, nil
				}
			}

			mu.Lock()
			inResetMode := expectResetMode
			mu.Unlock()

			if !inResetMode {
				// Before reset: echoPort allowed, default loopback 127.0.0.1:22 denied.
				_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.open", "tunnel_id": fmt.Sprintf("deny-%d", connNum), "host": "127.0.0.1", "port": 22})
				msg, err := readTunnelMsg()
				if err != nil || msg["type"] != "tunnel.error" || msg["error"] != "tunnel_target_denied" {
					tunnelCheckCh <- fmt.Errorf("conn %d: expected 127.0.0.1:22 denied, got %v err=%v", connNum, msg, err)
					return
				}
				_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.open", "tunnel_id": fmt.Sprintf("ok-%d", connNum), "host": "127.0.0.1", "port": echoPort})
				msg, err = readTunnelMsg()
				if err != nil || msg["type"] != "tunnel.opened" {
					tunnelCheckCh <- fmt.Errorf("conn %d: expected echoPort opened, got %v err=%v", connNum, msg, err)
					return
				}
				_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.close", "tunnel_id": fmt.Sprintf("ok-%d", connNum)})
				tunnelCheckCh <- nil
			} else {
				// After reset: echoPort denied, while 127.0.0.1:22 is NO LONGER denied by allowlist!
				_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.open", "tunnel_id": fmt.Sprintf("deny-echo-%d", connNum), "host": "127.0.0.1", "port": echoPort})
				msg, err := readTunnelMsg()
				if err != nil || msg["type"] != "tunnel.error" || msg["error"] != "tunnel_target_denied" {
					tunnelCheckCh <- fmt.Errorf("conn %d (reset): expected echoPort denied, got %v err=%v", connNum, msg, err)
					return
				}
				_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.open", "tunnel_id": fmt.Sprintf("allow-22-%d", connNum), "host": "127.0.0.1", "port": 22})
				msg, err = readTunnelMsg()
				if err != nil {
					tunnelCheckCh <- fmt.Errorf("conn %d (reset): reading 127.0.0.1:22 response failed: %v", connNum, err)
					return
				}
				if msg["type"] == "tunnel.error" && msg["error"] == "tunnel_target_denied" {
					tunnelCheckCh <- fmt.Errorf("conn %d (reset): expected 127.0.0.1:22 allowed after --no-default-loopback=false, got tunnel_target_denied", connNum)
					return
				}
				if msg["type"] == "tunnel.opened" {
					_ = serverWriteJSON(conn, map[string]any{"type": "tunnel.close", "tunnel_id": fmt.Sprintf("allow-22-%d", connNum)})
				}
				tunnelCheckCh <- nil
			}

			for {
				op, data, err := serverReadFrame(br)
				if err != nil {
					return
				}
				if op == wsOpPing {
					_ = serverWriteFrame(conn, wsOpPong, data)
				}
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	workDir := t.TempDir()
	stateFile := filepath.Join(workDir, "state.json")
	customLog := filepath.Join(workDir, "custom-reissue.log")
	pidFile := DefaultPidPath(stateFile)
	t.Cleanup(func() {
		_, _, _ = StopDaemon(pidFile, 3*time.Second)
	})

	targetSpec := fmt.Sprintf("127.0.0.1:%d", echoPort)

	// 1. Initial start with custom allow-target, allow-cidr, --no-default-loopback, custom --log-file,
	// AND a conflicting BOT_CENTER_URL in the environment (SpawnDaemon must pass resolved --center and strip env).
	cmd1 := exec.Command(binPath, "start",
		"--center", srv.URL,
		"--state", stateFile,
		"--log-file", customLog,
		"--allow-target", targetSpec,
		"--allow-cidr", "192.168.99.0/24:22",
		"--no-default-loopback",
	)
	cmd1.Env = append(os.Environ(),
		"BOT_NODE_PAIRING_TOKEN=bnode_111111111111.tok1",
		"BOT_CENTER_URL=http://127.0.0.1:1",
	)
	if out, err := cmd1.CombinedOutput(); err != nil {
		t.Fatalf("initial start failed: %v\n%s", err, string(out))
	}
	select {
	case err := <-tunnelCheckCh:
		if err != nil {
			t.Fatalf("initial tunnel check failed: %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for initial daemon connection")
	}

	// 2. Compute-nodes style token reissue: NEW BOT_NODE_PAIRING_TOKEN with NO allowlist flags and NO --log-file.
	mu.Lock()
	activeToken = "bnode_222222222222.tok2"
	mu.Unlock()
	cmd2 := exec.Command(binPath, "start", "--center", srv.URL, "--state", stateFile)
	cmd2.Env = append(os.Environ(),
		"BOT_NODE_PAIRING_TOKEN=bnode_222222222222.tok2",
		"BOT_CENTER_URL=http://127.0.0.1:1",
	)
	if out, err := cmd2.CombinedOutput(); err != nil {
		t.Fatalf("reissue start failed: %v\n%s", err, string(out))
	}
	select {
	case err := <-tunnelCheckCh:
		if err != nil {
			t.Fatalf("post-reissue tunnel check failed: %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for reissued daemon connection")
	}

	st2, err := LoadState(stateFile)
	if err != nil || st2 == nil {
		t.Fatalf("LoadState after reissue: %v", err)
	}
	if len(st2.AllowTargets) != 1 || st2.AllowTargets[0] != targetSpec ||
		len(st2.AllowCIDRs) != 1 || st2.AllowCIDRs[0] != "192.168.99.0/24:22" ||
		!st2.NoDefaultLoopback || st2.LogFile != customLog {
		t.Fatalf("reissue dropped persisted policy/logFile: %+v", st2)
	}

	// 3. Form-style reissue: NEW token with ONLY --allow-target (omitting --allow-cidr, --no-default-loopback, --log-file).
	mu.Lock()
	activeToken = "bnode_333333333333.tok3"
	mu.Unlock()
	cmd3 := exec.Command(binPath, "start", "--center", srv.URL, "--state", stateFile, "--allow-target", targetSpec)
	cmd3.Env = append(os.Environ(), "BOT_NODE_PAIRING_TOKEN=bnode_333333333333.tok3")
	if out, err := cmd3.CombinedOutput(); err != nil {
		t.Fatalf("form reissue start failed: %v\n%s", err, string(out))
	}
	select {
	case err := <-tunnelCheckCh:
		if err != nil {
			t.Fatalf("post-form-reissue tunnel check failed: %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for form-reissued daemon connection")
	}
	st3, _ := LoadState(stateFile)
	if len(st3.AllowCIDRs) != 1 || st3.AllowCIDRs[0] != "192.168.99.0/24:22" || !st3.NoDefaultLoopback || st3.LogFile != customLog {
		t.Fatalf("form reissue dropped persisted CIDRs/noDefaultLoopback/logFile: %+v", st3)
	}

	// 4. `logs --state <state>` without `--log-file` reads the custom persisted log file cleanly.
	logsOut, err := exec.Command(binPath, "logs", "--state", stateFile, "-n", "20").CombinedOutput()
	if err != nil {
		t.Fatalf("logs without --log-file failed: %v\n%s", err, string(logsOut))
	}
	if !strings.Contains(string(logsOut), "connected as relay-reissue-1") {
		t.Fatalf("expected logs to read persisted custom log file %s, got:\n%s", customLog, string(logsOut))
	}

	// 5. Offline stop + reconnect `start --state <state>` (WITHOUT `--center`) under stale conflicting env vars
	// MUST still prefer state.json over inherited BOT_CENTER_URL / BOT_RELAY_*!
	if out, err := exec.Command(binPath, "stop", "--state", stateFile).CombinedOutput(); err != nil {
		t.Fatalf("stop failed: %v\n%s", err, string(out))
	}
	cmd5 := exec.Command(binPath, "start", "--state", stateFile)
	cmd5.Env = append(os.Environ(),
		"BOT_CENTER_URL=http://127.0.0.1:1",
		"BOT_RELAY_ALLOW_TARGETS=10.255.255.1:1",
		"BOT_RELAY_ALLOW_CIDRS=10.255.0.0/16:22",
		"BOT_RELAY_LOG_FILE="+filepath.Join(workDir, "wrong-env.log"),
	)
	if out, err := cmd5.CombinedOutput(); err != nil {
		t.Fatalf("offline reconnect start under stale env failed: %v\n%s", err, string(out))
	}
	select {
	case err := <-tunnelCheckCh:
		if err != nil {
			t.Fatalf("post-offline-reconnect tunnel check failed: %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for offline-reconnected daemon")
	}
	st5, _ := LoadState(stateFile)
	if st5.CenterURL != srv.URL || len(st5.AllowTargets) != 1 || st5.AllowTargets[0] != targetSpec ||
		len(st5.AllowCIDRs) != 1 || st5.AllowCIDRs[0] != "192.168.99.0/24:22" ||
		!st5.NoDefaultLoopback || st5.LogFile != customLog {
		t.Fatalf("stale env vars clobbered persisted state on offline reconnect: %+v", st5)
	}

	// 6. Online `--add-allow-target` adds a second target WITHOUT dropping the first saved target,
	// and reports updated policy metrics in hello.
	cmd6 := exec.Command(binPath, "restart", "--center", srv.URL, "--state", stateFile, "--add-allow-target", "127.0.0.1:2299")
	if out, err := cmd6.CombinedOutput(); err != nil {
		t.Fatalf("online --add-allow-target restart failed: %v\n%s", err, string(out))
	}
	select {
	case err := <-tunnelCheckCh:
		if err != nil {
			t.Fatalf("post-add-target tunnel check failed: %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for add-target restarted daemon")
	}
	st6, _ := LoadState(stateFile)
	if len(st6.AllowTargets) != 2 || st6.AllowTargets[0] != targetSpec || st6.AllowTargets[1] != "127.0.0.1:2299" {
		t.Fatalf("expected --add-allow-target to preserve existing targets and append new one, got %+v", st6.AllowTargets)
	}
	mu.Lock()
	helloMetrics := lastHelloMetric
	mu.Unlock()
	if helloMetrics == nil || helloMetrics["relay_no_default_loopback"] != true {
		t.Fatalf("expected hello metrics to report relay_no_default_loopback=true, got %+v", helloMetrics)
	}

	// 7. Explicit reset round-trip: `--no-default-loopback=false --clear-allow-cidrs --clear-allow-targets --default-log-file`
	// resets all policy to defaults, re-enables 127.0.0.1:22, denies echoPort, and switches logs back to DefaultLogPath!
	mu.Lock()
	expectResetMode = true
	mu.Unlock()
	cmd7 := exec.Command(binPath, "restart",
		"--center", srv.URL,
		"--state", stateFile,
		"--no-default-loopback=false",
		"--clear-allow-cidrs",
		"--clear-allow-targets",
		"--default-log-file",
	)
	if out, err := cmd7.CombinedOutput(); err != nil {
		t.Fatalf("online reset restart failed: %v\n%s", err, string(out))
	}
	select {
	case err := <-tunnelCheckCh:
		if err != nil {
			t.Fatalf("post-reset tunnel check failed: %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("timed out waiting for reset daemon")
	}
	st7, _ := LoadState(stateFile)
	expectedDefaultLog, _ := filepath.Abs(DefaultLogPath(stateFile))
	if st7.NoDefaultLoopback || len(st7.AllowTargets) != 0 || len(st7.AllowCIDRs) != 0 || st7.LogFile != expectedDefaultLog {
		t.Fatalf("explicit reset did not clear persisted policy/logFile: got %+v (want log=%s)", st7, expectedDefaultLog)
	}
	resetLogsOut, err := exec.Command(binPath, "logs", "--state", stateFile, "-n", "20").CombinedOutput()
	if err != nil || !strings.Contains(string(resetLogsOut), "connected as relay-reissue-1") {
		t.Fatalf("expected logs after --default-log-file reset to read %s, err=%v out=%s", expectedDefaultLog, err, string(resetLogsOut))
	}
}
