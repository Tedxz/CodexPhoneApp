package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"syscall"
	"time"
)

type protocolError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *protocolError) Error() string         { return e.Code + ": " + e.Message }
func perr(code, message string) *protocolError { return &protocolError{code, message} }

type limits struct {
	channels     int
	frameBytes   int
	channelBytes int
	totalBytes   int
	idleTTL      time.Duration
	writeTimeout time.Duration
}

func defaultLimits() limits {
	return limits{16, 16 << 20, 32 << 20, 128 << 20, time.Minute, 30 * time.Second}
}

type host struct {
	mu            sync.Mutex
	channels      map[string]*channel
	epoch         string
	limits        limits
	cacheBytes    int
	nextEvent     uint64
	draining      bool
	stateDir      string
	sessionClaims map[string]*sessionClaim
	closed        bool
	done          chan struct{}
}

type channel struct {
	id             string
	executable     string
	cwd            string
	cmd            *exec.Cmd
	stdin          io.WriteCloser
	writeMu        sync.Mutex
	processDone    chan struct{}
	stopOnce       sync.Once
	clientRequests map[string]bool
	agentRequests  map[string]bool
	promptSessions map[string]string
	pendingWrites  int
	events         []event
	bytes          int
	seq            uint64
	bridge         *bridge
	detachedAt     time.Time
	ended          *protocolError
}

type sessionClaim struct {
	channel *channel
	count   int
}

type event struct {
	seq   uint64
	order uint64
	data  []byte
}

type bridge struct {
	conn      net.Conn
	notify    chan struct{}
	done      chan struct{}
	closeOnce sync.Once
	after     uint64
}

type attachRequest struct {
	Op         string `json:"op"`
	Protocol   int    `json:"protocol"`
	Channel    string `json:"channel"`
	After      uint64 `json:"after"`
	Provider   string `json:"provider"`
	Executable string `json:"executable"`
	Cwd        string `json:"cwd"`
	Epoch      string `json:"epoch"`
	SocketPath string `json:"socketPath"`
}

func newHost(config limits) *host {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		panic(err)
	}
	h := &host{channels: make(map[string]*channel), sessionClaims: make(map[string]*sessionClaim), epoch: hex.EncodeToString(nonce[:]), limits: config, done: make(chan struct{})}
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case now := <-ticker.C:
				h.reap(now)
			case <-h.done:
				return
			}
		}
	}()
	return h
}

