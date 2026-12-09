import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sshFailure, sshOptions, spawnManaged, type CommandSpawner } from './ssh.js';

export const NODE_HOST_PROTOCOL = 1;
const defaultArtifactDir = fileURLToPath(new URL('../node-host/dist/', import.meta.url));
const versionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const artifactPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface NodeHostHealth {
  version: string;
  protocol: number;
  providers: string[];
  capabilities: string[];
  epoch: string;
  activeRequests: number;
  attachedChannels: number;
  channels: number;
  busy: boolean;
  draining: boolean;
}
export interface NodeHostInstallation {
  stateDir: string;
  executable: string;
  version: string;
  protocol: number;
  health?: NodeHostHealth;
  /** An older compatible Host is retained until its requests finish. */
  updateDeferred?: boolean;
}
export interface NodeHostDeployOptions {
  spawn?: CommandSpawner;
  artifactDir?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}
interface Probe {
  platform: 'linux-amd64' | 'linux-arm64';
  uid: number;
  machineId: string;
  linger: boolean;
  userManager: boolean;
}
interface Manifest {
  version: string;
  protocol: number;
  artifacts: { platform: string; filename: string; sha256: string }[];
}

const messages: Record<string, string> = {
  HOST_ABORTED: '节点接入已取消',
  HOST_TIMEOUT: '节点 Host 部署或检查超时，请稍后重试',
  HOST_UNSUPPORTED: '自动部署暂仅支持 Linux amd64/arm64 和 systemd 用户服务',
  HOST_LINGER_REQUIRED: '节点尚未启用用户服务开机运行，请在节点配置 loginctl enable-linger 后重试',
  HOST_USER_MANAGER: '节点 systemd 用户服务不可用，请检查用户会话和运行目录',
  HOST_ARTIFACT_MISSING: '缺少 Node Host 发行包，请先运行 npm run host:build',
  HOST_ARTIFACT_INVALID: 'Node Host 发行包格式或 SHA-256 校验失败，请重新构建',
  HOST_PRIVATE_DIRECTORY: '节点 Host 目录不是当前用户独占的本地目录',
  HOST_INSTALL_LOCK: '其他网关正在部署 Node Host，请稍后重试',
  HOST_PROTOCOL: '节点 Host 协议不兼容，请更新主网关；不会降级节点服务',
  HOST_VERSION_CONFLICT: '同版本 Node Host 内容不一致，请使用新的发行版本号',
  HOST_SERVICE_CONFLICT: '节点 Host 与已有服务配置冲突，未停止已有进程',
  HOST_UNHEALTHY: '节点 Host 未通过健康检查，未中断状态未知的已有任务',
  HOST_NOT_INSTALLED: '节点尚未安装 Host；启动主网关后将自动部署',
  HOST_UPDATE_FAILED: 'Node Host 更新失败，已尝试恢复原版本，请检查节点服务状态',
  HOST_DEPLOY_FAILED: 'Node Host 自动部署失败，请检查节点服务和目录权限',
};
export class NodeHostError extends Error {
  constructor(
    readonly code: string,
    message = messages[code] ?? messages.HOST_DEPLOY_FAILED,
  ) {
    super(message);
    this.name = 'NodeHostError';
  }
}
function quote(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new NodeHostError('HOST_DEPLOY_FAILED');
  return "'" + value.replace(/'/g, "'\\''") + "'";
}
function sshArgs(config: { sshHost: string }, command: string): string[] {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(config.sshHost))
    throw new NodeHostError('HOST_DEPLOY_FAILED', 'Node Host 需要有效的 SSH Host 别名');
  return [...sshOptions(), '-T', '-o', 'ClearAllForwardings=yes', config.sshHost, command];
}
export function nodeHostSshArgs(
  config: { sshHost: string },
  installation: NodeHostInstallation,
): string[] {
  if (!installation.stateDir.startsWith('/') || !installation.executable.startsWith('/'))
    throw new NodeHostError('HOST_DEPLOY_FAILED');
  // ACP replays complete histories as text. Compress the gateway-to-node stream,
  // including across ProxyJump, so a slow link does not turn reads into timeouts.
  return [
    '-o',
    'Compression=yes',
    ...sshArgs(
      config,
      `exec ${quote(installation.executable)} connect --state-dir ${quote(installation.stateDir)}`,
    ),
  ];
}

