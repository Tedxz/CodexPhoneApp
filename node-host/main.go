// Node Host owns only the ACP processes it starts. Existing CLI sessions and
// Codex app-server processes are never discovered, signalled or reconfigured.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

var version = "1.0.0"

const protocolVersion = 1

func main() {
	if err := run(os.Args[1:]); err != nil {
		var pe *protocolError
		if !errors.As(err, &pe) {
			pe = &protocolError{Code: "HOST_UNAVAILABLE", Message: "Node Host operation failed"}
		}
		// Diagnostics deliberately omit process output, prompts, tokens and paths.
		_ = json.NewEncoder(os.Stderr).Encode(map[string]any{"error": pe})
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return perr("INVALID_ARGUMENT", "Expected serve, connect, health, prepare-update, cancel-update or version")
	}
	if args[0] == "version" {
		return json.NewEncoder(os.Stdout).Encode(versionInfo())
	}
	flags := flag.NewFlagSet(args[0], flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	stateDir := flags.String("state-dir", "", "private machine-local state directory")
	if err := flags.Parse(args[1:]); err != nil || flags.NArg() != 0 {
		return perr("INVALID_ARGUMENT", "Invalid Node Host arguments")
	}
	if err := validateStateDir(*stateDir, args[0] == "serve"); err != nil {
		return err
	}
	socket := filepath.Join(*stateDir, "host.sock")
	switch args[0] {
	case "serve":
		return serve(*stateDir)
	case "connect":
		conn, err := net.DialTimeout("unix", socket, 5*time.Second)
		if err != nil {
			return err
		}
		defer conn.Close()
		go func() {
			_, _ = io.Copy(conn, os.Stdin)
			// Half-close write side so remaining buffered frames from daemon can finish draining.
			if unixConn, ok := conn.(*net.UnixConn); ok {
				_ = unixConn.CloseWrite()
			} else {
				_ = conn.Close()
			}
		}()
		_, err = io.Copy(os.Stdout, conn)
		return err
	case "health", "prepare-update", "cancel-update":
		conn, err := net.DialTimeout("unix", socket, 5*time.Second)
		if err != nil {
			return err
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
		if err = json.NewEncoder(conn).Encode(map[string]any{"op": args[0], "protocol": protocolVersion}); err != nil {
			return err
		}
		line, err := readLine(bufio.NewReader(conn), 64*1024)
		if err != nil {
			return err
		}
		var response struct {
			Kind    string `json:"kind"`
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		if json.Unmarshal(line, &response) != nil {
			return perr("PROTOCOL_ERROR", "Invalid Node Host response")
		}
		if response.Kind == "error" {
			return perr(response.Code, response.Message)
		}
		_, err = fmt.Fprintln(os.Stdout, string(line))
		return err
	default:
		return perr("INVALID_ARGUMENT", "Unknown Node Host command")
	}
}

func serve(stateDir string) error {
	lock, err := acquireLock(filepath.Join(stateDir, "host.lock"))
	if err != nil {
		return err
	}
	defer lock.Close()
	socket := filepath.Join(stateDir, "host.sock")
	if info, err := os.Lstat(socket); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return perr("UNSAFE_STATE_DIR", "Socket path is not a socket")
		}
		// Only an owned, locked state directory can contain a stale socket.
		if err = os.Remove(socket); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	defer os.Remove(socket)
	if err := os.Chmod(socket, 0600); err != nil {
		return err
	}
	h := newHost(defaultLimits())
	defer h.close()
	h.stateDir = stateDir
	if info, err := os.Lstat(filepath.Join(stateDir, "update-draining")); err == nil {
		if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
			return perr("UNSAFE_STATE_DIR", "Invalid update-draining flag")
		}
		h.draining = true
	} else if !os.IsNotExist(err) {
		return err
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(signals)
	go func() {
		select {
		case <-signals:
			_ = listener.Close()
		case <-h.done:
		}
	}()
	for {
		conn, err := listener.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			return err
		}
		go h.handle(conn)
	}
}

func versionInfo() map[string]any {
	return map[string]any{
		"version": version, "protocol": protocolVersion,
		"providers":    []string{"agy"},
		"capabilities": []string{"acp.resume", "codex.diagnostics"},
	}
}
