import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, readdir, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgySentMessageStore, mergeAgySentMessages } from '../server/agy-sent-messages.js';
import type { ConversationItem } from '../shared/protocol.js';
const sent = (
  id: string,
  delivery: ConversationItem['delivery'] = 'submitted',
  text = 'original input',
): ConversationItem => ({
  id,
  turnId: 'turn',
  role: 'user',
  type: 'userMessage',
  text,
  createdAt: 100,
  status: delivery,
  delivery,
});
const assistant = (id: string, text = id): ConversationItem => ({
  id,
  turnId: 'history',
  role: 'assistant',
  type: 'agentMessage',
  text,
});
async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'agy-sent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
test('send journal survives restart without treating old submission as confirmed or resending', async (t) => {
  const directory = await fixture(t),
    store = new AgySentMessageStore(directory, 'source');
  await store.save('thread', sent('phone'), [assistant('anchor')]);
  assert.equal((await store.load('thread'))[0].item.delivery, 'submitted');
  const recovered = new AgySentMessageStore(directory, 'source');
  assert.equal((await recovered.load('thread'))[0].item.delivery, 'unknown');
  assert.equal((await recovered.load('thread'))[0].item.status, 'unknown');
  assert.deepEqual(await new AgySentMessageStore(directory, 'other-source').load('thread'), []);
  assert.deepEqual(await recovered.load('other-thread'), []);
  const merged = mergeAgySentMessages(
    [assistant('anchor'), assistant('answer')],
    await recovered.load('thread'),
  );
  assert.deepEqual(
    merged.map((i) => i.id),
    ['anchor', 'phone', 'answer'],
  );
  assert.equal(merged[1].text, 'original input');
});
test('receipt writes are ordered, capture caller values and preserve final confirmation', async (t) => {
  const directory = await fixture(t),
    store = new AgySentMessageStore(directory, 'source'),
    item = sent('phone', 'sending');
  const initial = store.save('thread', item, [assistant('anchor')]);
  item.text = 'mutated caller';
  await initial;
  await Promise.all([
    store.save('thread', sent('phone', 'submitted')),
    store.save('thread', sent('phone', 'confirmed')),
    store.save('thread', sent('phone', 'submitted')),
  ]);
  const records = await new AgySentMessageStore(directory, 'source').load('thread');
  assert.equal(records[0].item.delivery, 'confirmed');
  assert.equal(records[0].item.text, 'original input');
  assert.equal(records[0].anchors[0].id, 'anchor');
  const scopes = await readdir(join(directory, 'agy-sent-messages-v1'));
  const path = join(directory, 'agy-sent-messages-v1', scopes[0]);
  const file = (await readdir(path))[0];
  assert.equal((await stat(join(path, file))).mode & 0o777, 0o600);
});
test('corrupt or oversized send journals fail before they can be overwritten', async (t) => {
  const directory = await fixture(t);
  await new AgySentMessageStore(directory, 'source').save('thread', sent('phone'));
  const scope = (await readdir(join(directory, 'agy-sent-messages-v1')))[0],
    dir = join(directory, 'agy-sent-messages-v1', scope),
    file = join(dir, (await readdir(dir))[0]);
  await writeFile(file, 'broken');
  const store = new AgySentMessageStore(directory, 'source');
  await assert.rejects(store.load('thread'));
  await assert.rejects(store.save('thread', sent('next')));
  assert.equal(await readFile(file, 'utf8'), 'broken');
});
test('bounded storage does not silently drop unresolved user input', async (t) => {
  const directory = await fixture(t),
    store = new AgySentMessageStore(directory, 'source', {
      entryBytes: 4096,
      bytes: 8192,
      messages: 2,
    });
  await store.save('thread', sent('1'));
  await store.save('thread', sent('2'));
  await assert.rejects(store.save('thread', sent('3')), /已满/);
  assert.equal((await store.load('thread')).length, 2);
  await store.save('thread', sent('1', 'confirmed'));
  await store.save('thread', sent('3'));
  assert.deepEqual(
    (await store.load('thread')).map((r) => r.item.id),
    ['2', '3'],
  );
});
test('replay merge deduplicates by anchored position, keeps repeated instructions and never promotes unknown', async (t) => {
  const directory = await fixture(t),
    store = new AgySentMessageStore(directory, 'source');
  const before = assistant('before');
  await store.save('thread', sent('first', 'confirmed', 'repeat'), [before]);
  await store.save('thread', { ...sent('second', 'unknown', 'repeat'), createdAt: 200 }, [
    sent('first', 'confirmed', 'repeat'),
    assistant('answer-1'),
  ]);
  const oldUser = {
    ...sent('unrelated', 'confirmed', 'repeat'),
    delivery: undefined,
    status: undefined,
    createdAt: 1,
  };
  const echo = {
    ...sent('native-echo', 'confirmed', 'repeat'),
    delivery: undefined,
    status: undefined,
    createdAt: 100,
  };
  const merged = mergeAgySentMessages(
    [oldUser, before, echo, assistant('answer-1'), assistant('answer-2')],
    await store.load('thread'),
  );
  assert.deepEqual(
    merged.map((i) => i.id),
    ['unrelated', 'before', 'first', 'answer-1', 'second', 'answer-2'],
  );
  assert.equal(merged[4].delivery, 'unknown');
  assert.deepEqual(mergeAgySentMessages(merged, await store.load('thread')), merged);
});

test('unconfirmed or failed local input cannot replace an independent desktop instruction', async (t) => {
  const directory = await fixture(t);
  for (const delivery of ['unknown', 'failed', 'submitted'] as const) {
    const store = new AgySentMessageStore(directory, delivery),
      anchor = assistant('anchor');
    await store.save('thread', sent('phone', delivery, 'same'), [anchor]);
    const desktop: ConversationItem = {
      ...sent('desktop', 'confirmed', 'same'),
      delivery: undefined,
      status: undefined,
      createdAt: 300,
    };
    const merged = mergeAgySentMessages([anchor, desktop], await store.load('thread'));
    assert.deepEqual(
      merged.map((i) => i.id),
      ['anchor', 'phone', 'desktop'],
    );
    assert.equal(merged[1].delivery, delivery);
    assert.equal(merged[2].delivery, undefined);
  }
});
