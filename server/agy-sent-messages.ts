import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './fs-atomic.js';
import type { ConversationItem } from '../shared/protocol.js';

interface Anchor {
  id: string;
  hash: string;
}
export interface AgySentMessage {
  item: ConversationItem;
  anchors: Anchor[];
}
export interface AgySentMessages {
  load(threadId: string): Promise<AgySentMessage[]>;
  save(threadId: string, item: ConversationItem, anchors?: ConversationItem[]): Promise<void>;
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const contentHash = (item: ConversationItem) =>
  digest(JSON.stringify([item.type, item.role, item.text]));
const states = new Set(['sending', 'submitted', 'confirmed', 'unknown', 'failed']);
const pending = (item: ConversationItem) =>
  item.delivery === 'sending' || item.delivery === 'submitted';

interface CachedThreadMessages {
  ino: number;
  mtimeMs: number;
  size: number;
  messages: AgySentMessage[];
}

/** A send journal, never a retry queue. Missing ACP replay is not a deletion of local input. */
export class AgySentMessageStore implements AgySentMessages {
  private readonly directory: string;
  private readonly entries = new Map<string, CachedThreadMessages>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    dataDir: string,
    scope: string,
    private readonly limits = {
      entryBytes: 4 * 1024 * 1024,
      bytes: 64 * 1024 * 1024,
      messages: 512,
    },
  ) {
    this.directory = join(dataDir, 'agy-sent-messages-v1', digest(scope));
  }
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const operation = this.queue.then(task);
    this.queue = operation.catch(() => {});
    return operation;
  }
  private path(threadId: string): string {
    if (!threadId || threadId.length > 512) throw new Error('发送记录的会话标识无效');
    return join(this.directory, digest(threadId) + '.json');
  }
  private async read(threadId: string): Promise<AgySentMessage[]> {
    const cached = this.entries.get(threadId);
    let values: AgySentMessage[] = [];
    const path = this.path(threadId);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > this.limits.entryBytes)
        throw new Error('发送记录不可用');
      if (
        cached &&
        cached.ino === info.ino &&
        cached.mtimeMs === info.mtimeMs &&
        cached.size === info.size
      ) {
        return cached.messages;
      }
      const value = JSON.parse(await readFile(path, 'utf8'));
      if (
        value.threadId !== threadId ||
        value.version !== 1 ||
        !Array.isArray(value.messages) ||
        value.messages.length > this.limits.messages
      )
        throw new Error('发送记录格式无效');
      const ids = new Set<string>();
      for (const record of value.messages as AgySentMessage[]) {
        const item = record?.item;
        if (
          !item ||
          typeof item.id !== 'string' ||
          !item.id ||
          item.id.length > 512 ||
          ids.has(item.id) ||
          item.type !== 'userMessage' ||
          item.role !== 'user' ||
          typeof item.turnId !== 'string' ||
          typeof item.text !== 'string' ||
          item.text.length > 256000 ||
          !Number.isFinite(item.createdAt) ||
          !states.has(item.delivery ?? '') ||
          item.status !== item.delivery ||
          !Array.isArray(record.anchors) ||
          record.anchors.length > 8 ||
          record.anchors.some(
            (a) =>
              !a || typeof a.id !== 'string' || a.id.length > 512 || !/^[a-f0-9]{64}$/.test(a.hash),
          )
        )
          throw new Error('发送记录校验失败');
        ids.add(item.id);
        // A prior process's submission cannot prove current delivery or control.
        if (pending(item)) {
          item.delivery = 'unknown';
          item.status = 'unknown';
        }
        values.push(record);
      }
      this.entries.set(threadId, {
        ino: info.ino,
        mtimeMs: info.mtimeMs,
        size: info.size,
        messages: values,
      });
      return values;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.entries.delete(threadId);
        return [];
      }
      throw error;
    }
  }
  load(threadId: string): Promise<AgySentMessage[]> {
    return this.serial(async () => structuredClone(await this.read(threadId)));
  }
  save(
    threadId: string,
    item: ConversationItem,
    preceding: ConversationItem[] = [],
  ): Promise<void> {
    // Capture at call time: a later receipt transition must not mutate a queued write.
    const copy = structuredClone(item);
    const anchors = preceding
      .filter((i) => i.id !== item.id)
      .slice(-8)
      .map((i) => ({ id: i.id, hash: contentHash(i) }));
    return this.serial(async () => {
      if (
        copy.role !== 'user' ||
        copy.type !== 'userMessage' ||
        !states.has(copy.delivery ?? '') ||
        copy.status !== copy.delivery
      )
        throw new Error('发送记录状态无效');
      const current = await this.read(threadId);
      const messages = structuredClone(current);
      const index = messages.findIndex((record) => record.item.id === copy.id);
      if (index >= 0) {
        if (messages[index].item.delivery === 'confirmed' && pending(copy)) return;
        messages[index].item = copy;
      } else messages.push({ item: copy, anchors });
      while (messages.length > this.limits.messages) {
        const oldest = messages.findIndex((record) =>
          ['confirmed', 'failed'].includes(record.item.delivery!),
        );
        if (oldest < 0) throw new Error('未核对的发送记录已满，请先核对历史');
        messages.splice(oldest, 1);
      }
      const raw = JSON.stringify({ version: 1, threadId, messages });
      if (Buffer.byteLength(raw) > this.limits.entryBytes) throw new Error('该会话的发送记录已满');
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const path = this.path(threadId);
      let bytes = Buffer.byteLength(raw);
      const files = (await readdir(this.directory)).filter((name) =>
        /^[a-f0-9]{64}\.json$/.test(name),
      );
      if (files.length > 4096) throw new Error('发送记录容量已满');
      for (const name of files)
        if (join(this.directory, name) !== path)
          bytes += (await stat(join(this.directory, name))).size;
      if (bytes > this.limits.bytes) throw new Error('发送记录容量已满');
      await writeFileAtomic(path, raw);
      try {
        const info = await lstat(path);
        this.entries.set(threadId, {
          ino: info.ino,
          mtimeMs: info.mtimeMs,
          size: info.size,
          messages,
        });
      } catch {
        this.entries.delete(threadId);
      }
    });
  }
}

