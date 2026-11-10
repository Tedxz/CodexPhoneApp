import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

interface BarAppearance {
  statusBarColor: string;
  statusBarContentColor: string;
  navigationBarColor: string;
  navigationBarContentColor: string;
  enableStatusBarAnimation: boolean;
  enableNavigationBarAnimation: boolean;
}

interface NativeWindow {
  setWindowSystemBarProperties(properties: BarAppearance): Promise<void>;
}

interface NativeStage {
  loadContent(page: string, callback: (error: { code: number }) => void): void;
  getMainWindowSync(): NativeWindow;
}

interface Ability {
  onCreate(want: object): void;
  onNewWant(want: object): void;
  onWindowStageCreate(stage: NativeStage): void;
  onWindowStageDestroy(): void;
  onConfigurationUpdate(configuration: object): void;
  onForeground(): void;
  onBackground(): void;
}

function createAbility(initialColor: number) {
  let color = initialColor;
  const colorModes: number[] = [];
  const events: string[] = [];
  const notifications: object[] = [];
  const pages: string[] = [];
  const compiled = ts.transpileModule(
    readFileSync('harmony/entry/src/main/ets/entryability/EntryAbility.ets', 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText;
  const exports: { default?: new () => Ability } = {};
  class UIAbility {
    context = {
      getApplicationContext: () => ({ setColorMode: (mode: number) => colorModes.push(mode) }),
      resourceManager: {
        getColorSync: (id: number) => {
          assert.equal(id, 101);
          return color;
        },
      },
      eventHub: { emit: (event: string) => events.push(event) },
    };
  }
  new Function('exports', 'require', '$r', compiled)(
    exports,
    (name: string) => {
      if (name === '@kit.AbilityKit')
        return { UIAbility, ConfigurationConstant: { ColorMode: { COLOR_MODE_NOT_SET: -1 } } };
      if (name === '@kit.ArkUI') return {};
      if (name === '@kit.PerformanceAnalysisKit')
        return { hilog: { warn: () => {}, error: () => {} } };
      if (name === '../transport/SessionNotifications')
        return { captureNotificationWant: (want: object) => notifications.push(want) };
      throw new Error(`Unexpected native import: ${name}`);
    },
    (name: string) => {
      assert.equal(name, 'app.color.text_primary');
      return { id: 101 };
    },
  );
  const ability = new exports.default!();
  return {
    ability,
    events,
    colorModes,
    notifications,
    pages,
    setColor(value: number) {
      color = value;
    },
    createWindow(window: NativeWindow) {
      let loaded: ((error: { code: number }) => void) | undefined;
      ability.onWindowStageCreate({
        loadContent(page, callback) {
          pages.push(page);
          loaded = callback;
        },
        getMainWindowSync: () => window,
      });
      return () => loaded!({ code: 0 });
    },
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('Harmony cold start follows system appearance after content load and keeps system bars transparent', async () => {
  const state = createAbility(0xffe0ebe5);
  const appearances: BarAppearance[] = [];
  const want = { action: 'notification' };
  state.ability.onCreate(want);
  assert.deepEqual(state.notifications, [want]);
  assert.deepEqual(state.colorModes, [], 'color mode is not set before the window exists');
  const loaded = state.createWindow({
    async setWindowSystemBarProperties(properties) {
      appearances.push(properties);
    },
  });
  assert.deepEqual(appearances, []);
  loaded();
  await flush();
  assert.deepEqual(state.colorModes, [-1]);
  assert.deepEqual(appearances, [
    {
      statusBarColor: '#00000000',
      statusBarContentColor: '#ffe0ebe5',
      navigationBarColor: '#00000000',
      navigationBarContentColor: '#ffe0ebe5',
      enableStatusBarAnimation: false,
      enableNavigationBarAnimation: false,
    },
  ]);
});

test('Harmony system appearance changes update live bars without reloading pages or emitting connection lifecycle events', async () => {
  const state = createAbility(0xff20382d);
  const appearances: BarAppearance[] = [];
  state.createWindow({
    async setWindowSystemBarProperties(properties) {
      appearances.push(properties);
    },
  })();
  await flush();
  state.setColor(0xffe0ebe5 | 0);
  state.ability.onConfigurationUpdate({ colorMode: 0 });
  await flush();
  assert.equal(appearances.at(-1)?.statusBarContentColor, '#ffe0ebe5');
  assert.deepEqual(state.pages, ['pages/Index']);
  assert.deepEqual(state.events, []);
  state.ability.onBackground();
  state.setColor(0xff20382d);
  state.ability.onForeground();
  await flush();
  assert.equal(appearances.at(-1)?.navigationBarContentColor, '#ff20382d');
  assert.deepEqual(state.events, ['codex:background', 'codex:foreground']);
  const want = { action: 'open-thread' };
  state.ability.onNewWant(want);
  assert.deepEqual(state.notifications, [want]);
  assert.equal(state.events.at(-1), 'codex:notification');
});

test('Harmony serializes slow bar updates and coalesces rapid theme changes to the latest resource color', async () => {
  const state = createAbility(0xff20382d);
  const appearances: BarAppearance[] = [];
  const pending: (() => void)[] = [];
  state.createWindow({
    setWindowSystemBarProperties(properties) {
      appearances.push(properties);
      return new Promise<void>((resolve) => pending.push(resolve));
    },
  })();
  state.setColor(0xffe0ebe5);
  state.ability.onConfigurationUpdate({ colorMode: 0 });
  state.setColor(0xff20382d);
  state.ability.onConfigurationUpdate({ colorMode: 1 });
  state.setColor(0xffe0ebe5);
  state.ability.onConfigurationUpdate({ colorMode: 0 });
  assert.equal(appearances.length, 1, 'the old update must finish before another is submitted');
  pending.shift()!();
  await flush();
  assert.equal(appearances.length, 2);
  assert.equal(appearances[1].statusBarContentColor, '#ffe0ebe5');
  pending.shift()!();
  await flush();
  assert.equal(appearances.length, 2, 'intermediate appearances are not replayed');
});

test('Harmony ignores late destroyed-window callbacks and directs queued appearance changes to the replacement window', async () => {
  const state = createAbility(0xff20382d);
  let obsoleteCalls = 0;
  const obsoleteLoad = state.createWindow({
    async setWindowSystemBarProperties() {
      obsoleteCalls++;
    },
  });
  state.ability.onWindowStageDestroy();
  obsoleteLoad();
  assert.equal(obsoleteCalls, 0);
  assert.deepEqual(state.colorModes, []);

  let releaseOld: () => void = () => {};
  const oldUpdates: BarAppearance[] = [];
  state.createWindow({
    setWindowSystemBarProperties(properties) {
      oldUpdates.push(properties);
      return new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
    },
  })();
  state.setColor(0xffe0ebe5);
  state.ability.onConfigurationUpdate({ colorMode: 0 });
  state.ability.onWindowStageDestroy();
  const replacementUpdates: BarAppearance[] = [];
  state.createWindow({
    async setWindowSystemBarProperties(properties) {
      replacementUpdates.push(properties);
    },
  })();
  await flush();
  assert.equal(oldUpdates.length, 1);
  assert.equal(replacementUpdates.length, 1, 'a retired window cannot block its replacement');
  assert.equal(replacementUpdates[0].statusBarContentColor, '#ffe0ebe5');
  releaseOld();
  await flush();
  assert.equal(oldUpdates.length, 1);
  assert.equal(replacementUpdates.length, 1);
  state.ability.onWindowStageDestroy();
  state.ability.onConfigurationUpdate({ colorMode: 1 });
  await flush();
  assert.equal(replacementUpdates.length, 1, 'no window call after destruction');
});