async function remote(
  config: { sshHost: string },
  script: string,
  options: NodeHostDeployOptions,
  input?: Buffer,
): Promise<unknown> {
  if (options.signal?.aborted) throw new NodeHostError('HOST_ABORTED');
  const program = "'" + script.replace(/'/g, "'\\''") + "'";
  const args = sshArgs(config, `bash -c ${program}`);
  return new Promise((resolve, reject) => {
    const child = (options.spawn ?? spawnManaged)('ssh', args);
    let finished = false;
    let output = '';
    let stderr = '';
    let uploaded = false;
    const finish = (error?: Error, value?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(value);
    };
    const stop = (code: string) => {
      finish(new NodeHostError(code));
      child.stdio?.[3]?.destroy();
      child.kill('SIGTERM');
    };
    const abort = () => stop('HOST_ABORTED');
    const timer = setTimeout(() => stop('HOST_TIMEOUT'), options.timeoutMs ?? 120_000);
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (finished) return;
      output += String(chunk);
      if (input && !uploaded) {
        const newline = output.indexOf('\n');
        if (newline !== -1 && output.slice(0, newline).trim() === '{"upload":true}') {
          uploaded = true;
          output = output.slice(newline + 1);
          child.stdin?.end(input);
        }
      }
      if (Buffer.byteLength(output) > 64 * 1024) stop('HOST_PROTOCOL');
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + String(chunk)).slice(-8192);
    });
    // Upload errors are completed by the SSH exit status, which can carry a precise
    // remote failure (e.g. an install lock). Never echo arbitrary SSH diagnostics.
    child.stdin?.on('error', () => {});
    child.once('error', () => finish(new NodeHostError('SSH_UNAVAILABLE', sshFailure('').message)));
    child.once('close', (code) => {
      if (finished) return;
      let value: any;
      try {
        value = JSON.parse(output.trim());
      } catch {
        const error = sshFailure(stderr);
        finish(
          code === 255
            ? new NodeHostError(error.errorCode, error.message)
            : new NodeHostError('HOST_DEPLOY_FAILED'),
        );
        return;
      }
      if (code !== 0 || value?.error) {
        const errorCode = typeof value?.error?.code === 'string' ? value.error.code : '';
        finish(new NodeHostError(messages[errorCode] ? errorCode : 'HOST_DEPLOY_FAILED'));
      } else finish(undefined, value);
    });
    if (!input) child.stdin?.end();
    if (options.signal?.aborted) abort();
  });
}

