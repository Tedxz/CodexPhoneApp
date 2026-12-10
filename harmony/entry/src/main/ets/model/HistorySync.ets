// Generated from shared/history-sync.ts; run npm run generate:shared. Do not edit.
// Keep this module within the ArkTS-compatible subset. The native copy is generated.
import {
  ConversationItem,
  InputQuestion,
  HistorySyncCursor,
  HistoryItemVersion,
  ThreadSnapshot,
} from './Protocol';

const SHA256_K: number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotate(value: number, count: number): number {
  return (value >>> count) | (value << (32 - count));
}

/** Standard SHA-256 over UTF-8; identical in browsers, Node, and ArkTS. */
export function sha256(text: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index++) {
    let code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + next - 0xdc00;
        index++;
      } else code = 0xfffd;
    } else if (code >= 0xdc00 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >>> 6), 0x80 | (code & 63));
    else if (code < 0x10000)
      bytes.push(0xe0 | (code >>> 12), 0x80 | ((code >>> 6) & 63), 0x80 | (code & 63));
    else
      bytes.push(
        0xf0 | (code >>> 18),
        0x80 | ((code >>> 12) & 63),
        0x80 | ((code >>> 6) & 63),
        0x80 | (code & 63),
      );
  }
  const bitLength = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((high >>> shift) & 255);
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((low >>> shift) & 255);
  const state: number[] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words: number[] = new Array<number>(64).fill(0);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const p = offset + i * 4;
      words[i] = (bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3];
    }
    for (let i = 16; i < 64; i++) {
      const first = rotate(words[i - 15], 7) ^ rotate(words[i - 15], 18) ^ (words[i - 15] >>> 3);
      const second = rotate(words[i - 2], 17) ^ rotate(words[i - 2], 19) ^ (words[i - 2] >>> 10);
      words[i] = (words[i - 16] + first + words[i - 7] + second) | 0;
    }
    let a = state[0],
      b = state[1],
      c = state[2],
      d = state[3];
    let e = state[4],
      f = state[5],
      g = state[6],
      h = state[7];
    for (let i = 0; i < 64; i++) {
      const first =
        (h +
          (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) +
          ((e & f) ^ (~e & g)) +
          SHA256_K[i] +
          words[i]) |
        0;
      const second =
        ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + first) | 0;
      d = c;
      c = b;
      b = a;
      a = (first + second) | 0;
    }
    state[0] = (state[0] + a) | 0;
    state[1] = (state[1] + b) | 0;
    state[2] = (state[2] + c) | 0;
    state[3] = (state[3] + d) | 0;
    state[4] = (state[4] + e) | 0;
    state[5] = (state[5] + f) | 0;
    state[6] = (state[6] + g) | 0;
    state[7] = (state[7] + h) | 0;
  }
  return state.map((value: number) => (value >>> 0).toString(16).padStart(8, '0')).join('');
}

interface HistoryQuestionOption {
  label: string;
  description?: string;
}

interface ItemHashEntry {
  encoded: string;
  digest: string;
  bytes: number;
}
const itemHashes: Map<string, ItemHashEntry> = new Map<string, ItemHashEntry>();
let itemHashBytes: number = 0;
const MAX_ITEM_HASH_ENTRIES: number = 256;
const MAX_ITEM_HASH_BYTES: number = 4 * 1024 * 1024;

/** Reuse work across parsed replicas, never trust object identity or an old cursor. */
function hashItemContent(id: string, encoded: string): string {
  const cached = itemHashes.get(id);
  if (cached?.encoded === encoded) {
    itemHashes.delete(id);
    itemHashes.set(id, cached);
    return cached.digest;
  }
  if (cached) {
    itemHashes.delete(id);
    itemHashBytes -= cached.bytes;
  }
  const digest = sha256(encoded);
  const bytes = (id.length + encoded.length + digest.length) * 2;
  if (bytes > MAX_ITEM_HASH_BYTES / 2) return digest;
  while (itemHashes.size >= MAX_ITEM_HASH_ENTRIES || itemHashBytes + bytes > MAX_ITEM_HASH_BYTES) {
    const oldest = Array.from(itemHashes.keys())[0];
    const entry = itemHashes.get(oldest);
    if (!entry) break;
    itemHashes.delete(oldest);
    itemHashBytes -= entry.bytes;
  }
  itemHashes.set(id, { encoded: encoded, digest: digest, bytes: bytes });
  itemHashBytes += bytes;
  return digest;
}

export function historyItemHash(item: ConversationItem): string {
  const normalized: ConversationItem = {
    id: item.id,
    turnId: item.turnId,
    type: item.type,
    role: item.role,
    text: item.text,
    createdAt: item.createdAt,
    status: item.status,
    images: item.images,
    questions: item.questions?.map((question: InputQuestion): InputQuestion => ({
      id: question.id,
      header: question.header,
      question: question.question,
      options: question.options?.map((option: HistoryQuestionOption): HistoryQuestionOption => ({
        label: option.label,
        description: option.description,
      })),
      isSecret: question.isSecret,
    })),
    answeredQuestionIds: item.answeredQuestionIds,
  };
  return hashItemContent(item.id, JSON.stringify(normalized));
}

