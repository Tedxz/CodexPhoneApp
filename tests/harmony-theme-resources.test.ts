import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const nativeRoot = resolve('harmony/entry/src/main');
const resourcesRoot = resolve(nativeRoot, 'resources');

interface ColorEntry {
  name: string;
  value: string;
}

function palette(mode: 'base' | 'dark'): Map<string, string> {
  const data = JSON.parse(
    readFileSync(resolve(resourcesRoot, mode, 'element/color.json'), 'utf8'),
  ) as { color: ColorEntry[] };
  const colors = new Map<string, string>();
  for (const entry of data.color) {
    assert.ok(!colors.has(entry.name), `${mode}: duplicate color ${entry.name}`);
    assert.match(entry.value, /^#(?:[\dA-Fa-f]{6}|[\dA-Fa-f]{8})$/, entry.name);
    colors.set(entry.name, entry.value);
  }
  return colors;
}

function colorValue(colors: Map<string, string>, name: string): string {
  const value = colors.get(name);
  assert.ok(value, `Missing color resource: ${name}`);
  return value;
}

function luminance(value: string): number {
  // Text pairs below are opaque surfaces. Translucent system materials still
  // need device inspection because their final color depends on the backdrop.
  assert.match(value, /^#(?:FF)?[\dA-Fa-f]{6}$/i, `Expected opaque text color: ${value}`);
  const rgb = value.slice(-6);
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(rgb.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(foreground: string, background: string): number {
  const values = [luminance(foreground), luminance(background)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

test('Harmony provides matching light and dark resources for every theme color and the launch surface', () => {
  const light = palette('base');
  const dark = palette('dark');
  assert.deepEqual([...dark.keys()].sort(), [...light.keys()].sort());

  const theme = readFileSync(resolve(nativeRoot, 'ets/components/Theme.ets'), 'utf8');
  const references = Array.from(
    theme.matchAll(/\$r\(['"]app\.color\.([\w]+)['"]\)/g),
    (hit) => hit[1],
  );
  assert.ok(references.length > 0, 'The theme must retain dynamic color resource references');
  const manifest = readFileSync(resolve(nativeRoot, 'module.json5'), 'utf8');
  const launchColor = manifest.match(/startWindowBackground:\s*['"]\$color:([\w]+)['"]/);
  assert.ok(launchColor, 'The launch window must use a color resource');
  references.push(launchColor[1]);
  for (const name of references) {
    colorValue(light, name);
    colorValue(dark, name);
  }
});

// These combinations correspond to actual text surfaces: message/list content,
// user bubbles, code/table blocks, question fields, notices and action buttons.
// Borders, shadows, disabled controls and icon-only states are not text pairs.
const textSurfaces: Record<string, string[]> = {
  text_primary: [
    'page_background',
    'card_background',
    'surface_subtle',
    'code_background',
    'accent_subtle',
    'request_field',
  ],
  text_secondary: [
    'page_background',
    'card_background',
    'surface_subtle',
    'code_background',
    'accent_subtle',
  ],
  accent: [
    'page_background',
    'card_background',
    'surface_subtle',
    'code_background',
    'accent_subtle',
  ],
  error: ['page_background', 'card_background', 'surface_subtle', 'error_background'],
  warning: ['warning_background'],
  on_primary: ['primary_background'],
  on_danger: ['danger_background'],
};

for (const mode of ['base', 'dark'] as const) {
  test(`Harmony ${mode} text and action colors remain readable on their surfaces`, () => {
    const colors = palette(mode);
    const failures: string[] = [];
    for (const [foreground, backgrounds] of Object.entries(textSurfaces)) {
      for (const background of backgrounds) {
        const ratio = contrast(colorValue(colors, foreground), colorValue(colors, background));
        if (ratio < 4.5) {
          failures.push(`${foreground} on ${background}: ${ratio.toFixed(3)}:1`);
        }
      }
    }
    assert.deepEqual(
      failures,
      [],
      `${mode} text must reach 4.5:1 contrast: ${failures.join('; ')}`,
    );
  });
}

function svgWithoutColors(svg: string): string {
  // Only replace explicit paint values. Geometry, dimensions, stroke widths,
  // opacity and non-color attributes must remain identical between variants.
  return svg
    .replace(/\b(fill|stroke|stop-color|color)=(['"])#[\dA-Fa-f]{3,8}\2/g, '$1="#COLOR"')
    .replace(/\s+/g, ' ')
    .trim();
}

test('Harmony dark icons preserve the light icons geometry and interaction artwork', () => {
  const darkMedia = resolve(resourcesRoot, 'dark/media');
  const variants = readdirSync(darkMedia).filter((name) => name.endsWith('.svg'));
  assert.ok(variants.length > 0, 'Dark foreground icons must be supplied');
  for (const name of variants) {
    const light = readFileSync(resolve(resourcesRoot, 'base/media', name), 'utf8');
    const dark = readFileSync(resolve(darkMedia, name), 'utf8');
    assert.equal(
      svgWithoutColors(dark),
      svgWithoutColors(light),
      `${name}: only colors may change`,
    );
  }
});

test('Harmony foreground icons have dark variants while white primary-action icons may be shared', () => {
  const baseMedia = resolve(resourcesRoot, 'base/media');
  const variants = new Set(readdirSync(resolve(resourcesRoot, 'dark/media')));
  for (const name of readdirSync(baseMedia).filter((entry) => entry.endsWith('.svg'))) {
    const svg = readFileSync(resolve(baseMedia, name), 'utf8');
    const paintValues = Array.from(
      svg.matchAll(/\b(?:fill|stroke|stop-color|color)=(['"])(#[\dA-Fa-f]{3,8})\1/g),
      (hit) => hit[2],
    );
    if (paintValues.some((value) => !/^#(?:FFF|FFFFFF)$/i.test(value))) {
      assert.ok(variants.has(name), `${name}: foreground artwork needs a readable dark variant`);
    }
  }
});