const probeScript = `set -eu
fail() { printf '{"error":{"code":"%s"}}\\n' "$1"; exit 1; }
[ "$(uname -s)" = Linux ] || fail HOST_UNSUPPORTED
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) fail HOST_UNSUPPORTED ;; esac
uid=$(id -u)
case "$uid" in ''|*[!0-9]*) fail HOST_UNSUPPORTED ;; esac
machine=$(cat /etc/machine-id 2>/dev/null || true)
[[ "$machine" =~ ^[0-9a-f]{32}$ ]] || fail HOST_UNSUPPORTED
for tool in bash flock sha256sum stat systemctl loginctl timeout readlink mktemp; do command -v "$tool" >/dev/null 2>&1 || fail HOST_UNSUPPORTED; done
export XDG_RUNTIME_DIR="/run/user/$uid"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
manager=false
if [ -d "$XDG_RUNTIME_DIR" ] && [ "$(stat -c %u "$XDG_RUNTIME_DIR")" = "$uid" ] && timeout 5 systemctl --user show-environment >/dev/null 2>&1; then manager=true; fi
linger=false
if [ "$(loginctl show-user "$uid" -p Linger --value 2>/dev/null || true)" = yes ]; then linger=true; fi
printf '{"platform":"linux-%s","uid":%s,"machineId":"%s","linger":%s,"userManager":%s}\\n' "$arch" "$uid" "$machine" "$linger" "$manager"
`;
async function probe(config: { sshHost: string }, options: NodeHostDeployOptions): Promise<Probe> {
  const value = (await remote(config, probeScript, options)) as Partial<Probe>;
  if (
    !value ||
    !['linux-amd64', 'linux-arm64'].includes(value.platform ?? '') ||
    !Number.isSafeInteger(value.uid) ||
    value.uid! < 0 ||
    !/^[a-f0-9]{32}$/.test(value.machineId ?? '') ||
    typeof value.linger !== 'boolean' ||
    typeof value.userManager !== 'boolean'
  )
    throw new NodeHostError('HOST_PROTOCOL');
  return value as Probe;
}
function rootPath(info: Probe): string {
  return `/var/tmp/codex-phone-node-host-${info.uid}`;
}
function installation(value: unknown, info: Probe): NodeHostInstallation {
  const raw = value as { health?: Partial<NodeHostHealth>; updateDeferred?: unknown };
  const health = raw?.health;
  if (
    !health ||
    !versionPattern.test(health.version ?? '') ||
    health.protocol !== NODE_HOST_PROTOCOL ||
    !Array.isArray(health.providers) ||
    !health.providers.includes('agy') ||
    !health.providers.every((entry) => typeof entry === 'string') ||
    !Array.isArray(health.capabilities) ||
    !health.capabilities.every((entry) => typeof entry === 'string') ||
    typeof health.epoch !== 'string' ||
    !health.epoch ||
    ![health.activeRequests, health.attachedChannels, health.channels].every(
      (entry) => Number.isSafeInteger(entry) && entry! >= 0,
    ) ||
    typeof health.busy !== 'boolean' ||
    typeof health.draining !== 'boolean' ||
    health.draining
  )
    throw new NodeHostError('HOST_PROTOCOL');
  const stateDir = rootPath(info);
  return {
    stateDir,
    executable: `${stateDir}/current/codex-phone-node-host`,
    version: health.version!,
    protocol: health.protocol,
    health: health as NodeHostHealth,
    ...(raw.updateDeferred === true ? { updateDeferred: true } : {}),
  };
}
function scriptPrelude(info: Probe): string {
  return `set -eu
umask 077
fail() { printf '{"error":{"code":"%s"}}\\n' "$1"; exit 1; }
root=${quote(rootPath(info))}
uid=${info.uid}
service=codex-phone-node-host-${info.machineId}.service
export XDG_RUNTIME_DIR="/run/user/$uid"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
private_dir() { [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u "$1")" = "$uid" ] && [ "$(stat -c %a "$1")" = 700 ]; }
field_version() { sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([0-9]+\\.[0-9]+\\.[0-9]+)".*/\\1/p'; }
field_protocol() { sed -nE 's/.*"protocol"[[:space:]]*:[[:space:]]*([0-9]+).*/\\1/p'; }
compatible() { [ "$(printf '%s' "$1" | field_protocol)" = ${NODE_HOST_PROTOCOL} ] && printf '%s' "$1" | grep -q '"agy"'; }
healthy() { compatible "$1" && printf '%s' "$1" | grep -Eq '"draining"[[:space:]]*:[[:space:]]*false'; }
our_unit_fragment() { [ -n "$1" ] && [ "$(readlink -f -- "$1" 2>/dev/null)" = "$(readlink -f -- "$root/$service" 2>/dev/null)" ]; }
output_health() { printf '{"health":%s,"updateDeferred":%s}\\n' "$1" "$2"; }
`;
}

/** Read-only: never installs, starts, drains, upgrades or restarts a service. */
export async function inspectNodeHost(
  config: { sshHost: string },
  options: NodeHostDeployOptions = {},
): Promise<NodeHostInstallation> {
  const info = await probe(config, options);
  const value = await remote(
    config,
    `${scriptPrelude(info)}
[ -e "$root" ] || fail HOST_NOT_INSTALLED
private_dir "$root" || fail HOST_PRIVATE_DIRECTORY
[ -x "$root/current/codex-phone-node-host" ] || fail HOST_NOT_INSTALLED
health=$(timeout 10 "$root/current/codex-phone-node-host" health --state-dir "$root" 2>/dev/null) || fail HOST_UNHEALTHY
healthy "$health" || fail HOST_PROTOCOL
output_health "$health" false
`,
    options,
  );
  return installation(value, info);
}

