package main

import (
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
)

type targetRule struct {
	host string
	addr netip.Addr
	isIP bool
	port int
}

type cidrRule struct {
	prefix netip.Prefix
	port   int
}

// Allowlist enforces default-deny TCP forwarding targets.
// By default, only loopback SSH (127.0.0.1:22, [::1]:22, localhost:22) is allowed.
type Allowlist struct {
	defaultLoopback bool
	targets         []targetRule
	cidrs           []cidrRule
}

func NewAllowlist(allowTargets, allowCIDRs []string, includeDefaultLoopback bool) (*Allowlist, error) {
	al := &Allowlist{
		defaultLoopback: includeDefaultLoopback,
	}
	if includeDefaultLoopback {
		al.targets = append(al.targets,
			targetRule{addr: netip.MustParseAddr("127.0.0.1"), isIP: true, port: 22},
			targetRule{addr: netip.MustParseAddr("::1"), isIP: true, port: 22},
		)
	}
	for _, raw := range allowTargets {
		rule, err := parseTargetRule(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid --allow-target %q: %w", raw, err)
		}
		al.targets = append(al.targets, rule)
	}
	for _, raw := range allowCIDRs {
		rule, err := parseCIDRRule(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid --allow-cidr %q: %w", raw, err)
		}
		al.cidrs = append(al.cidrs, rule)
	}
	return al, nil
}

func parsePort(raw string) (int, error) {
	if raw == "" || strings.HasPrefix(raw, "0") {
		return 0, fmt.Errorf("invalid port %q", raw)
	}
	port, err := strconv.Atoi(raw)
	if err != nil || port < 1 || port > 65535 {
		return 0, fmt.Errorf("port out of range: %q", raw)
	}
	return port, nil
}

func hasUnsafeHostChars(s string) bool {
	if s == "" || len(s) > 255 {
		return true
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c >= 0x7f {
			return true
		}
	}
	return false
}

func parseTargetRule(raw string) (targetRule, error) {
	trimmed := strings.TrimSpace(raw)
	host, portStr, err := net.SplitHostPort(trimmed)
	if err != nil {
		return targetRule{}, fmt.Errorf("expected <host:port>: %w", err)
	}
	port, err := parsePort(portStr)
	if err != nil {
		return targetRule{}, err
	}
	host = strings.TrimSpace(host)
	if hasUnsafeHostChars(host) {
		return targetRule{}, fmt.Errorf("invalid host %q", host)
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return targetRule{
			addr: addr.Unmap(),
			isIP: true,
			port: port,
		}, nil
	}
	if strings.ContainsAny(host, "[]") {
		return targetRule{}, fmt.Errorf("invalid host %q", host)
	}
	lower := strings.TrimSuffix(strings.ToLower(host), ".")
	if lower == "" {
		return targetRule{}, fmt.Errorf("empty host")
	}
	return targetRule{
		host: lower,
		isIP: false,
		port: port,
	}, nil
}

func parseCIDRRule(raw string) (cidrRule, error) {
	trimmed := strings.TrimSpace(raw)
	idx := strings.LastIndexByte(trimmed, ':')
	if idx <= 0 || idx >= len(trimmed)-1 {
		return cidrRule{}, fmt.Errorf("expected <cidr>:<port>")
	}
	cidrPart := strings.TrimSpace(trimmed[:idx])
	portStr := strings.TrimSpace(trimmed[idx+1:])
	if strings.HasPrefix(cidrPart, "[") && strings.HasSuffix(cidrPart, "]") {
		cidrPart = cidrPart[1 : len(cidrPart)-1]
	}
	port, err := parsePort(portStr)
	if err != nil {
		return cidrRule{}, err
	}
	prefix, err := netip.ParsePrefix(cidrPart)
	if err != nil {
		return cidrRule{}, fmt.Errorf("invalid CIDR %q: %w", cidrPart, err)
	}
	addr := prefix.Addr()
	if addr.Is4In6() {
		addr = addr.Unmap()
		bits := prefix.Bits() - 96
		if bits < 0 {
			bits = 0
		}
		prefix = netip.PrefixFrom(addr, bits)
	}
	return cidrRule{
		prefix: prefix.Masked(),
		port:   port,
	}, nil
}

// Check returns the concrete dial address(es) if host:port is permitted by the allowlist.
// Default localhost:22 resolves strictly to loopback literals to prevent hosts/DNS escape.
func (a *Allowlist) Check(rawHost string, port int) ([]string, bool) {
	if a == nil || port < 1 || port > 65535 {
		return nil, false
	}
	if hasUnsafeHostChars(rawHost) {
		return nil, false
	}
	host := rawHost
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		host = host[1 : len(host)-1]
	}
	if hasUnsafeHostChars(host) {
		return nil, false
	}
	portStr := strconv.Itoa(port)

	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		for _, rule := range a.targets {
			if rule.isIP && rule.port == port && rule.addr == addr {
				return []string{net.JoinHostPort(addr.String(), portStr)}, true
			}
		}
		for _, rule := range a.cidrs {
			if rule.port == port && rule.prefix.Contains(addr) {
				return []string{net.JoinHostPort(addr.String(), portStr)}, true
			}
		}
		return nil, false
	}

	if strings.ContainsAny(host, "[]") {
		return nil, false
	}
	lower := strings.TrimSuffix(strings.ToLower(host), ".")
	if lower == "" {
		return nil, false
	}

	if a.defaultLoopback && lower == "localhost" && port == 22 {
		return []string{"127.0.0.1:22", "[::1]:22"}, true
	}

	for _, rule := range a.targets {
		if !rule.isIP && rule.port == port && rule.host == lower {
			return []string{net.JoinHostPort(lower, portStr)}, true
		}
	}
	return nil, false
}
