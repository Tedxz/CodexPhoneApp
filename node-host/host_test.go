package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The test executable doubles as an actual independently spawned ACP peer. Its
// protocol deliberately includes work and approval states that outlive a bridge.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "acp" {
		fakeACP()
		os.Exit(0)
	}
	if len(os.Args) > 2 && os.Args[1] == "host-helper" {
		if run(os.Args[2:]) != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func fakeACP() {
	reader := bufio.NewScanner(os.Stdin)
	reader.Buffer(make([]byte, 4096), 16<<20)
	writer := json.NewEncoder(os.Stdout)
	var held []json.RawMessage
	var approval json.RawMessage
	for reader.Scan() {
		var value struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(reader.Bytes(), &value) != nil {
			return
		}
		switch value.Method {
		case "hold", "session/prompt":
			held = append(held, value.ID)
		case "release":
			for _, id := range held {
				_ = writer.Encode(map[string]any{"id": id, "result": "completed"})
			}
			held = nil
			_ = writer.Encode(map[string]any{"id": value.ID, "result": "released"})
		case "approve":
			approval = value.ID
			_ = writer.Encode(map[string]any{"id": "permission-1", "method": "session/request_permission", "params": map[string]any{"sessionId": "test-session"}})
		case "flood":
			for n := 0; n < 25; n++ {
				_ = writer.Encode(map[string]any{"method": "session/update", "params": strings.Repeat("x", 512)})
			}
			_ = writer.Encode(map[string]any{"id": value.ID, "result": "flooded"})
		case "pid":
			_ = writer.Encode(map[string]any{"id": value.ID, "result": os.Getpid()})
		case "exit":
			_ = writer.Encode(map[string]any{"id": value.ID, "result": "last output"})
			return
		case "":
			if string(value.ID) == `"permission-1"` && approval != nil {
				if path := os.Getenv("NODE_HOST_TEST_APPROVAL_LOG"); path != "" {
					f, _ := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
					if f != nil {
						_, _ = fmt.Fprintln(f, "responded")
						_ = f.Close()
					}
				}
				_ = writer.Encode(map[string]any{"id": approval, "result": "approved"})
				approval = nil
			}
		default:
			_ = writer.Encode(map[string]any{"id": value.ID, "result": map[string]any{"protocolVersion": 1}})
		}
	}
}

type testClient struct {
	conn   net.Conn
	reader *bufio.Reader
	hello  map[string]any
}

func testAttach(t *testing.T, h *host, request attachRequest) (*testClient, map[string]any) {
	t.Helper()
	server, client := net.Pipe()
	go h.handle(server)
	t.Cleanup(func() { _ = client.Close() })
	_ = client.SetDeadline(time.Now().Add(5 * time.Second))
	if err := json.NewEncoder(client).Encode(request); err != nil {
		t.Fatal(err)
	}
	c := &testClient{conn: client, reader: bufio.NewReader(client)}
	response := c.read(t)
	if response["kind"] == "hello" {
		c.hello = response
	}
	return c, response
}

func requestFor(t *testing.T, channel string) attachRequest {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	return attachRequest{Op: "attach", Protocol: 1, Channel: channel, Provider: "agy", Executable: executable, Cwd: dir}
}

func (c *testClient) send(t *testing.T, value any) {
	t.Helper()
	if err := json.NewEncoder(c.conn).Encode(map[string]any{"kind": "message", "message": value}); err != nil {
		t.Fatal(err)
	}
}
func (c *testClient) read(t *testing.T) map[string]any {
	t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	line, err := readLine(c.reader, 17<<20)
	if err != nil {
		t.Fatal(err)
	}
	var value map[string]any
	if json.Unmarshal(line, &value) != nil {
		t.Fatalf("invalid envelope: %s", line)
	}
	return value
}
func (c *testClient) rpc(t *testing.T, id int, method string) map[string]any {
	t.Helper()
	c.send(t, map[string]any{"id": id, "method": method})
	return c.read(t)
}
func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	until := time.Now().Add(5 * time.Second)
	for time.Now().Before(until) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition did not become true")
}
func health(h *host) map[string]any         { h.mu.Lock(); defer h.mu.Unlock(); return h.healthLocked() }
func channelOf(h *host, id string) *channel { h.mu.Lock(); defer h.mu.Unlock(); return h.channels[id] }