async function artifact(
  dir: string,
  platform: Probe['platform'],
): Promise<{ manifest: Manifest; bytes: Buffer; sha256: string }> {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  } catch {
    throw new NodeHostError('HOST_ARTIFACT_MISSING');
  }
  if (
    !manifest ||
    !versionPattern.test(manifest.version ?? '') ||
    manifest.protocol !== NODE_HOST_PROTOCOL ||
    !Array.isArray(manifest.artifacts)
  )
    throw new NodeHostError('HOST_ARTIFACT_INVALID');
  const candidates = manifest.artifacts.filter((item) => item?.platform === platform);
  const entry = candidates[0];
  if (
    candidates.length !== 1 ||
    !artifactPattern.test(entry?.filename ?? '') ||
    !/^[a-f0-9]{64}$/.test(entry?.sha256 ?? '')
  )
    throw new NodeHostError('HOST_ARTIFACT_INVALID');
  let bytes: Buffer;
  try {
    bytes = await readFile(join(dir, entry.filename));
  } catch {
    throw new NodeHostError('HOST_ARTIFACT_MISSING');
  }
  if (
    !bytes.length ||
    bytes.length > 64 * 1024 * 1024 ||
    createHash('sha256').update(bytes).digest('hex') !== entry.sha256
  )
    throw new NodeHostError('HOST_ARTIFACT_INVALID');
  return { manifest, bytes, sha256: entry.sha256 };
}

