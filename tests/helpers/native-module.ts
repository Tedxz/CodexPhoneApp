import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';

const NATIVE_ROOT = resolve('harmony/entry/src/main/ets');

export interface NativeModuleOptions {
  /** Additional module stubs keyed by module specifier (e.g., '@kit.AssetStoreKit'). */
  stubs?: Record<string, unknown>;
  /** Extra global bindings exposed to evaluated ArkTS modules (e.g., Observed). */
  globals?: Record<string, unknown>;
}

/** Transpile and evaluate HarmonyOS ArkTS logic modules inside Node tests. */
export function loadNativeModule<T>(entry: string, options: NativeModuleOptions = {}): T {
  const stubs = options.stubs ?? {};
  const globals = options.globals ?? {};
  const globalNames = Object.keys(globals);
  const globalValues = globalNames.map((name) => globals[name]);
  const cache = new Map<string, object>();

  function load(filename: string): object {
    const existing = cache.get(filename);
    if (existing) return existing;
    const exports: Record<string, unknown> = {};
    cache.set(filename, exports);
    const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const fn = new Function('exports', 'require', ...globalNames, compiled);
    fn(
      exports,
      (name: string) => {
        if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
        return load(resolve(dirname(filename), `${name}.ets`));
      },
      ...globalValues,
    );
    return exports;
  }

  return load(resolve(NATIVE_ROOT, `${entry}.ets`)) as T;
}