func TestDisconnectPreservesPendingProcessAndReplaysInOrder(t *testing.T) {
	h := newHost(defaultLimits())
	defer h.close()
	r := requestFor(t, "test-channel-0001")
	c, hello := testAttach(t, h, r)
	if hello["kind"] != "hello" {
		t.Fatal(hello)
	}
	first := c.rpc(t, 1, "initialize")
	c.send(t, map[string]any{"id": 2, "method": "hold"})
	waitFor(t, func() bool { return health(h)["activeRequests"] == 1 })
	ch := channelOf(h, r.Channel)
	pid := ch.cmd.Process.Pid
	_ = c.conn.Close()
	waitFor(t, func() bool { return health(h)["orphanedBusy"] == 1 })
	h.reap(time.Now().Add(24 * time.Hour))
	if channelOf(h, r.Channel) == nil || syscall.Kill(pid, 0) != nil {
		t.Fatal("detached busy process was terminated")
	}
	r.Epoch = hello["epoch"].(string)
	r.After = uint64(first["seq"].(float64))
	c2, response := testAttach(t, h, r)
	if response["kind"] != "hello" {
		t.Fatal(response)
	}
	c2.send(t, map[string]any{"id": 3, "method": "release"})
	second, third := c2.read(t), c2.read(t)
	if second["seq"] != float64(2) || third["seq"] != float64(3) {
		t.Fatalf("incorrect output order: %v %v", second, third)
	}
	if second["message"].(map[string]any)["id"] != float64(2) {
		t.Fatal("original request did not finish")
	}
	waitFor(t, func() bool { return health(h)["activeRequests"] == 0 })
	_ = c2.conn.Close()
	waitFor(t, func() bool { return health(h)["attachedChannels"] == 0 })
	r.After = 1
	c3, response := testAttach(t, h, r)
	if response["kind"] != "hello" {
		t.Fatal(response)
	}
	if c3.read(t)["seq"] != float64(2) || c3.read(t)["seq"] != float64(3) {
		t.Fatal("bounded replay failed")
	}
	if ch.cmd.Process.Pid != pid {
		t.Fatal("reconnect started a new ACP")
	}
}

func TestApprovalsRemainPendingWithoutAutoApprovalAndCannotReplyTwice(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, "approvals.log")
	t.Setenv("NODE_HOST_TEST_APPROVAL_LOG", log)
	h := newHost(defaultLimits())
	defer h.close()
	r := requestFor(t, "test-channel-0002")
	c, hello := testAttach(t, h, r)
	approval := c.rpc(t, 1, "approve")
	if approval["message"].(map[string]any)["method"] != "session/request_permission" {
		t.Fatal(approval)
	}
	_ = c.conn.Close()
	waitFor(t, func() bool { return health(h)["orphanedBusy"] == 1 })
	h.reap(time.Now().Add(48 * time.Hour))
	if _, err := os.Stat(log); !os.IsNotExist(err) {
		t.Fatal("approval was answered while detached")
	}
	r.Epoch = hello["epoch"].(string)
	r.After = 0
	c2, response := testAttach(t, h, r)
	if response["kind"] != "hello" {
		t.Fatal(response)
	}
	if c2.read(t)["seq"] != float64(1) {
		t.Fatal("pending permission did not replay")
	}
	c2.send(t, map[string]any{"id": "permission-1", "result": map[string]any{"outcome": "selected"}})
	if c2.read(t)["message"].(map[string]any)["result"] != "approved" {
		t.Fatal("approval did not reach original process")
	}
	c2.send(t, map[string]any{"id": "permission-1", "result": map[string]any{"outcome": "selected"}})
	_ = c2.conn.SetReadDeadline(time.Now().Add(time.Second))
	_, err := readLine(c2.reader, 1024)
	if err == nil {
		t.Fatal("duplicate approval reply was accepted")
	}
	data, err := os.ReadFile(log)
	if err != nil || string(data) != "responded\n" {
		t.Fatalf("approval must be delivered exactly once: %q %v", data, err)
	}
}

