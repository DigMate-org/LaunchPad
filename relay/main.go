package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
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

type cliOptions struct {
	centerURL         string
	pairingToken      string
	statePath         string
	pidPath           string
	logFile           string
	defaultLogFile    bool
	allowTargets      stringSliceFlag
	addAllowTargets   stringSliceFlag
	clearAllowTargets bool
	allowCIDRs        stringSliceFlag
	clearAllowCIDRs   bool
	noDefaultLoopback bool
	maxTunnels        int
	showVersion       bool
	daemonChild       bool
	logLines          int

	// Inherited environment fallbacks are stored separately so stateful `start/restart/run/logs --state`
	// always prefers persisted state.json over stale exported BOT_CENTER_URL / BOT_RELAY_* variables.
	envCenterURL    string
	envAllowTargets []string
	envAllowCIDRs   []string
	envLogFile      string

	// cliFlags records ONLY flags explicitly passed on the command line.
	cliFlags map[string]bool
}

func dedupeStrings(items ...[]string) []string {
	seen := make(map[string]struct{})
	var out []string
	for _, list := range items {
		for _, item := range list {
			trimmed := strings.TrimSpace(item)
			if trimmed == "" {
				continue
			}
			if _, ok := seen[trimmed]; ok {
				continue
			}
			seen[trimmed] = struct{}{}
			out = append(out, trimmed)
		}
	}
	return out
}

func parseCLIOptions(cmdName string, args []string) (*cliOptions, error) {
	opts := &cliOptions{
		cliFlags:        make(map[string]bool),
		envCenterURL:    strings.TrimSpace(os.Getenv("BOT_CENTER_URL")),
		envAllowTargets: splitEnvList(os.Getenv("BOT_RELAY_ALLOW_TARGETS")),
		envAllowCIDRs:   splitEnvList(os.Getenv("BOT_RELAY_ALLOW_CIDRS")),
		envLogFile:      strings.TrimSpace(os.Getenv("BOT_RELAY_LOG_FILE")),
	}
	fs := flag.NewFlagSet("bot-ssh-relay "+cmdName, flag.ContinueOnError)
	fs.StringVar(&opts.centerURL, "center", "", "Control plane origin URL (e.g. https://bot.example.com)")
	fs.StringVar(&opts.pairingToken, "token", strings.TrimSpace(os.Getenv("BOT_NODE_PAIRING_TOKEN")), "One-time node pairing token (prefer BOT_NODE_PAIRING_TOKEN env var)")
	fs.StringVar(&opts.statePath, "state", strings.TrimSpace(os.Getenv("BOT_RELAY_STATE_FILE")), "Path to persistent Ed25519 state file (default ~/.bot-ssh-relay/state.json)")
	fs.StringVar(&opts.pidPath, "pid-file", strings.TrimSpace(os.Getenv("BOT_RELAY_PID_FILE")), "Path to background daemon PID file (default alongside state file)")
	fs.StringVar(&opts.logFile, "log-file", "", "Path to log file (default alongside state file in background mode)")
	fs.BoolVar(&opts.defaultLogFile, "default-log-file", false, "Reset persisted log file path back to the default path alongside state.json")
	fs.Var(&opts.allowTargets, "allow-target", "Replace allowed TCP targets with <host:port> (repeatable; default allows loopback SSH 127.0.0.1:22, [::1]:22, localhost:22)")
	fs.Var(&opts.addAllowTargets, "add-allow-target", "Append an allowed TCP target <host:port> without removing other persisted targets (repeatable)")
	fs.BoolVar(&opts.clearAllowTargets, "clear-allow-targets", false, "Clear persisted --allow-target entries before applying any new target flags")
	fs.Var(&opts.allowCIDRs, "allow-cidr", "Replace allowed CIDR targets with <cidr>:<port> (repeatable, e.g. 192.168.1.0/24:22)")
	fs.BoolVar(&opts.clearAllowCIDRs, "clear-allow-cidrs", false, "Clear persisted --allow-cidr entries before applying any new CIDR flags")
	fs.BoolVar(&opts.noDefaultLoopback, "no-default-loopback", false, "Disable default loopback SSH allowlist (pass --no-default-loopback=false to re-enable)")
	fs.IntVar(&opts.maxTunnels, "max-tunnels", defaultMaxTunnels, "Maximum concurrent TCP tunnels")
	fs.BoolVar(&opts.showVersion, "version", false, "Print version and exit")
	fs.BoolVar(&opts.daemonChild, "daemon-child", false, "Internal flag used by background daemon worker")
	fs.IntVar(&opts.logLines, "n", 50, "Number of log lines to display (for logs subcommand)")
	fs.Usage = func() {
		printUsage()
		fs.PrintDefaults()
	}

	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	fs.Visit(func(f *flag.Flag) {
		opts.cliFlags[f.Name] = true
	})

	// Clear one-time pairing token from process environment once captured.
	_ = os.Unsetenv("BOT_NODE_PAIRING_TOKEN")

	return opts, nil
}

