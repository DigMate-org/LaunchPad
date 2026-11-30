package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	protocolVersion      = 1
	minProtocolVersion   = 1
	defaultHeartbeatMs   = 10_000
	wsCloseCodeRevoked   = 4003
	maxReconnectBackoff  = 30 * time.Second
	initReconnectBackoff = 1 * time.Second
)

var (
	version        = "dev"
	ErrNodeRevoked = errors.New("relay node has been revoked by control plane")
)

type Config struct {
	CenterURL         string
	PairingToken      string
	StatePath         string
	Allowlist         *Allowlist
	AllowTargets      []string
	AllowCIDRs        []string
	NoDefaultLoopback bool
	LogFile           string
	MaxTunnels        int
	Logger            *log.Logger
	HTTPClient        *http.Client
}

type authResponse struct {
	NodeID              string `json:"node_id"`
	SessionID           string `json:"session_id"`
	SessionToken        string `json:"session_token"`
	SessionExpiresAt    string `json:"session_expires_at"`
	HeartbeatIntervalMs int    `json:"heartbeat_interval_ms"`
	Error               string `json:"error"`
	Detail              string `json:"detail"`
}

type apiError struct {
	Status int
	Code   string
	Detail string
}

func (e *apiError) Error() string {
	if e.Detail != "" {
		return fmt.Sprintf("HTTP %d (%s): %s", e.Status, e.Code, e.Detail)
	}
	return fmt.Sprintf("HTTP %d (%s)", e.Status, e.Code)
}