func TestEpochOwnerAndConfigurationChecks(t *testing.T) {
	h := newHost(defaultLimits())
	defer h.close()
	r := requestFor(t, "test-channel-0003")
	c, hello := testAttach(t, h, r)
	r.Epoch = hello["epoch"].(string)
	_, response := testAttach(t, h, r)
	if response["code"] != "CHANNEL_BUSY" {
		t.Fatal(response)
	}
	_ = c.conn.Close()
	waitFor(t, func() bool { return health(h)["attachedChannels"] == 0 })
	bad := r
	bad.Epoch = "different-epoch"
	_, response = testAttach(t, h, bad)
	if response["code"] != "HOST_EPOCH_CHANGED" {
		t.Fatal(response)
	}
	bad = r
	bad.Channel = "test-channel-unknown"
	_, response = testAttach(t, h, bad)
	if response["code"] != "CHANNEL_UNKNOWN" {
		t.Fatal(response)
	}
	bad = r
	bad.Cwd = "/"
	_, response = testAttach(t, h, bad)
	if response["code"] != "CHANNEL_CONFIG_MISMATCH" {
		t.Fatal(response)
	}
	bad = r
	bad.Epoch = ""
	_, response = testAttach(t, h, bad)
	if response["code"] != "CHANNEL_BUSY" {
		t.Fatal(response)
	}
	if health(h)["channels"] != 1 {
		t.Fatal("invalid resumes created processes")
	}
}

func adminForTest(t *testing.T, h *host, operation string) map[string]any {
	t.Helper()
	server, client := net.Pipe()
	defer client.Close()
	go h.handle(server)
	_ = client.SetDeadline(time.Now().Add(5 * time.Second))
	if json.NewEncoder(client).Encode(map[string]any{"op": operation, "protocol": 1}) != nil {
		t.Fatal("admin write failed")
	}
	line, err := readLine(bufio.NewReader(client), 64*1024)
	if err != nil {
		t.Fatal(err)
	}
	var value map[string]any
	if json.Unmarshal(line, &value) != nil {
		t.Fatal("admin JSON failed")
	}
	return value
}

func TestUpdateDrainIsAtomicWithExistingClientRequests(t *testing.T) {
	h := newHost(defaultLimits())
	defer h.close()
	r := requestFor(t, "test-channel-0004")
	c, _ := testAttach(t, h, r)
	c.send(t, map[string]any{"id": 1, "method": "hold"})
	waitFor(t, func() bool { return health(h)["busy"] == true })
	if response := adminForTest(t, h, "prepare-update"); response["code"] != "HOST_BUSY" {
		t.Fatal(response)
	}
	if health(h)["draining"] != false {
		t.Fatal("busy update should not start draining")
	}
	c.send(t, map[string]any{"id": 2, "method": "release"})
	c.read(t)
	c.read(t)
	if response := adminForTest(t, h, "prepare-update"); response["draining"] != true {
		t.Fatal(response)
	}
	r.Channel = "test-channel-draining"
	_, response := testAttach(t, h, r)
	if response["code"] != "HOST_DRAINING" {
		t.Fatal(response)
	}
	c.send(t, map[string]any{"id": 3, "method": "hold"})
	_ = c.conn.SetReadDeadline(time.Now().Add(time.Second))
	_, err := readLine(c.reader, 1024)
	if err == nil {
		t.Fatal("existing client bypassed drain")
	}
	if health(h)["activeRequests"] != 0 {
		t.Fatal("draining accepted an ACP request")
	}
	if response := adminForTest(t, h, "cancel-update"); response["draining"] != false {
		t.Fatal(response)
	}
	r.Channel = "test-channel-after-drain"
	_, response = testAttach(t, h, r)
	if response["kind"] != "hello" {
		t.Fatal(response)
	}
}

type blockedWriter struct {
	started chan struct{}
	release chan struct{}
}

func (w *blockedWriter) Write(data []byte) (int, error) {
	close(w.started)
	<-w.release
	return len(data), nil
}
func (w *blockedWriter) Close() error { return nil }