func (h *host) handle(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	reader := bufio.NewReaderSize(conn, 64*1024)
	line, err := readLine(reader, 64*1024)
	if err != nil {
		return
	}
	var request attachRequest
	if err := json.Unmarshal(line, &request); err != nil || request.Protocol != protocolVersion {
		writeError(conn, perr("PROTOCOL_ERROR", "Unsupported Node Host protocol"))
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	if request.Op != "attach" {
		h.admin(conn, request)
		return
	}
	ch, b, err := h.attach(conn, request)
	if err != nil {
		writeError(conn, err)
		return
	}
	defer h.detach(ch, b)
	hello := map[string]any{"kind": "hello", "protocol": protocolVersion, "version": version, "channel": ch.id, "epoch": h.epoch}
	_ = conn.SetWriteDeadline(time.Now().Add(h.limits.writeTimeout))
	if json.NewEncoder(conn).Encode(hello) != nil {
		return
	}
	go h.pump(ch, b)
	for {
		line, err = readLine(reader, h.limits.frameBytes+1024)
		if err != nil {
			return
		}
		var envelope struct {
			Kind    string          `json:"kind"`
			Message json.RawMessage `json:"message"`
		}
		if json.Unmarshal(line, &envelope) != nil || envelope.Kind != "message" || len(envelope.Message) > h.limits.frameBytes {
			// The output pump is the sole writer after hello. Closing gives the
			// client outcome-unknown semantics without interleaved error frames.
			return
		}
		if err = h.forward(ch, b, envelope.Message); err != nil {
			return
		}
	}
}

func (h *host) admin(conn net.Conn, request attachRequest) {
	_ = conn.SetWriteDeadline(time.Now().Add(h.limits.writeTimeout))
	if request.Op == "codex-diagnostics" {
		if !safeAbsolute(request.SocketPath) {
			writeError(conn, perr("INVALID_ARGUMENT", "Expected an absolute socket path"))
			return
		}
		info, err := os.Stat(request.SocketPath)
		// Only stat: this does not start a backend, connect, resume or claim any
		// conversation. A socket file is not proof of protocol readiness.
		result := map[string]any{"kind": "codex-diagnostics", "exists": err == nil, "socket": err == nil && info.Mode()&os.ModeSocket != 0}
		_ = json.NewEncoder(conn).Encode(result)
		return
	}
	h.mu.Lock()
	var failure error
	switch request.Op {
	case "health":
	case "prepare-update":
		if h.activeRequestsLocked() > 0 {
			failure = perr("HOST_BUSY", "Host-owned requests, writes or approvals are still pending")
		} else if failure = h.setDrainFlag(true); failure == nil {
			h.draining = true
		}
	case "cancel-update":
		if failure = h.setDrainFlag(false); failure == nil {
			h.draining = false
		}
	default:
		failure = perr("PROTOCOL_ERROR", "Unknown Node Host operation")
	}
	result := h.healthLocked()
	h.mu.Unlock()
	if failure != nil {
		writeError(conn, failure)
		return
	}
	_ = json.NewEncoder(conn).Encode(result)
}

func (h *host) activeRequestsLocked() int {
	count := 0
	for _, ch := range h.channels {
		count += len(ch.clientRequests) + len(ch.agentRequests) + ch.pendingWrites
	}
	return count
}

func (h *host) healthLocked() map[string]any {
	result := versionInfo()
	attached, orphaned := 0, 0
	for _, ch := range h.channels {
		if ch.bridge != nil {
			attached++
		} else if len(ch.clientRequests)+len(ch.agentRequests)+ch.pendingWrites > 0 {
			orphaned++
		}
	}
	active := h.activeRequestsLocked()
	result["epoch"], result["activeRequests"], result["attachedChannels"] = h.epoch, active, attached
	result["channels"], result["busy"], result["draining"], result["orphanedBusy"] = len(h.channels), active > 0, h.draining, orphaned
	return result
}

var channelPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{16,128}$`)

func safeAbsolute(path string) bool {
	if !filepath.IsAbs(path) {
		return false
	}
	for _, ch := range path {
		if ch < 32 || ch == 127 {
			return false
		}
	}
	return true
}

func (h *host) attach(conn net.Conn, r attachRequest) (*channel, *bridge, error) {
	if r.Provider != "agy" || !channelPattern.MatchString(r.Channel) || !safeAbsolute(r.Executable) || !safeAbsolute(r.Cwd) {
		return nil, nil, perr("INVALID_ARGUMENT", "Invalid ACP channel configuration")
	}
	r.Executable = filepath.Clean(r.Executable)
	r.Cwd = filepath.Clean(r.Cwd)

	h.mu.Lock()
	if h.closed || h.draining {
		h.mu.Unlock()
		return nil, nil, perr("HOST_DRAINING", "Node Host is preparing an update")
	}
	if r.Epoch != "" && r.Epoch != h.epoch {
		h.mu.Unlock()
		return nil, nil, perr("HOST_EPOCH_CHANGED", "Node Host restarted; synchronize before sending again")
	}
	ch := h.channels[r.Channel]
	if ch == nil {
		if r.Epoch != "" || r.After != 0 {
			h.mu.Unlock()
			return nil, nil, perr("CHANNEL_UNKNOWN", "ACP channel is no longer available")
		}
		if len(h.channels) >= h.limits.channels {
			h.mu.Unlock()
			return nil, nil, perr("HOST_CAPACITY", "Node Host channel limit reached")
		}
		// Release the host lock while spawning the ACP process so slow exec does not stall active channels.
		h.mu.Unlock()
		cmd := exec.Command(r.Executable, "acp", "--stdio")
		cmd.Dir = r.Cwd
		configureChild(cmd)
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return nil, nil, perr("AGY_START_FAILED", "Cannot create ACP input")
		}
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			stdin.Close()
			return nil, nil, perr("AGY_START_FAILED", "Cannot create ACP output")
		}
		// Native diagnostics are drained, never copied to shared service logs.
		cmd.Stderr = io.Discard
		if err = cmd.Start(); err != nil {
			stdin.Close()
			stdout.Close()
			return nil, nil, perr("AGY_START_FAILED", "Cannot start the configured ACP executable")
		}
		started := &channel{id: r.Channel, executable: r.Executable, cwd: r.Cwd, cmd: cmd, stdin: stdin, processDone: make(chan struct{}), clientRequests: make(map[string]bool), agentRequests: make(map[string]bool), promptSessions: make(map[string]string)}
		abortStarted := func() {
			_ = stdout.Close()
			go func() {
				_ = cmd.Wait()
				close(started.processDone)
			}()
			started.stop()
		}
		h.mu.Lock()
		if h.closed || h.draining {
			h.mu.Unlock()
			abortStarted()
			return nil, nil, perr("HOST_DRAINING", "Node Host is preparing an update")
		}
		if h.channels[r.Channel] != nil {
			h.mu.Unlock()
			abortStarted()
			return nil, nil, perr("CHANNEL_BUSY", "Existing channels require their original Host epoch")
		}
		if len(h.channels) >= h.limits.channels {
			h.mu.Unlock()
			abortStarted()
			return nil, nil, perr("HOST_CAPACITY", "Node Host channel limit reached")
		}
		h.channels[started.id] = started
		ch = started
		go func() {
			h.readAgent(started, stdout)
			_ = cmd.Wait()
			close(started.processDone)
			h.end(started, perr("AGY_EXITED", "The Host-owned ACP process has ended"))
		}()
	} else {
		if r.Epoch == "" {
			h.mu.Unlock()
			return nil, nil, perr("CHANNEL_BUSY", "Existing channels require their original Host epoch")
		}
		if ch.executable != r.Executable || ch.cwd != r.Cwd {
			h.mu.Unlock()
			return nil, nil, perr("CHANNEL_CONFIG_MISMATCH", "ACP channel configuration changed")
		}
		if ch.ended != nil {
			ended := ch.ended
			h.mu.Unlock()
			return nil, nil, ended
		}
		if ch.bridge != nil {
			h.mu.Unlock()
			return nil, nil, perr("CHANNEL_BUSY", "ACP channel already has an attached client")
		}
		if r.After > ch.seq || len(ch.events) > 0 && r.After+1 < ch.events[0].seq || len(ch.events) == 0 && r.After < ch.seq {
			h.mu.Unlock()
			return nil, nil, perr("EVENT_GAP", "ACP replay is incomplete; synchronize before sending again")
		}
	}
	defer h.mu.Unlock()
	b := &bridge{conn: conn, after: r.After, notify: make(chan struct{}, 1), done: make(chan struct{})}
	ch.bridge = b
	ch.detachedAt = time.Time{}
	return ch, b, nil
}

func (h *host) detach(ch *channel, b *bridge) {
	b.closeOnce.Do(func() { close(b.done); _ = b.conn.Close() })
	h.mu.Lock()
	defer h.mu.Unlock()
	if ch.bridge == b {
		ch.bridge = nil
		ch.detachedAt = time.Now()
	}
}

func (h *host) pump(ch *channel, b *bridge) {
	defer h.detach(ch, b)
	var delivered uint64
	for {
		h.mu.Lock()
		if delivered > 0 {
			b.after += delivered
			delivered = 0
		}
		if ch.bridge != b {
			h.mu.Unlock()
			return
		}
		var data []byte
		var failure *protocolError
		if b.after < ch.seq {
			if len(ch.events) == 0 || b.after+1 < ch.events[0].seq {
				failure = perr("EVENT_GAP", "ACP output exceeded replay capacity")
			} else {
				index := b.after + 1 - ch.events[0].seq
				if index < uint64(len(ch.events)) {
					data = ch.events[index].data
				}
			}
		} else if ch.ended != nil {
			failure = ch.ended
		}
		h.mu.Unlock()
		if failure != nil {
			writeError(b.conn, failure)
			return
		}
		if data != nil {
			_ = b.conn.SetWriteDeadline(time.Now().Add(h.limits.writeTimeout))
			if _, err := b.conn.Write(data); err != nil {
				return
			}
			delivered = 1
			continue
		}
		select {
		case <-b.notify:
		case <-b.done:
			return
		case <-h.done:
			return
		}
	}
}

type rpc struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  json.RawMessage `json:"error"`
}

func parseRPC(data []byte) (rpc, string, error) {
	var value rpc
	if len(data) == 0 || data[0] != '{' || json.Unmarshal(data, &value) != nil {
		return value, "", perr("PROTOCOL_ERROR", "Expected an ACP object")
	}
	rawID := string(bytes.TrimSpace(value.ID))
	if rawID == "" || rawID == "null" {
		return value, "", nil
	}
	var decoded any
	if json.Unmarshal(value.ID, &decoded) != nil {
		return value, "", perr("PROTOCOL_ERROR", "Invalid ACP request ID")
	}
	switch v := decoded.(type) {
	case string:
		return value, strconv.Quote(v), nil
	case float64:
		return value, strconv.FormatFloat(v, 'g', -1, 64), nil
	default:
		return value, "", perr("PROTOCOL_ERROR", "Invalid ACP request ID")
	}
}

func (h *host) forward(ch *channel, b *bridge, data []byte) error {
	value, id, err := parseRPC(bytes.TrimSpace(data))
	if err != nil {
		return err
	}
	ch.writeMu.Lock()
	defer ch.writeMu.Unlock()
	h.mu.Lock()
	if h.closed || h.draining || ch.bridge != b || ch.ended != nil {
		h.mu.Unlock()
		return perr("HOST_DRAINING", "ACP channel is unavailable")
	}
	if id != "" {
		if value.Method != "" {
			if ch.clientRequests[id] {
				h.mu.Unlock()
				return perr("PROTOCOL_ERROR", "Duplicate ACP request ID")
			}
			if len(ch.clientRequests) >= 256 {
				h.mu.Unlock()
				return perr("HOST_CAPACITY", "Too many pending ACP requests")
			}
			if value.Method == "session/prompt" {
				var params struct {
					SessionID string `json:"sessionId"`
				}
				if json.Unmarshal(value.Params, &params) == nil && params.SessionID != "" {
					key := ch.executable + "\x00" + params.SessionID
					claim := h.sessionClaims[key]
					if claim != nil && claim.channel != ch {
						h.mu.Unlock()
						response, _ := json.Marshal(map[string]any{"id": value.ID, "error": map[string]any{"code": -32000, "message": "This session still has a pending prompt on another Host channel; synchronize and wait for it to finish", "data": map[string]string{"code": "SESSION_BUSY"}}})
						return h.output(ch, response)
					}
					if claim == nil {
						claim = &sessionClaim{channel: ch}
						h.sessionClaims[key] = claim
					}
					claim.count++
					ch.promptSessions[id] = key
				}
			}
			ch.clientRequests[id] = true
		} else {
			if len(bytes.TrimSpace(value.Result)) == 0 && len(bytes.TrimSpace(value.Error)) == 0 {
				h.mu.Unlock()
				return perr("PROTOCOL_ERROR", "ACP response requires result or error")
			}
			if !ch.agentRequests[id] {
				h.mu.Unlock()
				return perr("PROTOCOL_ERROR", "ACP response is no longer pending")
			}
			// Remove before writing: duplicate approval responses cannot be sent.
			delete(ch.agentRequests, id)
		}
	}
	ch.pendingWrites++
	h.mu.Unlock()
	_, err = ch.stdin.Write(append(append([]byte(nil), data...), '\n'))
	h.mu.Lock()
	ch.pendingWrites--
	h.mu.Unlock()
	if err != nil {
		h.end(ch, perr("AGY_WRITE_FAILED", "ACP write outcome is unknown"))
		ch.stop()
	}
	return err
}

func (h *host) readAgent(ch *channel, reader io.Reader) {
	buffered := bufio.NewReaderSize(reader, 64*1024)
	for {
		data, err := readLine(buffered, h.limits.frameBytes)
		if err != nil {
			if errors.Is(err, io.EOF) {
				h.end(ch, perr("AGY_EXITED", "The Host-owned ACP output has closed"))
			} else {
				h.end(ch, perr("AGY_PROTOCOL", "ACP output is incomplete or exceeds the frame limit"))
			}
			ch.stop()
			return
		}
		if len(bytes.TrimSpace(data)) == 0 {
			continue
		}
		if err = h.output(ch, bytes.TrimSpace(data)); err != nil {
			h.end(ch, perr("AGY_PROTOCOL", "Invalid ACP output"))
			ch.stop()
			return
		}
	}
}

func (h *host) output(ch *channel, data []byte) error {
	value, id, err := parseRPC(data)
	if err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if ch.ended != nil || h.closed {
		return nil
	}
	if id != "" {
		if value.Method != "" {
			if !ch.agentRequests[id] && len(ch.agentRequests) >= 256 {
				return perr("HOST_CAPACITY", "Too many pending ACP approvals")
			}
			ch.agentRequests[id] = true
		} else {
			delete(ch.clientRequests, id)
			h.releasePromptLocked(ch, id)
		}
	}
	ch.seq++
	h.nextEvent++
	// Preserve valid ACP bytes without JSON's optional HTML expansion. One
	// native 16 MiB frame must not inflate sixfold merely because it contains <.
	frame := append([]byte(`{"kind":"message","seq":`), strconv.FormatUint(ch.seq, 10)...)
	frame = append(frame, []byte(`,"message":`)...)
	frame = append(frame, data...)
	frame = append(frame, '}', '\n')
	ch.events = append(ch.events, event{ch.seq, h.nextEvent, frame})
	ch.bytes += len(frame)
	h.cacheBytes += len(frame)
	for ch.bytes > h.limits.channelBytes && len(ch.events) > 0 {
		h.evictLocked(ch)
	}
	for h.cacheBytes > h.limits.totalBytes {
		var safeOldest, anyOldest *channel
		for _, candidate := range h.channels {
			if len(candidate.events) == 0 {
				continue
			}
			if anyOldest == nil || candidate.events[0].order < anyOldest.events[0].order {
				anyOldest = candidate
			}
			if candidate.bridge == nil || candidate.events[0].seq <= candidate.bridge.after {
				if safeOldest == nil || candidate.events[0].order < safeOldest.events[0].order {
					safeOldest = candidate
				}
			}
		}
		victim := safeOldest
		if victim == nil {
			victim = anyOldest
		}
		if victim == nil {
			break
		}
		h.evictLocked(victim)
	}
	if ch.bridge != nil {
		select {
		case ch.bridge.notify <- struct{}{}:
		default:
		}
	}
	return nil
}

func (h *host) evictLocked(ch *channel) {
	size := len(ch.events[0].data)
	ch.events[0] = event{}
	ch.events = ch.events[1:]
	if len(ch.events) == 0 {
		ch.events = nil
	} else if cap(ch.events) > 64 && len(ch.events)*2 < cap(ch.events) {
		compacted := make([]event, len(ch.events))
		copy(compacted, ch.events)
		ch.events = compacted
	}
	ch.bytes -= size
	h.cacheBytes -= size
}

func (h *host) end(ch *channel, err *protocolError) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if ch.ended != nil {
		return
	}
	ch.ended = err
	for id := range ch.promptSessions {
		h.releasePromptLocked(ch, id)
	}
	clear(ch.clientRequests)
	clear(ch.agentRequests)
	if ch.bridge != nil {
		select {
		case ch.bridge.notify <- struct{}{}:
		default:
		}
	}
}

func (h *host) releasePromptLocked(ch *channel, id string) {
	key, ok := ch.promptSessions[id]
	if !ok {
		return
	}
	delete(ch.promptSessions, id)
	if claim := h.sessionClaims[key]; claim != nil && claim.channel == ch {
		claim.count--
		if claim.count == 0 {
			delete(h.sessionClaims, key)
		}
	}
}

func (ch *channel) stop() {
	ch.stopOnce.Do(func() {
		_ = ch.stdin.Close()
		select {
		case <-ch.processDone:
			return
		default:
		}
		signalChild(ch.cmd, syscall.SIGTERM)
		go func() {
			select {
			case <-ch.processDone:
			case <-time.After(2 * time.Second):
				signalChild(ch.cmd, syscall.SIGKILL)
			}
		}()
	})
}

func (h *host) reap(now time.Time) {
	h.mu.Lock()
	var stop []*channel
	for id, ch := range h.channels {
		endedOffline := ch.bridge == nil && ch.ended != nil && ch.pendingWrites == 0
		idleExpired := ch.bridge == nil && len(ch.clientRequests) == 0 && len(ch.agentRequests) == 0 && ch.pendingWrites == 0 && !ch.detachedAt.IsZero() && now.Sub(ch.detachedAt) >= h.limits.idleTTL
		if endedOffline || idleExpired {
			delete(h.channels, id)
			h.cacheBytes -= ch.bytes
			ch.events = nil
			ch.bytes = 0
			stop = append(stop, ch)
		}
	}
	h.mu.Unlock()
	for _, ch := range stop {
		ch.stop()
	}
}

func (h *host) close() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	h.draining = true
	close(h.done)
	channels := make([]*channel, 0, len(h.channels))
	for _, ch := range h.channels {
		channels = append(channels, ch)
	}
	h.mu.Unlock()
	for _, ch := range channels {
		ch.stop()
		h.mu.Lock()
		b := ch.bridge
		h.mu.Unlock()
		if b != nil {
			h.detach(ch, b)
		}
	}
	// Keep the daemon alive long enough for its narrowly scoped SIGKILL fallback
	// and Wait calls. Otherwise returning from main would abandon these timers.
	timer := time.NewTimer(3 * time.Second)
	defer timer.Stop()
	for _, ch := range channels {
		select {
		case <-ch.processDone:
		case <-timer.C:
			return
		}
	}
}

func writeError(writer io.Writer, err error) {
	var failure *protocolError
	if !errors.As(err, &failure) {
		failure = perr("HOST_UNAVAILABLE", "Node Host operation failed")
	}
	if conn, ok := writer.(net.Conn); ok {
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	}
	_ = json.NewEncoder(writer).Encode(map[string]any{"kind": "error", "code": failure.Code, "message": failure.Message})
}

func readLine(reader *bufio.Reader, max int) ([]byte, error) {
	var line []byte
	for {
		part, err := reader.ReadSlice('\n')
		if len(line)+len(part) > max+1 {
			return nil, perr("FRAME_TOO_LARGE", "Frame limit exceeded")
		}
		line = append(line, part...)
		if err == nil {
			return bytes.TrimSuffix(line, []byte{'\n'}), nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			if errors.Is(err, io.EOF) && len(line) > 0 {
				return nil, io.ErrUnexpectedEOF
			}
			return nil, err
		}
	}
}