/** Anchor local input in the replay, deduplicate only within its known position. */
export function mergeAgySentMessages(
  replayed: ConversationItem[],
  records: AgySentMessage[],
): ConversationItem[] {
  const result = replayed.slice();
  for (const record of records
    .slice()
    .sort((a, b) => (a.item.createdAt ?? 0) - (b.item.createdAt ?? 0))) {
    const item = record.item;
    const existing = result.findIndex((value) => value.id === item.id);
    if (existing >= 0) {
      result[existing] = { ...item };
      continue;
    }
    let anchor = -1;
    for (const prior of record.anchors.slice().reverse()) {
      const exact = result.findIndex(
        (value) => value.id === prior.id && contentHash(value) === prior.hash,
      );
      if (exact >= 0) {
        anchor = exact;
        break;
      }
      const matches = result
        .map((value, index) => (contentHash(value) === prior.hash ? index : -1))
        .filter((index) => index >= 0);
      if (matches.length === 1) {
        anchor = matches[0];
        break;
      }
    }
    // Neither equal text nor neighboring items identify an uncertain send.
    // Only an already confirmed, uniquely timestamped replay can stand in for it.
    const timed = result
      .map((value, index) =>
        item.delivery === 'confirmed' &&
        index > anchor &&
        value.role === 'user' &&
        value.delivery === undefined &&
        value.text === item.text &&
        value.createdAt !== undefined &&
        item.createdAt !== undefined &&
        value.createdAt === item.createdAt
          ? index
          : -1,
      )
      .filter((index) => index >= 0);
    if (timed.length === 1) {
      result[timed[0]] = { ...item };
      continue;
    }
    if (anchor >= 0) result.splice(anchor + 1, 0, { ...item });
    else {
      const after = result.findIndex(
        (value) =>
          value.createdAt !== undefined &&
          item.createdAt !== undefined &&
          value.createdAt > item.createdAt,
      );
      result.splice(after < 0 ? result.length : after, 0, { ...item });
    }
  }
  return result;
}