func TestApprovalWriteRemainsBusyUntilNativeWriteCompletes(t *testing.T) {
	h := newHost(defaultLimits())
	defer h.close()
	writer := &blockedWriter{make(chan struct{}), make(chan struct{})}
	server, client := net.Pipe()
	defer client.Close()
	b := &bridge{conn: server, done: make(chan struct{}), notify: make(chan struct{}, 1)}
	processDone := make(chan struct{})
	close(processDone)
	ch := &channel{id: "test-blocking-write", stdin: writer, processDone: processDone, bridge: b, clientRequests: make(map[string]bool), agentRequests: map[string]bool{`"permission"`: true}, promptSessions: make(map[string]string)}
	h.mu.Lock()
	h.channels[ch.id] = ch
	h.mu.Unlock()
	finished := make(chan error, 1)
	go func() { finished <- h.forward(ch, b, []byte(`{"id":"permission","result":{"outcome":"selected"}}`)) }()
	<-writer.started
	if response := adminForTest(t, h, "prepare-update"); response["code"] != "HOST_BUSY" {
		t.Fatal(response)
	}
	if health(h)["activeRequests"] != 1 {
		t.Fatal("in-flight approval write was omitted from busy state")
	}
	close(writer.release)
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	if response := adminForTest(t, h, "prepare-update"); response["draining"] != true {
		t.Fatal(response)
	}
}

func TestConcurrentChannelsCannotPromptSameSession(t *testing.T) {
	h := newHost(defaultLimits())
	defer h.close()
	r1 := requestFor(t, "test-session-owner-1")
	c1, _ := testAttach(t, h, r1)
	r2 := requestFor(t, "test-session-owner-2")
	c2, _ := testAttach(t, h, r2)
	prompt := map[string]any{"id": 1, "method": "session/prompt", "params": map[string]any{"sessionId": "shared-session"}}
	c1.send(t, prompt)
	waitFor(t, func() bool { return health(h)["activeRequests"] == 1 })
	c2.send(t, prompt)
	response := c2.read(t)
	rpcError := response["message"].(map[string]any)["error"].(map[string]any)
	if rpcError["data"].(map[string]any)["code"] != "SESSION_BUSY" {
		t.Fatal(response)
	}
	if health(h)["activeRequests"] != 1 {
		t.Fatal("rejected prompt reached another ACP")
	}
	c1.send(t, map[string]any{"id": 2, "method": "release"})
	c1.read(t)
	c1.read(t)
	c2.send(t, map[string]any{"id": 2, "method": "session/prompt", "params": map[string]any{"sessionId": "shared-session"}})
	waitFor(t, func() bool { return health(h)["activeRequests"] == 1 })
	c2.send(t, map[string]any{"id": 3, "method": "release"})
	if c2.read(t)["message"].(map[string]any)["id"] != float64(2) {
		t.Fatal("claim was not released after first prompt completed")
	}
	c2.read(t)
}

func TestDrainGatePersistsForInstallerRollback(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := newHost(defaultLimits())
	defer h.close()
	h.stateDir = dir
	if response := adminForTest(t, h, "prepare-update"); response["draining"] != true {
		t.Fatal(response)
	}
	info, err := os.Lstat(filepath.Join(dir, "update-draining"))
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		t.Fatalf("drain gate was not persisted: %v", err)
	}
	if response := adminForTest(t, h, "cancel-update"); response["draining"] != false {
		t.Fatal(response)
	}
	if _, err = os.Stat(filepath.Join(dir, "update-draining")); !os.IsNotExist(err) {
		t.Fatal("drain gate was not cleared")
	}
}

func TestCacheGapAndChannelCapacityFailExplicitly(t *testing.T) {
	limits := defaultLimits()
	limits.channelBytes = 1024
	limits.totalBytes = 2048
	limits.channels = 1
	h := newHost(limits)
	defer h.close()
	r := requestFor(t, "test-channel-0005")
	c, hello := testAttach(t, h, r)
	c.send(t, map[string]any{"id": 1, "method": "flood"})
	// A deliberately slow consumer either receives some ordered frames then a
	// gap, or disconnects. It must never be silently advanced to the cache tail.
	_ = c.conn.Close()
	waitFor(t, func() bool { return health(h)["attachedChannels"] == 0 && health(h)["activeRequests"] == 0 })
	waitFor(t, func() bool { h.mu.Lock(); defer h.mu.Unlock(); return h.channels[r.Channel].seq >= 26 })
	r.Epoch = hello["epoch"].(string)
	_, response := testAttach(t, h, r)
	if response["code"] != "EVENT_GAP" {
		t.Fatal(response)
	}
	r.Channel = "test-channel-capacity"
	r.Epoch = ""
	_, response = testAttach(t, h, r)
	if response["code"] != "HOST_CAPACITY" {
		t.Fatal(response)
	}
	h.mu.Lock()
	if h.cacheBytes > limits.totalBytes {
		t.Fatal("global cache limit exceeded")
	}
	h.mu.Unlock()
}