type inboundFrame struct {
	Type        string `json:"type"`
	TunnelID    string `json:"tunnel_id"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	DataB64     string `json:"data_b64"`
	RequestID   string `json:"request_id"`
	OperationID string `json:"operation_id"`
}

type Client struct {
	cfg        Config
	httpClient *http.Client
	log        *log.Logger

	mu                sync.Mutex
	state             *RelayState
	sessionToken      string
	sessionExpiresAt  time.Time
	heartbeatInterval time.Duration
}

func NewClient(cfg Config) (*Client, error) {
	if cfg.Allowlist == nil {
		return nil, errors.New("allowlist is required")
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{
			Timeout: 20 * time.Second,
			Transport: &http.Transport{
				Proxy: http.ProxyFromEnvironment,
			},
		}
	}
	logger := cfg.Logger
	if logger == nil {
		logger = log.Default()
	}
	return &Client{
		cfg:               cfg,
		httpClient:        hc,
		log:               logger,
		heartbeatInterval: defaultHeartbeatMs * time.Millisecond,
	}, nil
}

func normalizeCenterURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid --center URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("--center must use http:// or https://, got %q", u.Scheme)
	}
	if u.Host == "" {
		return "", errors.New("--center URL missing host")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}

func (c *Client) postJSON(ctx context.Context, endpoint string, bearer string, payload any) (*authResponse, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return nil, err
	}
	var parsed authResponse
	_ = json.Unmarshal(rawResp, &parsed)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		code := parsed.Error
		if code == "" {
			code = fmt.Sprintf("http_%d", resp.StatusCode)
		}
		return nil, &apiError{
			Status: resp.StatusCode,
			Code:   code,
			Detail: parsed.Detail,
		}
	}
	return &parsed, nil
}

func (c *Client) agentVersionString() string {
	return "bot-ssh-relay/" + version
}

func (c *Client) ensureSession(ctx context.Context, forceRefresh bool) (string, string, time.Duration, error) {
	c.mu.Lock()
	if !forceRefresh && c.sessionToken != "" && c.state != nil && c.state.NodeID != "" && time.Now().Add(2*time.Minute).Before(c.sessionExpiresAt) {
		tok := c.sessionToken
		nodeID := c.state.NodeID
		hb := c.heartbeatInterval
		c.mu.Unlock()
		return nodeID, tok, hb, nil
	}
	c.mu.Unlock()

	if c.state == nil && c.cfg.StatePath != "" {
		loaded, err := LoadState(c.cfg.StatePath)
		if err != nil {
			return "", "", 0, err
		}
		c.state = loaded
	}

	centerURL, err := normalizeCenterURL(c.cfg.CenterURL)
	if err != nil {
		return "", "", 0, err
	}
	if centerURL == "" && c.state != nil {
		centerURL = c.state.CenterURL
	}
	if centerURL == "" {
		return "", "", 0, errors.New("--center (or BOT_CENTER_URL) is required when no saved state exists")
	}

	token := strings.TrimSpace(c.cfg.PairingToken)
	tokenHash := ""
	if token != "" {
		tokenHash = HashToken(token)
	}

	needPair := c.state == nil ||
		c.state.NodeID == "" ||
		c.state.PrivateKeyPEM == "" ||
		c.state.CenterURL != centerURL ||
		(tokenHash != "" && c.state.PairingTokenSHA256 != tokenHash)

	if needPair {
		if token == "" {
			return "", "", 0, errors.New("--token (or BOT_NODE_PAIRING_TOKEN) is required for initial pairing")
		}
		pubPEM, privPEM, err := GenerateEd25519Keypair()
		if err != nil {
			return "", "", 0, fmt.Errorf("generate Ed25519 keypair: %w", err)
		}
		resp, err := c.postJSON(ctx, centerURL+"/cluster/nodes/pair", token, map[string]any{
			"public_key":           pubPEM,
			"protocol_version":     protocolVersion,
			"min_protocol_version": minProtocolVersion,
			"agent_version":        c.agentVersionString(),
			"driver":               "relay",
			"os":                   runtime.GOOS,
			"arch":                 runtime.GOARCH,
			"transport":            "websocket",
		})
		if err != nil {
			var ae *apiError
			if errors.As(err, &ae) && ae.Code == "node_revoked" {
				return "", "", 0, ErrNodeRevoked
			}
			return "", "", 0, fmt.Errorf("pair failed: %w", err)
		}
		st := &RelayState{
			CenterURL:          centerURL,
			NodeID:             resp.NodeID,
			PublicKeyPEM:       pubPEM,
			PrivateKeyPEM:      privPEM,
			PairingTokenSHA256: tokenHash,
			AllowTargets:       append([]string(nil), c.cfg.AllowTargets...),
			AllowCIDRs:         append([]string(nil), c.cfg.AllowCIDRs...),
			NoDefaultLoopback:  c.cfg.NoDefaultLoopback,
			MaxTunnels:         c.cfg.MaxTunnels,
			LogFile:            c.cfg.LogFile,
		}
		if c.cfg.StatePath != "" {
			if err := SaveState(c.cfg.StatePath, st); err != nil {
				return "", "", 0, fmt.Errorf("persist relay state: %w", err)
			}
		}
		c.applySession(st, resp)
		c.log.Printf("[bot-ssh-relay] paired as node %s (center=%s, state=%s)", st.NodeID, centerURL, c.cfg.StatePath)
		return st.NodeID, resp.SessionToken, c.heartbeatInterval, nil
	}

	assertion, err := SignNodeAssertion(c.state.NodeID, c.state.PrivateKeyPEM, time.Now())
	if err != nil {
		return "", "", 0, fmt.Errorf("sign node assertion: %w", err)
	}
	resp, err := c.postJSON(ctx, centerURL+"/cluster/nodes/session", "", map[string]any{
		"node_id":              c.state.NodeID,
		"assertion":            assertion,
		"protocol_version":     protocolVersion,
		"min_protocol_version": minProtocolVersion,
		"agent_version":        c.agentVersionString(),
		"os":                   runtime.GOOS,
		"arch":                 runtime.GOARCH,
		"transport":            "websocket",
	})
	if err != nil {
		var ae *apiError
		if errors.As(err, &ae) && ae.Code == "node_revoked" {
			return "", "", 0, ErrNodeRevoked
		}
		return "", "", 0, fmt.Errorf("session exchange failed: %w", err)
	}
	c.applySession(c.state, resp)
	return c.state.NodeID, resp.SessionToken, c.heartbeatInterval, nil
}

// Prepare ensures the node is paired (performing initial pairing synchronously when a pairing token
// is needed so invalid/expired tokens fail immediately) and persists updated runtime options into
// statePath before spawning a detached background daemon.
func (c *Client) Prepare(ctx context.Context) (*RelayState, error) {
	if c.state == nil && c.cfg.StatePath != "" {
		loaded, err := LoadState(c.cfg.StatePath)
		if err != nil {
			return nil, err
		}
		c.state = loaded
	}

	centerURL, err := normalizeCenterURL(c.cfg.CenterURL)
	if err != nil {
		return nil, err
	}
	if centerURL == "" && c.state != nil {
		centerURL = c.state.CenterURL
	}
	if centerURL == "" {
		return nil, errors.New("--center (or BOT_CENTER_URL) is required when no saved state exists")
	}

	token := strings.TrimSpace(c.cfg.PairingToken)
	tokenHash := ""
	if token != "" {
		tokenHash = HashToken(token)
	}
	needPair := c.state == nil ||
		c.state.NodeID == "" ||
		c.state.PrivateKeyPEM == "" ||
		c.state.CenterURL != centerURL ||
		(tokenHash != "" && c.state.PairingTokenSHA256 != tokenHash)

	if needPair {
		if _, _, _, err := c.ensureSession(ctx, false); err != nil {
			return nil, err
		}
	}

	c.mu.Lock()
	st := *c.state
	c.mu.Unlock()

	st.CenterURL = centerURL
	st.AllowTargets = append([]string(nil), c.cfg.AllowTargets...)
	st.AllowCIDRs = append([]string(nil), c.cfg.AllowCIDRs...)
	st.NoDefaultLoopback = c.cfg.NoDefaultLoopback
	st.MaxTunnels = c.cfg.MaxTunnels
	st.LogFile = c.cfg.LogFile
	if c.cfg.StatePath != "" {
		if err := SaveState(c.cfg.StatePath, &st); err != nil {
			return nil, fmt.Errorf("persist relay state: %w", err)
		}
	}
	c.mu.Lock()
	c.state = &st
	c.mu.Unlock()
	return &st, nil
}

func (c *Client) applySession(st *RelayState, resp *authResponse) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state = st
	c.sessionToken = resp.SessionToken
	exp, err := time.Parse(time.RFC3339Nano, resp.SessionExpiresAt)
	if err != nil {
		exp = time.Now().Add(45 * time.Minute)
	}
	c.sessionExpiresAt = exp
	if resp.HeartbeatIntervalMs >= 500 && resp.HeartbeatIntervalMs <= 60_000 {
		c.heartbeatInterval = time.Duration(resp.HeartbeatIntervalMs) * time.Millisecond
	}
}

func (c *Client) invalidateSession() {
	c.mu.Lock()
	c.sessionToken = ""
	c.sessionExpiresAt = time.Time{}
	c.mu.Unlock()
}

func (c *Client) runSingleConnection(ctx context.Context, nodeID, centerURL, sessionToken string, heartbeatInterval time.Duration) error {
	wsURL := centerURL + "/cluster/nodes/ws"
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+sessionToken)

	ws, err := DialWS(ctx, wsURL, headers, 15*time.Second)
	if err != nil {
		return err
	}
	defer ws.Close()

	connCtx, cancelConn := context.WithCancel(ctx)
	defer cancelConn()

	// Cancel WS immediately when outer context is cancelled.
	go func() {
		<-connCtx.Done()
		_ = ws.CloseWithCode(1000, "client_shutdown")
	}()

	var lastActivity atomic.Int64
	lastActivity.Store(time.Now().UnixNano())
	readIdleLimit := max(heartbeatInterval*4, 30*time.Second)
	ws.SetActivityHook(func() {
		lastActivity.Store(time.Now().UnixNano())
		_ = ws.SetReadDeadline(time.Now().Add(readIdleLimit))
	})
	_ = ws.SetReadDeadline(time.Now().Add(readIdleLimit))

	tunnels := NewTunnelManager(c.cfg.Allowlist, ws.WriteJSON, c.cfg.MaxTunnels)
	defer tunnels.CloseAll()

	relayMetrics := func() map[string]any {
		targets := c.cfg.AllowTargets
		if targets == nil {
			targets = []string{}
		}
		cidrs := c.cfg.AllowCIDRs
		if cidrs == nil {
			cidrs = []string{}
		}
		return map[string]any{
			"relay_allow_targets":       targets,
			"relay_allow_cidrs":         cidrs,
			"relay_no_default_loopback": c.cfg.NoDefaultLoopback,
			"relay_log_file":            c.cfg.LogFile,
		}
	}

	// Announce hello + initial heartbeat (including active relay policy metrics so the console can hydrate & edit them).
	if err := ws.WriteJSON(map[string]any{
		"type":             "hello",
		"node_id":          nodeID,
		"driver":           "relay",
		"os":               runtime.GOOS,
		"arch":             runtime.GOARCH,
		"agent_version":    c.agentVersionString(),
		"protocol_version": protocolVersion,
		"metrics":          relayMetrics(),
	}); err != nil {
		return err
	}

	sendHeartbeat := func() error {
		return ws.WriteJSON(map[string]any{
			"type":          "heartbeat",
			"node_id":       nodeID,
			"os":            runtime.GOOS,
			"arch":          runtime.GOARCH,
			"agent_version": c.agentVersionString(),
			"transport":     "websocket",
			"metrics":       relayMetrics(),
		})
	}
	if err := sendHeartbeat(); err != nil {
		return err
	}
	c.log.Printf("[bot-ssh-relay] connected as %s via websocket", nodeID)

	var hbWG sync.WaitGroup
	hbWG.Add(1)
	go func() {
		defer hbWG.Done()
		ticker := time.NewTicker(heartbeatInterval)
		defer ticker.Stop()
		for {
			select {
			case <-connCtx.Done():
				return
			case <-ticker.C:
				if err := sendHeartbeat(); err != nil {
					cancelConn()
					return
				}
				_ = ws.WritePing(nil)
			}
		}
	}()

	var readErr error
	for {
		opcode, payload, err := ws.ReadMessage()
		if err != nil {
			readErr = err
			break
		}
		if opcode != wsOpText {
			continue
		}
		var frame inboundFrame
		if err := json.Unmarshal(payload, &frame); err != nil {
			continue
		}
		switch frame.Type {
		case "tunnel.open":
			tunnels.Open(connCtx, frame.TunnelID, frame.Host, frame.Port)
		case "tunnel.data":
			tunnels.WriteData(frame.TunnelID, frame.DataB64)
		case "tunnel.close":
			tunnels.CloseTunnel(frame.TunnelID)
		case "rpc.request":
			// Explicitly refuse all RPC requests; relay only performs allowlisted TCP forwarding.
			_ = ws.WriteJSON(map[string]any{
				"type":       "rpc.error",
				"request_id": frame.RequestID,
				"error":      "relay_rpc_not_supported",
			})
		case "op.submit", "op.resume":
			// Explicitly refuse container/manager operations.
			_ = ws.WriteJSON(map[string]any{
				"type":         "op.result",
				"operation_id": frame.OperationID,
				"ok":           false,
				"status":       403,
				"error":        "relay_rpc_not_supported",
			})
		}
	}

	cancelConn()
	hbWG.Wait()
	return readErr
}

// Run maintains the reverse WebSocket connection with exponential backoff until ctx is cancelled or node is revoked.
func (c *Client) Run(ctx context.Context) error {
	backoff := initReconnectBackoff
	forceRefresh := false

	for {
		if ctx.Err() != nil {
			return nil
		}

		nodeID, sessionToken, hb, err := c.ensureSession(ctx, forceRefresh)
		forceRefresh = false
		if err != nil {
			if errors.Is(err, ErrNodeRevoked) {
				c.log.Printf("[bot-ssh-relay] %v; exiting", err)
				return ErrNodeRevoked
			}
			if ctx.Err() != nil {
				return nil
			}
			c.log.Printf("[bot-ssh-relay] auth error: %v (retrying in %s)", err, backoff)
			if !sleepWithJitter(ctx, backoff) {
				return nil
			}
			backoff = nextBackoff(backoff)
			continue
		}

		c.mu.Lock()
		centerURL := c.state.CenterURL
		c.mu.Unlock()

		connStart := time.Now()
		err = c.runSingleConnection(ctx, nodeID, centerURL, sessionToken, hb)
		if ctx.Err() != nil {
			return nil
		}

		if time.Since(connStart) > 15*time.Second {
			backoff = initReconnectBackoff
		}

		var closeErr *WSCloseError
		if errors.As(err, &closeErr) && (closeErr.Code == wsCloseCodeRevoked || closeErr.Reason == "node_revoked") {
			c.log.Printf("[bot-ssh-relay] disconnected: %v; exiting", closeErr)
			return ErrNodeRevoked
		}

		var hsErr *WSHandshakeError
		if errors.As(err, &hsErr) {
			if hsErr.StatusCode == http.StatusForbidden && strings.Contains(hsErr.Body, "node_revoked") {
				c.log.Printf("[bot-ssh-relay] rejected: %v; exiting", hsErr)
				return ErrNodeRevoked
			}
			if hsErr.StatusCode == http.StatusUnauthorized {
				// Session expired or invalidated; exchange a fresh session via Ed25519 assertion immediately on next cycle.
				c.invalidateSession()
				forceRefresh = true
			}
		} else {
			// Re-exchange session if close to expiry.
			c.mu.Lock()
			if time.Now().Add(2 * time.Minute).After(c.sessionExpiresAt) {
				forceRefresh = true
			}
			c.mu.Unlock()
		}

		c.log.Printf("[bot-ssh-relay] connection closed (%v); reconnecting in %s", err, backoff)
		if !sleepWithJitter(ctx, backoff) {
			return nil
		}
		backoff = nextBackoff(backoff)
	}
}

func nextBackoff(cur time.Duration) time.Duration {
	next := cur * 2
	if next > maxReconnectBackoff {
		return maxReconnectBackoff
	}
	return next
}

func sleepWithJitter(ctx context.Context, base time.Duration) bool {
	jitterRange := int64(base / 4)
	delay := base
	if jitterRange > 0 {
		delay += time.Duration(rand.Int64N(jitterRange))
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
