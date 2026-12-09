import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import ts from 'typescript';
import type { ThreadSnapshot } from '../shared/protocol';

interface History {
  put(scope: string, value: ThreadSnapshot): void;
  get(scope: string, id: string): ThreadSnapshot | undefined;
  dump(): string;
}
interface Catalog {
  put(scope: string, query: string, encoded: string): void;
  get(scope: string, query: string): string | undefined;
  dump(): string;
}
interface Store {
  restore(): Promise<void>;
  flush(): Promise<void>;
}
function constructors() {
  const handles = new Map<number, Awaited<ReturnType<typeof open>>>();
  const fileIo = {
    OpenMode: { CREATE: 1, WRITE_ONLY: 2, TRUNC: 4 },
    stat,
    readText: (p: string) => readFile(p, 'utf8'),
    open: async (p: string) => {
      const file = await open(p, 'w', 0o600);
      handles.set(file.fd, file);
      return { fd: file.fd };
    },
    write: async (fd: number, s: string) => handles.get(fd)!.writeFile(s),
    fsync: async (fd: number) => handles.get(fd)!.sync(),
    close: async (f: { fd: number }) => {
      await handles.get(f.fd)!.close();
      handles.delete(f.fd);
    },
    rename,
    unlink,
  };
  const modules = new Map<string, Record<string, unknown>>();
  function load(path: string): Record<string, unknown> {
    const hit = modules.get(path);
    if (hit) return hit;
    const exported: Record<string, unknown> = {};
    modules.set(path, exported);
    const compiled = ts.transpileModule(readFileSync(path, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    new Function('exports', 'require', compiled)(exported, (name: string) =>
      name === '@kit.CoreFileKit' ? { fileIo } : load(resolve(dirname(path), `${name}.ets`)),
    );
    return exported;
  }
  const base = resolve('harmony/entry/src/main/ets');
  return {
    History: load(join(base, 'model/SnapshotCache.ets')).SnapshotCache as new () => History,
    Catalog: load(join(base, 'model/CatalogCache.ets')).CatalogCache as new () => Catalog,
    Store: load(join(base, 'transport/ConversationCacheStore.ets')).ConversationCacheStore as new (
      path: string,
      h: History,
      c: Catalog,
    ) => Store,
  };
}
const sample = (id: string): ThreadSnapshot => ({
  thread: { id, title: id, preview: '', cwd: '/project', status: 'idle', updatedAt: 1 },
  items: [{ id: `${id}-message`, turnId: 'turn', type: 'agentMessage', text: id }],
  nextCursor: null,
  pendingRequests: [],
});

test('native independent cache files isolate a damaged conversation and reject manifest traversal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-cache-'));
  const { History, Catalog, Store } = constructors();
  const history = new History();
  const catalog = new Catalog();
  const scope = '["server","target","origin","auth"]';
  try {
    history.put(scope, sample('a'));
    history.put(scope, sample('b'));
    catalog.put(scope, 'workspaces', '{"data":[]}');
    await new Store(directory, history, catalog).flush();
    const manifest = JSON.parse(
      await readFile(join(directory, 'conversation-cache-v2.json'), 'utf8'),
    );
    await writeFile(
      join(directory, manifest.entries.find((entry: { id: string }) => entry.id === 'a').file),
      'broken',
    );
    const restored = new History();
    const lists = new Catalog();
    await new Store(directory, restored, lists).restore();
    assert.equal(restored.get(scope, 'a'), undefined);
    assert.equal(restored.get(scope, 'b')!.items[0].text, 'b');
    assert.equal(lists.get(scope, 'workspaces'), '{"data":[]}');
    manifest.entries[1].file = '../private-file.json';
    await writeFile(join(directory, 'conversation-cache-v2.json'), JSON.stringify(manifest));
    const invalid = new History();
    await new Store(directory, invalid, new Catalog()).restore();
    assert.equal(invalid.get(scope, 'b'), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('native cache migrates legacy v1 once and removes its monolithic body after durable v2 publication', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-cache-migrate-'));
  const { History, Catalog, Store } = constructors();
  const history = new History();
  const catalog = new Catalog();
  const scope = '["server","target","origin","auth"]';
  try {
    history.put(scope, sample('saved'));
    catalog.put(scope, 'workspaces', '{"data":[]}');
    const legacy = join(directory, 'conversation-cache-v1.json');
    await writeFile(
      legacy,
      JSON.stringify({ version: 1, snapshots: history.dump(), catalogs: catalog.dump() }),
    );
    const restored = new History();
    const lists = new Catalog();
    await new Store(directory, restored, lists).restore();
    assert.equal(restored.get(scope, 'saved')!.items[0].text, 'saved');
    assert.equal(lists.get(scope, 'workspaces'), '{"data":[]}');
    await assert.rejects(stat(legacy), { code: 'ENOENT' });
    assert.equal(
      JSON.parse(await readFile(join(directory, 'conversation-cache-v2.json'), 'utf8')).version,
      2,
    );
    const again = new History();
    await new Store(directory, again, new Catalog()).restore();
    assert.equal(again.get(scope, 'saved')!.readOnly, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