func TestIdleCleanupAndShutdownOnlyAffectOwnedProcesses(t *testing.T) {
	old := exec.Command("/bin/sleep", "60")
	if err := old.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = old.Process.Kill(); _ = old.Wait() }()
	h := newHost(defaultLimits())
	defer h.close()
	r := requestFor(t, "test-channel-0006")
	c, _ := testAttach(t, h, r)
	response := c.rpc(t, 1, "pid")
	pid := int(response["message"].(map[string]any)["result"].(float64))
	_ = c.conn.Close()
	waitFor(t, func() bool { return health(h)["attachedChannels"] == 0 })
	h.reap(time.Now().Add(time.Hour))
	waitFor(t, func() bool { return syscall.Kill(pid, 0) != nil })
	if syscall.Kill(old.Process.Pid, 0) != nil {
		t.Fatal("cleanup affected an independent process")
	}
	r.Channel = "test-channel-shutdown"
	c, _ = testAttach(t, h, r)
	response = c.rpc(t, 1, "pid")
	pid = int(response["message"].(map[string]any)["result"].(float64))
	h.close()
	waitFor(t, func() bool { return syscall.Kill(pid, 0) != nil })
	if syscall.Kill(old.Process.Pid, 0) != nil {
		t.Fatal("shutdown affected an independent process")
	}
}

func TestFinalNativeResponseIsDrainedBeforeProcessExit(t *testing.T) {
	h := newHost(defaultLimits())
	defer h.close()
	c, _ := testAttach(t, h, requestFor(t, "test-channel-0007"))
	response := c.rpc(t, 1, "exit")
	if response["kind"] != "message" || response["message"].(map[string]any)["result"] != "last output" {
		t.Fatal(response)
	}
	if c.read(t)["code"] != "AGY_EXITED" {
		t.Fatal("missing process exit status")
	}
}

func TestFramesMustBeCompleteAndBounded(t *testing.T) {
	for _, input := range []string{"no newline", strings.Repeat("x", 1025) + "\n"} {
		if _, err := readLine(bufio.NewReader(strings.NewReader(input)), 1024); err == nil {
			t.Fatal("invalid frame accepted")
		}
	}
	if _, _, err := parseRPC([]byte(`[]`)); err == nil {
		t.Fatal("array accepted as RPC")
	}
	if _, _, err := parseRPC([]byte(`{"id":{},"method":"bad"}`)); err == nil {
		t.Fatal("object accepted as request ID")
	}
}