func printUsage() {
	fmt.Fprintf(os.Stderr, "bot-ssh-relay %s — lightweight reverse SSH TCP relay client for launchpad\n\n", version)
	fmt.Fprintf(os.Stderr, "Usage:\n")
	fmt.Fprintf(os.Stderr, "  BOT_NODE_PAIRING_TOKEN=<bnode_...> bot-ssh-relay start --center <origin> [options]\n")
	fmt.Fprintf(os.Stderr, "  bot-ssh-relay run [options]       Run in foreground (default when no subcommand given)\n")
	fmt.Fprintf(os.Stderr, "  bot-ssh-relay start [options]     Start detached background daemon with log file\n")
	fmt.Fprintf(os.Stderr, "  bot-ssh-relay stop [options]      Stop running background daemon\n")
	fmt.Fprintf(os.Stderr, "  bot-ssh-relay restart [options]   Restart background daemon using saved settings\n")
	fmt.Fprintf(os.Stderr, "  bot-ssh-relay status [options]    Show background daemon status and configuration\n")
	fmt.Fprintf(os.Stderr, "  bot-ssh-relay logs [options]      Print recent log lines (-n 50)\n")
	fmt.Fprintf(os.Stderr, "  bot-ssh-relay version             Print version\n\nOptions:\n")
}

func resolvePaths(opts *cliOptions, saved *RelayState, requireLogDefault bool) (statePath, pidPath, logPath string, err error) {
	if opts.statePath == "" {
		statePath, err = DefaultStatePath()
		if err != nil {
			return "", "", "", err
		}
	} else {
		statePath, err = ExpandHomePath(opts.statePath)
		if err != nil {
			return "", "", "", err
		}
	}
	if abs, absErr := filepath.Abs(statePath); absErr == nil {
		statePath = abs
	}

	if opts.pidPath != "" {
		pidPath, err = ExpandHomePath(opts.pidPath)
		if err != nil {
			return "", "", "", err
		}
	} else {
		pidPath = DefaultPidPath(statePath)
	}
	if abs, absErr := filepath.Abs(pidPath); absErr == nil {
		pidPath = abs
	}

	rawLog := ""
	if opts.defaultLogFile {
		rawLog = ""
	} else if opts.cliFlags["log-file"] {
		rawLog = strings.TrimSpace(opts.logFile)
	} else if saved != nil && saved.LogFile != "" {
		rawLog = saved.LogFile
	} else if opts.envLogFile != "" {
		rawLog = opts.envLogFile
	}
	if rawLog != "" {
		logPath, err = ExpandHomePath(rawLog)
		if err != nil {
			return "", "", "", err
		}
	} else if requireLogDefault || opts.defaultLogFile {
		logPath = DefaultLogPath(statePath)
	}
	if logPath != "" {
		if abs, absErr := filepath.Abs(logPath); absErr == nil {
			logPath = abs
		}
	}
	return statePath, pidPath, logPath, nil
}

func mergeRuntimeConfig(opts *cliOptions, saved *RelayState) (centerURL string, allowTargets, allowCIDRs []string, noDefaultLoopback bool, maxTunnels int) {
	// Precedence: explicit CLI flags > persisted state.json (same control plane) > inherited env fallbacks > defaults.
	if opts.cliFlags["center"] {
		centerURL = strings.TrimSpace(opts.centerURL)
	} else if saved != nil && strings.TrimSpace(saved.CenterURL) != "" {
		centerURL = strings.TrimSpace(saved.CenterURL)
	} else {
		centerURL = opts.envCenterURL
	}

	sameCenter := saved != nil && (saved.CenterURL == "" || centerURL == "" ||
		strings.EqualFold(strings.TrimRight(saved.CenterURL, "/"), strings.TrimRight(centerURL, "/")))

	switch {
	case opts.clearAllowTargets:
		allowTargets = dedupeStrings(opts.allowTargets, opts.addAllowTargets)
	case opts.cliFlags["allow-target"]:
		allowTargets = dedupeStrings(opts.allowTargets, opts.addAllowTargets)
	case sameCenter:
		allowTargets = dedupeStrings(saved.AllowTargets, opts.addAllowTargets)
	default:
		allowTargets = dedupeStrings(opts.envAllowTargets, opts.addAllowTargets)
	}

	switch {
	case opts.clearAllowCIDRs:
		allowCIDRs = dedupeStrings(opts.allowCIDRs)
	case opts.cliFlags["allow-cidr"]:
		allowCIDRs = dedupeStrings(opts.allowCIDRs)
	case sameCenter:
		allowCIDRs = dedupeStrings(saved.AllowCIDRs)
	default:
		allowCIDRs = dedupeStrings(opts.envAllowCIDRs)
	}

	if opts.cliFlags["no-default-loopback"] {
		noDefaultLoopback = opts.noDefaultLoopback
	} else if sameCenter {
		noDefaultLoopback = saved.NoDefaultLoopback
	} else {
		noDefaultLoopback = false
	}

	maxTunnels = opts.maxTunnels
	if !opts.cliFlags["max-tunnels"] && sameCenter && saved.MaxTunnels > 0 {
		maxTunnels = saved.MaxTunnels
	}
	return centerURL, allowTargets, allowCIDRs, noDefaultLoopback, maxTunnels
}

