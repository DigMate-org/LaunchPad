package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// RelayState stores the persistent Ed25519 node identity and runtime relay options so restarts
// do not need a one-time pairing token or repeated CLI allowlist/log flags.
// Raw pairing tokens and short-lived session tokens are never written to disk.
type RelayState struct {
	CenterURL          string   `json:"center_url"`
	NodeID             string   `json:"node_id"`
	PublicKeyPEM       string   `json:"public_key_pem"`
	PrivateKeyPEM      string   `json:"private_key_pem"`
	PairingTokenSHA256 string   `json:"pairing_token_sha256,omitempty"`
	AllowTargets       []string `json:"allow_targets,omitempty"`
	AllowCIDRs         []string `json:"allow_cidrs,omitempty"`
	NoDefaultLoopback  bool     `json:"no_default_loopback,omitempty"`
	MaxTunnels         int      `json:"max_tunnels,omitempty"`
	LogFile            string   `json:"log_file,omitempty"`
}

// NodeAuthAssertion matches runner/node-protocol.mjs `bot.node-auth/1`.
type NodeAuthAssertion struct {
	NodeID      string `json:"node_id"`
	TimestampMs int64  `json:"timestamp_ms"`
	Nonce       string `json:"nonce"`
	Signature   string `json:"signature"`
}

// ExpandHomePath expands a leading "~", "~/" or "~\" using os.UserHomeDir().
func ExpandHomePath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if trimmed == "~" || strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return "", fmt.Errorf("cannot determine home directory for path %q: %w", raw, err)
		}
		if trimmed == "~" {
			return home, nil
		}
		rest := strings.ReplaceAll(trimmed[2:], `\`, "/")
		return filepath.Join(home, filepath.FromSlash(rest)), nil
	}
	return filepath.Clean(trimmed), nil
}

func DefaultStatePath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", fmt.Errorf("cannot determine home directory for default state path: %w", err)
	}
	return filepath.Join(home, ".bot-ssh-relay", "state.json"), nil
}

func DefaultPidPath(statePath string) string {
	dir := filepath.Dir(statePath)
	base := filepath.Base(statePath)
	if base == "state.json" {
		return filepath.Join(dir, "relay.pid")
	}
	stem := strings.TrimSuffix(base, filepath.Ext(base))
	if stem == "" {
		stem = "relay"
	}
	return filepath.Join(dir, stem+".pid")
}

func DefaultLogPath(statePath string) string {
	dir := filepath.Dir(statePath)
	base := filepath.Base(statePath)
	if base == "state.json" {
		return filepath.Join(dir, "relay.log")
	}
	stem := strings.TrimSuffix(base, filepath.Ext(base))
	if stem == "" {
		stem = "relay"
	}
	return filepath.Join(dir, stem+".log")
}

func HashToken(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return hex.EncodeToString(sum[:])
}

func GenerateEd25519Keypair() (pubPEM, privPEM string, err error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return "", "", err
	}
	pubDER, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return "", "", err
	}
	privDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return "", "", err
	}
	pubBlock := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER})
	privBlock := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER})
	return string(pubBlock), string(privBlock), nil
}

func ParseEd25519PrivateKey(privPEM string) (ed25519.PrivateKey, error) {
	block, _ := pem.Decode([]byte(privPEM))
	if block == nil {
		return nil, errors.New("invalid private key PEM")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("private key is not Ed25519")
	}
	return key, nil
}

func SignNodeAssertion(nodeID, privPEM string, now time.Time) (NodeAuthAssertion, error) {
	key, err := ParseEd25519PrivateKey(privPEM)
	if err != nil {
		return NodeAuthAssertion{}, err
	}
	nonceBytes := make([]byte, 18)
	if _, err := rand.Read(nonceBytes); err != nil {
		return NodeAuthAssertion{}, err
	}
	nonce := base64.RawURLEncoding.EncodeToString(nonceBytes)
	ts := now.UnixMilli()
	payload := fmt.Sprintf("bot.node-auth/1\n%s\n%d\n%s", nodeID, ts, nonce)
	sig := base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, []byte(payload)))
	return NodeAuthAssertion{
		NodeID:      nodeID,
		TimestampMs: ts,
		Nonce:       nonce,
		Signature:   sig,
	}, nil
}

func LoadState(path string) (*RelayState, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var st RelayState
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, fmt.Errorf("invalid state file %s: %w", path, err)
	}
	if st.PrivateKeyPEM != "" {
		if _, err := ParseEd25519PrivateKey(st.PrivateKeyPEM); err != nil {
			return nil, fmt.Errorf("corrupt private key in %s: %w", path, err)
		}
	}
	return &st, nil
}

// buildWindowsUserOnlySDDL constructs a protected Windows DACL string (SDDL) granting
// Full Access exclusively to the given user SID and Local SYSTEM, blocking inherited reads.
func buildWindowsUserOnlySDDL(userSID string) (string, error) {
	if len(userSID) < 5 || len(userSID) > 128 || !strings.HasPrefix(userSID, "S-1-") {
		return "", fmt.Errorf("invalid Windows user SID: %q", userSID)
	}
	for i := 4; i < len(userSID); i++ {
		ch := userSID[i]
		if (ch < '0' || ch > '9') && ch != '-' {
			return "", fmt.Errorf("invalid Windows user SID: %q", userSID)
		}
	}
	if strings.HasSuffix(userSID, "-") || strings.Contains(userSID, "--") {
		return "", fmt.Errorf("invalid Windows user SID: %q", userSID)
	}
	return fmt.Sprintf("D:P(A;;FA;;;%s)(A;;FA;;;SY)", userSID), nil
}

func SaveState(path string, st *RelayState) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	tmp, err := os.CreateTemp(dir, ".state-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(0o600); err != nil {
			_ = tmp.Close()
			return err
		}
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := restrictStateFile(tmpPath); err != nil {
		return fmt.Errorf("protect state file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		if runtime.GOOS == "windows" {
			_ = os.Remove(path)
			if err2 := os.Rename(tmpPath, path); err2 != nil {
				return err2
			}
		} else {
			return err
		}
	}
	cleanup = false
	if err := restrictStateFile(path); err != nil {
		return fmt.Errorf("protect state file: %w", err)
	}
	return nil
}
