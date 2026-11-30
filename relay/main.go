package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
)

type stringSliceFlag []string

func (s *stringSliceFlag) String() string {
	return strings.Join(*s, ",")
}

func (s *stringSliceFlag) Set(val string) error {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return errors.New("value must not be empty")
	}
	*s = append(*s, trimmed)
	return nil
}

func splitEnvList(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func main() {
	var (
		centerURL         string
		pairingToken      string
		statePath         string
		allowTargets      stringSliceFlag
		allowCIDRs        stringSliceFlag
		noDefaultLoopback bool
		maxTunnels        int
		showVersion       bool
	)

	fs := flag.NewFlagSet("bot-ssh-relay", flag.ExitOnError)
	fs.StringVar(&centerURL, "center", strings.TrimSpace(os.Getenv("BOT_CENTER_URL")), "Control plane origin URL (e.g. https://bot.example.com)")
	fs.StringVar(&pairingToken, "token", strings.TrimSpace(os.Getenv("BOT_NODE_PAIRING_TOKEN")), "One-time node pairing token (prefer BOT_NODE_PAIRING_TOKEN env var to keep it out of process argv)")
	fs.StringVar(&statePath, "state", strings.TrimSpace(os.Getenv("BOT_RELAY_STATE_FILE")), "Path to persistent Ed25519 state file (default ~/.bot-ssh-relay/state.json)")
	fs.Var(&allowTargets, "allow-target", "Additional allowed TCP target <host:port> (repeatable; default allows loopback SSH 127.0.0.1:22, [::1]:22, localhost:22)")
	fs.Var(&allowCIDRs, "allow-cidr", "Additional allowed CIDR target <cidr>:<port> (repeatable, e.g. 192.168.1.0/24:22)")
	fs.BoolVar(&noDefaultLoopback, "no-default-loopback", false, "Disable default loopback SSH allowlist (127.0.0.1:22, [::1]:22, localhost:22)")
	fs.IntVar(&maxTunnels, "max-tunnels", defaultMaxTunnels, "Maximum concurrent TCP tunnels")
	fs.BoolVar(&showVersion, "version", false, "Print version and exit")
	fs.Usage = func() {
		fmt.Fprintf(os.Stderr, "bot-ssh-relay %s — lightweight reverse SSH TCP relay client for launchpad\n\n", version)
		fmt.Fprintf(os.Stderr, "Usage:\n  BOT_NODE_PAIRING_TOKEN=<bnode_...> bot-ssh-relay --center <origin> [options]\n  bot-ssh-relay [options]   (after initial pairing)\n\nOptions:\n")
		fs.PrintDefaults()
	}

	_ = fs.Parse(os.Args[1:])
	// Clear one-time pairing token from process environment once captured.
	_ = os.Unsetenv("BOT_NODE_PAIRING_TOKEN")

	if showVersion {
		fmt.Printf("bot-ssh-relay %s\n", version)
		return
	}

	if envTargets := splitEnvList(os.Getenv("BOT_RELAY_ALLOW_TARGETS")); len(envTargets) > 0 {
		allowTargets = append(allowTargets, envTargets...)
	}
	if envCIDRs := splitEnvList(os.Getenv("BOT_RELAY_ALLOW_CIDRS")); len(envCIDRs) > 0 {
		allowCIDRs = append(allowCIDRs, envCIDRs...)
	}

	if statePath == "" {
		defPath, err := DefaultStatePath()
		if err != nil {
			fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
			os.Exit(1)
		}
		statePath = defPath
	}

	allowlist, err := NewAllowlist(allowTargets, allowCIDRs, !noDefaultLoopback)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		os.Exit(2)
	}

	logger := log.New(os.Stderr, "", log.LstdFlags)
	client, err := NewClient(Config{
		CenterURL:    centerURL,
		PairingToken: pairingToken,
		StatePath:    statePath,
		Allowlist:    allowlist,
		MaxTunnels:   maxTunnels,
		Logger:       logger,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		os.Exit(2)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := client.Run(ctx); err != nil {
		if errors.Is(err, ErrNodeRevoked) {
			os.Exit(3)
		}
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] fatal: %v\n", err)
		os.Exit(1)
	}
}