func runForeground(opts *cliOptions) int {
	statePath, err := func() (string, error) {
		if opts.statePath == "" {
			return DefaultStatePath()
		}
		return ExpandHomePath(opts.statePath)
	}()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	saved, err := LoadState(statePath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}

	statePath, pidPath, logPath, err := resolvePaths(opts, saved, opts.daemonChild)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	centerURL, allowTargets, allowCIDRs, noDefaultLoopback, maxTunnels := mergeRuntimeConfig(opts, saved)

	allowlist, err := NewAllowlist(allowTargets, allowCIDRs, !noDefaultLoopback)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 2
	}

	var logWriter io.Writer = os.Stderr
	var rotLog *RotatingLogFile
	if logPath != "" {
		rotLog, err = OpenRotatingLogFile(logPath, defaultLogMaxBytes)
		if err != nil {
			fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
			return 1
		}
		defer rotLog.Close()
		if opts.daemonChild {
			logWriter = rotLog
		} else {
			logWriter = io.MultiWriter(os.Stderr, rotLog)
		}
	}

	if opts.daemonChild {
		ignoreSighup()
		exe, _ := os.Executable()
		nodeID := ""
		if saved != nil {
			nodeID = saved.NodeID
		}
		_ = WritePIDFile(pidPath, &PIDRecord{
			PID:       os.Getpid(),
			NodeID:    nodeID,
			StatePath: statePath,
			LogPath:   logPath,
			ExecName:  filepath.Base(exe),
			StartedAt: time.Now().UTC().Format(time.RFC3339),
		})
		defer RemovePIDFileIfOwned(pidPath, os.Getpid())
	}

	logger := log.New(logWriter, "", log.LstdFlags)
	client, err := NewClient(Config{
		CenterURL:         centerURL,
		PairingToken:      opts.pairingToken,
		StatePath:         statePath,
		Allowlist:         allowlist,
		AllowTargets:      allowTargets,
		AllowCIDRs:        allowCIDRs,
		NoDefaultLoopback: noDefaultLoopback,
		LogFile:           logPath,
		MaxTunnels:        maxTunnels,
		Logger:            logger,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := client.Run(ctx); err != nil {
		if errors.Is(err, ErrNodeRevoked) {
			return 3
		}
		logger.Printf("[bot-ssh-relay] fatal: %v", err)
		return 1
	}
	return 0
}

func runStart(opts *cliOptions) int {
	rawStatePath, err := func() (string, error) {
		if opts.statePath == "" {
			return DefaultStatePath()
		}
		return ExpandHomePath(opts.statePath)
	}()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	saved, err := LoadState(rawStatePath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}

	statePath, pidPath, logPath, err := resolvePaths(opts, saved, true)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	centerURL, allowTargets, allowCIDRs, noDefaultLoopback, maxTunnels := mergeRuntimeConfig(opts, saved)

	allowlist, err := NewAllowlist(allowTargets, allowCIDRs, !noDefaultLoopback)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 2
	}

	// Stop any prior daemon for this state before updating config / pairing / restarting.
	if stopped, oldPID, stopErr := StopDaemon(pidPath, 5*time.Second); stopErr != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] warning: failed stopping previous daemon (pid=%d): %v\n", oldPID, stopErr)
	} else if stopped {
		fmt.Printf("[bot-ssh-relay] stopped previous instance (pid=%d)\n", oldPID)
	}

	logger := log.New(os.Stderr, "", log.LstdFlags)
	client, err := NewClient(Config{
		CenterURL:         centerURL,
		PairingToken:      opts.pairingToken,
		StatePath:         statePath,
		Allowlist:         allowlist,
		AllowTargets:      allowTargets,
		AllowCIDRs:        allowCIDRs,
		NoDefaultLoopback: noDefaultLoopback,
		LogFile:           logPath,
		MaxTunnels:        maxTunnels,
		Logger:            logger,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 2
	}

	prepCtx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	st, err := client.Prepare(prepCtx)
	if err != nil {
		if errors.Is(err, ErrNodeRevoked) {
			fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
			return 3
		}
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}

	exePath, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] resolve executable: %v\n", err)
		return 1
	}

	rec, err := SpawnDaemon(exePath, st.CenterURL, statePath, pidPath, logPath, st.NodeID)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}

	fmt.Printf("[bot-ssh-relay] started in background (pid=%d, node=%s)\n", rec.PID, st.NodeID)
	fmt.Printf("[bot-ssh-relay] state: %s\n", statePath)
	fmt.Printf("[bot-ssh-relay] log:   %s\n", logPath)
	fmt.Printf("[bot-ssh-relay] pid:   %s\n", pidPath)
	return 0
}