func TestPrivateStateDirectoryAndSingleDaemonLock(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(dir, "host")
	if err = validateStateDir(private, true); err != nil {
		t.Fatal(err)
	}
	first, err := acquireLock(filepath.Join(private, "host.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if second, err := acquireLock(filepath.Join(private, "host.lock")); err == nil {
		second.Close()
		t.Fatal("second daemon acquired lock")
	}
	if err = os.Chmod(private, 0755); err != nil {
		t.Fatal(err)
	}
	if validateStateDir(private, false) == nil {
		t.Fatal("public state directory accepted")
	}
	if err = os.Chmod(private, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "symlink")
	if os.Symlink(private, link) != nil {
		t.Fatal("symlink setup failed")
	}
	if validateStateDir(link, false) == nil {
		t.Fatal("symlink state directory accepted")
	}
}

func TestAbruptHostDeathDoesNotSignalIndependentProcess(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	shortDir, err := os.MkdirTemp("/private/tmp", "node-host-crash-")
	if os.IsNotExist(err) {
		shortDir, err = os.MkdirTemp("/tmp", "node-host-crash-")
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortDir) })
	dir, err := filepath.EvalSymlinks(shortDir)
	if err != nil {
		t.Fatal(err)
	}
	state := filepath.Join(dir, "host")
	old := exec.Command("/bin/sleep", "60")
	if old.Start() != nil {
		t.Fatal("independent process setup failed")
	}
	defer func() { _ = old.Process.Kill(); _ = old.Wait() }()
	daemon := exec.Command(executable, "host-helper", "serve", "--state-dir", state)
	daemon.Stderr = io.Discard
	if err = daemon.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = daemon.Process.Kill(); _ = daemon.Wait() }()
	var conn net.Conn
	waitFor(t, func() bool { conn, err = net.Dial("unix", filepath.Join(state, "host.sock")); return err == nil })
	defer conn.Close()
	request := requestFor(t, "test-channel-crash")
	_ = json.NewEncoder(conn).Encode(request)
	c := &testClient{conn: conn, reader: bufio.NewReader(conn)}
	c.read(t)
	response := c.rpc(t, 1, "pid")
	pid := int(response["message"].(map[string]any)["result"].(float64))
	// Cleanup is scoped to the known test-owned ACP group if it outlives EOF.
	defer syscall.Kill(-pid, syscall.SIGKILL)
	if err = daemon.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if syscall.Kill(old.Process.Pid, 0) != nil {
		t.Fatal("Host crash affected independent process")
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err = readLine(c.reader, 1024); err == nil {
		t.Fatal("bridge stayed open after Host death")
	}
}

func TestParseRPCNormalizesEquivalentIDs(t *testing.T) {
	_, idInt, err := parseRPC([]byte(`{"id":1,"method":"ping"}`))
	if err != nil {
		t.Fatal(err)
	}
	_, idFloat, err := parseRPC([]byte(`{"id":1.0,"result":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	if idInt != idFloat {
		t.Fatalf("expected equivalent numeric IDs to match: %q vs %q", idInt, idFloat)
	}
	_, idStr, err := parseRPC([]byte(`{"id":"a","method":"ping"}`))
	if err != nil {
		t.Fatal(err)
	}
	_, idEscaped, err := parseRPC([]byte(`{"id":"\u0061","result":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	if idStr != idEscaped {
		t.Fatalf("expected equivalent string IDs to match: %q vs %q", idStr, idEscaped)
	}
	if idInt == idStr {
		t.Fatalf("numeric and string IDs must remain distinct: %q", idInt)
	}
}

func TestConcurrentCacheEvictionAndActiveBridgePumpNoRace(t *testing.T) {
	config := defaultLimits()
	config.channelBytes = 8 * 1024
	config.totalBytes = 12 * 1024
	h := newHost(config)
	defer h.close()

	const workers = 3
	clients := make([]*testClient, workers)
	for i := 0; i < workers; i++ {
		client, hello := testAttach(t, h, requestFor(t, fmt.Sprintf("test-race-evict-channel-%d", i)))
		if hello["kind"] != "hello" {
			t.Fatalf("expected hello, got %#v", hello)
		}
		clients[i] = client
	}

	done := make(chan error, workers)
	for i, client := range clients {
		go func(idx int, c *testClient) {
			for round := 0; round < 6; round++ {
				reqID := idx*100 + round + 1
				_ = c.conn.SetDeadline(time.Now().Add(10 * time.Second))
				if err := json.NewEncoder(c.conn).Encode(map[string]any{
					"kind":    "message",
					"message": map[string]any{"id": reqID, "method": "flood"},
				}); err != nil {
					done <- err
					return
				}
				for {
					line, err := readLine(c.reader, 64*1024)
					if err != nil {
						done <- err
						return
					}
					var frame map[string]any
					if err := json.Unmarshal(line, &frame); err != nil {
						done <- err
						return
					}
					if frame["kind"] == "error" {
						// Under tight eviction pressure EVENT_GAP is a valid protocol outcome, without racing.
						done <- nil
						return
					}
					msg, _ := frame["message"].(map[string]any)
					if idFloat, ok := msg["id"].(float64); ok && int(idFloat) == reqID {
						break
					}
				}
			}
			done <- nil
		}(i, client)
	}

	for i := 0; i < workers; i++ {
		if err := <-done; err != nil {
			t.Fatalf("concurrent stream failed: %v", err)
		}
	}
}