/** The entire transaction, including upload, drain, health and rollback, holds fd 9. */
function installScript(info: Probe, version: string, sha256: string): string {
  return `${scriptPrelude(info)}
version=${quote(version)}
expected=${quote(sha256)}
case "$(stat -f -c %T /var/tmp)" in nfs*|cifs*|smb*|fuse*) fail HOST_PRIVATE_DIRECTORY ;; esac
if [ ! -e "$root" ] && [ ! -L "$root" ]; then mkdir -m 700 "$root" 2>/dev/null || true; fi
private_dir "$root" || fail HOST_PRIVATE_DIRECTORY
[ ! -L "$root/install.lock" ] || fail HOST_PRIVATE_DIRECTORY
exec 9>"$root/install.lock"
flock -w 30 9 || fail HOST_INSTALL_LOCK
fragment=$(systemctl --user show "$service" -p FragmentPath --value 2>/dev/null || true)
[ -z "$fragment" ] || our_unit_fragment "$fragment" || fail HOST_SERVICE_CONFLICT
unit_definition=$(cat <<UNIT
[Unit]
Description=CodexPhone Node Host
[Service]
Type=simple
ExecStart=$root/current/codex-phone-node-host serve --state-dir $root
Restart=always
RestartSec=3
KillMode=control-group
TimeoutStopSec=10
UMask=0077
[Install]
WantedBy=default.target
UNIT
)
if [ -e "$root/$service" ] || [ -L "$root/$service" ]; then
  [ -f "$root/$service" ] && [ ! -L "$root/$service" ] && [ "$(stat -c %u "$root/$service")" = "$uid" ] || fail HOST_SERVICE_CONFLICT
  [ "$(cat "$root/$service")" = "$unit_definition" ] || fail HOST_SERVICE_CONFLICT
fi
[ ! -e "$root/releases" ] || private_dir "$root/releases" || fail HOST_PRIVATE_DIRECTORY
mkdir -p -m 700 "$root/releases"
incoming=$(mktemp "$root/.incoming.XXXXXXXX")
previous=''
drained=0
switched=0
success=0
unit_created=0
cleanup() {
  code=$?
  trap - EXIT HUP INT TERM
  set +e
  rm -f "$incoming" "$root/current.next"
  if [ "$success" != 1 ]; then
    if [ "$switched" = 1 ]; then
      restored=0
      if [ -n "$previous" ]; then ln -s "$previous" "$root/current.next" && mv -Tf "$root/current.next" "$root/current" && restored=1; else rm -f "$root/current" && restored=1; fi
      if [ "$restored" = 1 ]; then
        if [ -n "$previous" ]; then timeout 15 systemctl --user restart "$service" >/dev/null 2>&1 || true; else timeout 15 systemctl --user stop "$service" >/dev/null 2>&1 || true; fi
      fi
    fi
    if [ "$drained" = 1 ] && [ -n "$previous" ]; then
      rollback_health=$(timeout 5 "$previous/codex-phone-node-host" health --state-dir "$root" 2>/dev/null || true)
      if compatible "$rollback_health" && [ "$(printf '%s' "$rollback_health" | field_version)" = "$(printf '%s' "$old_info" | field_version)" ]; then timeout 5 "$previous/codex-phone-node-host" cancel-update --state-dir "$root" >/dev/null 2>&1 || true; fi
    fi
    if [ "$unit_created" = 1 ] && [ -z "$previous" ]; then timeout 10 systemctl --user disable "$service" >/dev/null 2>&1 || true; rm -f "$root/$service"; timeout 10 systemctl --user daemon-reload >/dev/null 2>&1 || true; fi
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
upload_artifact() {
  printf '{"upload":true}\\n'
  cat >"$incoming"
  [ "$(sha256sum "$incoming" | cut -d ' ' -f 1)" = "$expected" ] || fail HOST_ARTIFACT_INVALID
  chmod 500 "$incoming"
  new_info=$(timeout 5 "$incoming" version 2>/dev/null) || fail HOST_ARTIFACT_INVALID
  [ "$(printf '%s' "$new_info" | field_version)" = "$version" ] && compatible "$new_info" || fail HOST_ARTIFACT_INVALID
}
version_ge() {
  local -a left right
  local index a b
  IFS=. read -r -a left <<< "$1"
  IFS=. read -r -a right <<< "$2"
  for index in 0 1 2; do
    a=$((10#\$\{left[index]\})); b=$((10#\$\{right[index]\}))
    [ "$a" -gt "$b" ] && return 0
    [ "$a" -lt "$b" ] && return 1
  done
  return 0
}
if [ -e "$root/current" ] || [ -L "$root/current" ]; then
  [ -L "$root/current" ] || fail HOST_PRIVATE_DIRECTORY
  previous=$(readlink "$root/current")
  [[ "$previous" =~ ^$root/releases/[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || fail HOST_PRIVATE_DIRECTORY
  private_dir "$previous" && [ -f "$previous/codex-phone-node-host" ] && [ ! -L "$previous/codex-phone-node-host" ] && [ -x "$previous/codex-phone-node-host" ] || fail HOST_UNHEALTHY
  old_info=$(timeout 5 "$previous/codex-phone-node-host" version 2>/dev/null) || fail HOST_UNHEALTHY
  old_version=$(printf '%s' "$old_info" | field_version)
  [[ "$old_version" =~ ^(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})$ ]] || fail HOST_PROTOCOL
  compatible "$old_info" || fail HOST_PROTOCOL
  our_unit_fragment "$(systemctl --user show "$service" -p FragmentPath --value 2>/dev/null)" || fail HOST_SERVICE_CONFLICT
  if ! systemctl --user is-active --quiet "$service"; then timeout 15 systemctl --user start "$service" >/dev/null 2>&1 || fail HOST_UNHEALTHY; fi
  health=$(timeout 10 "$previous/codex-phone-node-host" health --state-dir "$root" 2>/dev/null) || fail HOST_UNHEALTHY
  compatible "$health" || fail HOST_PROTOCOL
  [ "$(printf '%s' "$health" | field_version)" = "$old_version" ] || fail HOST_SERVICE_CONFLICT
  if ! healthy "$health"; then
    health=$(timeout 5 "$previous/codex-phone-node-host" cancel-update --state-dir "$root" 2>/dev/null) || fail HOST_UNHEALTHY
    healthy "$health" || fail HOST_PROTOCOL
  fi
  if [ "$old_version" = "$version" ]; then [ "$(sha256sum "$previous/codex-phone-node-host" | cut -d ' ' -f 1)" = "$expected" ] || fail HOST_VERSION_CONFLICT; fi
  if version_ge "$old_version" "$version"; then success=1; output_health "$health" false; exit 0; fi
  if printf '%s' "$health" | grep -Eq '"busy"[[:space:]]*:[[:space:]]*true'; then success=1; output_health "$health" true; exit 0; fi
elif systemctl --user is-active --quiet "$service"; then fail HOST_SERVICE_CONFLICT
fi
upload_artifact
if [ -n "$previous" ]; then
  drained=1
  if ! drain=$(timeout 10 "$previous/codex-phone-node-host" prepare-update --state-dir "$root" 2>&1); then
    if printf '%s' "$drain" | grep -q '"HOST_BUSY"'; then success=1; output_health "$health" true; exit 0; fi
    fail HOST_UNHEALTHY
  fi
fi
release="$root/releases/$version"
if [ -e "$release" ] || [ -L "$release" ]; then
  private_dir "$release" || fail HOST_PRIVATE_DIRECTORY
  [ -f "$release/codex-phone-node-host" ] && [ ! -L "$release/codex-phone-node-host" ] || fail HOST_PRIVATE_DIRECTORY
  [ "$(sha256sum "$release/codex-phone-node-host" | cut -d ' ' -f 1)" = "$expected" ] || fail HOST_VERSION_CONFLICT
else
  staging=$(mktemp -d "$root/releases/.release.XXXXXXXX")
  mv "$incoming" "$staging/codex-phone-node-host"
  mv -T "$staging" "$release"
fi
if [ ! -e "$root/$service" ]; then
  printf '%s\\n' "$unit_definition" >"$root/$service"
  unit_created=1
fi
timeout 10 systemctl --user enable "$root/$service" >/dev/null 2>&1 || fail HOST_DEPLOY_FAILED
timeout 10 systemctl --user daemon-reload >/dev/null 2>&1 || fail HOST_DEPLOY_FAILED
our_unit_fragment "$(systemctl --user show "$service" -p FragmentPath --value 2>/dev/null)" || fail HOST_SERVICE_CONFLICT
ln -s "$release" "$root/current.next"
mv -Tf "$root/current.next" "$root/current"
switched=1
timeout 20 systemctl --user restart "$service" >/dev/null 2>&1 || fail HOST_UPDATE_FAILED
attempt=0
while [ "$attempt" -lt 20 ]; do
  if health=$(timeout 3 "$root/current/codex-phone-node-host" health --state-dir "$root" 2>/dev/null) && compatible "$health" && [ "$(printf '%s' "$health" | field_version)" = "$version" ]; then
    health=$(timeout 5 "$root/current/codex-phone-node-host" cancel-update --state-dir "$root" 2>/dev/null) || fail HOST_UPDATE_FAILED
    healthy "$health" && [ "$(printf '%s' "$health" | field_version)" = "$version" ] || fail HOST_UPDATE_FAILED
    success=1
    output_health "$health" false
    exit 0
  fi
  attempt=$((attempt+1))
  sleep 0.25
done
fail HOST_UPDATE_FAILED
`;
}

export async function ensureNodeHost(
  config: { sshHost: string },
  options: NodeHostDeployOptions = {},
): Promise<NodeHostInstallation> {
  const info = await probe(config, options);
  if (!info.userManager) throw new NodeHostError('HOST_USER_MANAGER');
  if (!info.linger) throw new NodeHostError('HOST_LINGER_REQUIRED');
  const release = await artifact(options.artifactDir ?? defaultArtifactDir, info.platform);
  const value = await remote(
    config,
    installScript(info, release.manifest.version, release.sha256),
    options,
    release.bytes,
  );
  return installation(value, info);
}