func runStop(opts *cliOptions) int {
	statePath, pidPath, _, err := resolvePaths(opts, nil, false)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	stopped, pid, err := StopDaemon(pidPath, 5*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] stop failed (pid=%d): %v\n", pid, err)
		return 1
	}
	if !stopped {
		fmt.Printf("[bot-ssh-relay] not running (state=%s)\n", statePath)
		return 0
	}
	fmt.Printf("[bot-ssh-relay] stopped (pid=%d, state=%s)\n", pid, statePath)
	return 0
}

func runStatus(opts *cliOptions) int {
	rawStatePath, err := func() (string, error) {
		if opts.statePath == "" {
			return DefaultStatePath()
		}
		return ExpandHomePath(opts.statePath)
	}()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	saved, _ := LoadState(rawStatePath)
	statePath, pidPath, logPath, err := resolvePaths(opts, saved, true)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	running, rec, err := CheckDaemonStatus(pidPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] status error: %v\n", err)
		return 1
	}
	nodeID := ""
	centerURL := ""
	if saved != nil {
		nodeID = saved.NodeID
		centerURL = saved.CenterURL
	}
	if nodeID == "" && rec != nil {
		nodeID = rec.NodeID
	}
	if running {
		fmt.Printf("[bot-ssh-relay] running (pid=%d", rec.PID)
		if nodeID != "" {
			fmt.Printf(", node=%s", nodeID)
		}
		fmt.Printf(")\n")
	} else {
		fmt.Printf("[bot-ssh-relay] stopped")
		if nodeID != "" {
			fmt.Printf(" (node=%s)", nodeID)
		}
		fmt.Printf("\n")
	}
	if centerURL != "" {
		fmt.Printf("[bot-ssh-relay] center: %s\n", centerURL)
	}
	fmt.Printf("[bot-ssh-relay] state:  %s\n", statePath)
	fmt.Printf("[bot-ssh-relay] log:    %s\n", logPath)
	fmt.Printf("[bot-ssh-relay] pid:    %s\n", pidPath)
	if saved != nil && (len(saved.AllowTargets) > 0 || len(saved.AllowCIDRs) > 0 || saved.NoDefaultLoopback) {
		fmt.Printf("[bot-ssh-relay] allow:  targets=%v cidrs=%v default_loopback=%v\n",
			saved.AllowTargets, saved.AllowCIDRs, !saved.NoDefaultLoopback)
	}
	if running {
		return 0
	}
	return 1
}

func runLogs(opts *cliOptions) int {
	rawStatePath, err := func() (string, error) {
		if opts.statePath == "" {
			return DefaultStatePath()
		}
		return ExpandHomePath(opts.statePath)
	}()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	saved, _ := LoadState(rawStatePath)
	_, _, logPath, err := resolvePaths(opts, saved, true)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] %v\n", err)
		return 1
	}
	tail, err := ReadLogTail(logPath, opts.logLines)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[bot-ssh-relay] read log %s: %v\n", logPath, err)
		return 1
	}
	if tail == "" {
		fmt.Printf("[bot-ssh-relay] log file is empty or does not exist yet: %s\n", logPath)
		return 0
	}
	fmt.Print(tail)
	return 0
}

func main() {
	subcmd := "run"
	args := os.Args[1:]
	if len(args) > 0 {
		switch args[0] {
		case "start", "stop", "restart", "status", "logs", "run":
			subcmd = args[0]
			args = args[1:]
		case "version":
			fmt.Printf("bot-ssh-relay %s\n", version)
			return
		case "help", "-h", "--help":
			printUsage()
			return
		}
	}

	opts, err := parseCLIOptions(subcmd, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		os.Exit(2)
	}
	if opts.showVersion {
		fmt.Printf("bot-ssh-relay %s\n", version)
		return
	}

	var code int
	switch subcmd {
	case "start", "restart":
		code = runStart(opts)
	case "stop":
		code = runStop(opts)
	case "status":
		code = runStatus(opts)
	case "logs":
		code = runLogs(opts)
	default:
		code = runForeground(opts)
	}
	if code != 0 {
		os.Exit(code)
	}
}