export function historyRevision(items: HistoryItemVersion[]): string {
  return sha256(JSON.stringify(items.map((item: HistoryItemVersion) => [item.id, item.hash])));
}

export function historyCursor(items: ConversationItem[]): HistorySyncCursor {
  const versions: HistoryItemVersion[] = items.map(
    (item: ConversationItem): HistoryItemVersion => ({
      id: item.id,
      hash: historyItemHash(item),
    }),
  );
  return { revision: historyRevision(versions), items: versions };
}

/** Cached data may have been edited by live events or storage corruption. Never send its old cursor. */
export function validHistoryBase(snapshot: ThreadSnapshot): boolean {
  try {
    const cursor = snapshot.history;
    if (
      !cursor ||
      !Array.isArray(cursor.items) ||
      !Array.isArray(snapshot.items) ||
      cursor.items.length !== snapshot.items.length ||
      snapshot.delta
    )
      return false;
    const seen: Set<string> = new Set<string>();
    for (let index = 0; index < snapshot.items.length; index++) {
      const item = snapshot.items[index];
      const version = cursor.items[index];
      if (
        !item ||
        !version ||
        typeof item.id !== 'string' ||
        !item.id ||
        (item.delivery !== undefined &&
          (!['sending', 'submitted', 'confirmed', 'unknown', 'failed'].includes(item.delivery) ||
            item.status !== item.delivery)) ||
        seen.has(item.id) ||
        item.id !== version.id ||
        historyItemHash(item) !== version.hash
      )
        return false;
      seen.add(item.id);
    }
    return historyRevision(cursor.items) === cursor.revision;
  } catch {
    return false;
  }
}

/** Invalid deltas require one fresh read, never a replay of a user operation. */
export function applyHistoryDelta(
  base: ThreadSnapshot | undefined,
  incoming: ThreadSnapshot,
): ThreadSnapshot | undefined {
  try {
    if (!incoming.delta)
      return !incoming.history || validHistoryBase(incoming) ? incoming : undefined;
    if (
      !base ||
      base.thread.id !== incoming.thread.id ||
      !validHistoryBase(base) ||
      incoming.delta.baseRevision !== base.history?.revision ||
      !incoming.history ||
      !Array.isArray(incoming.delta.order)
    )
      return undefined;
    const byId: Map<string, ConversationItem> = new Map<string, ConversationItem>();
    base.items.forEach((item: ConversationItem) => byId.set(item.id, item));
    const changed: Set<string> = new Set<string>();
    for (const item of incoming.items) {
      if (!item || !item.id || changed.has(item.id)) return undefined;
      changed.add(item.id);
      byId.set(item.id, item);
    }
    const items: ConversationItem[] = [];
    const seen: Set<string> = new Set<string>();
    for (const id of incoming.delta.order) {
      const item = byId.get(id);
      if (!item || seen.has(id)) return undefined;
      seen.add(id);
      items.push(item);
    }
    if (Array.from(changed).some((id: string) => !seen.has(id))) return undefined;
    const complete: ThreadSnapshot = {
      thread: incoming.thread,
      readOnly: incoming.readOnly,
      items: items,
      contextUser: incoming.contextUser,
      nextCursor: incoming.nextCursor,
      pendingRequests: incoming.pendingRequests,
      settings: incoming.settings,
      metadata: incoming.metadata,
      warning: incoming.warning,
      eventCursor: incoming.eventCursor,
      history: incoming.history,
      cache: incoming.cache,
    };
    return validHistoryBase(complete) ? complete : undefined;
  } catch {
    return undefined;
  }
}

/** Keep only a provably older loaded prefix; the authoritative tail replaces its old order. */
export function rebaseHistoryWindow(
  current: ThreadSnapshot | undefined,
  base: ThreadSnapshot | undefined,
  incoming: ThreadSnapshot,
): ThreadSnapshot | undefined {
  if (
    !current ||
    !base ||
    current.thread.id !== incoming.thread.id ||
    !current.eventCursor ||
    !incoming.eventCursor ||
    current.eventCursor.epoch !== incoming.eventCursor.epoch ||
    !base.nextCursor ||
    base.nextCursor !== incoming.nextCursor ||
    !base.items.length ||
    !incoming.items.length ||
    base.items[0].id !== incoming.items[0].id
  )
    return undefined;
  const offset = current.items.findIndex((item: ConversationItem) => item.id === base.items[0].id);
  if (offset <= 0) return undefined;
  const ids: Set<string> = new Set<string>(incoming.items.map((item: ConversationItem) => item.id));
  const prefix = current.items
    .slice(0, offset)
    .filter((item: ConversationItem) => !ids.has(item.id));
  if (!prefix.length) return undefined;
  return {
    thread: current.thread,
    readOnly: current.readOnly,
    items: prefix,
    contextUser: current.contextUser,
    nextCursor: current.nextCursor,
    pendingRequests: current.pendingRequests,
    settings: current.settings,
    metadata: current.metadata,
    warning: current.warning,
    eventCursor: current.eventCursor,
  };
}
