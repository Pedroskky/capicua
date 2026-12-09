import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ADS_PROVIDER,
  LEVELPLAY_APP_KEY,
  LEVELPLAY_INTERSTITIAL_AD_UNIT,
  LEVELPLAY_REWARDED_AD_UNIT,
} from './config';
import { isValidLevelplayAppKey } from './adDiagnostics';

/** Credenciales de Capicúa en el panel de LevelPlay (Apps → Capicua Dominoes → Settings / Ad Units). */
const CAPICUA_APP_KEY = '2a5d0515d';
const CAPICUA_INTERSTITIAL = 've93ocjeikmos8wm';
const CAPICUA_REWARDED = '8bd7qcbnj9u2i7mo';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const plugin = require('../modules/levelplay-ads/app.plugin.js');
const appJson = JSON.parse(readFileSync(`${root}app.json`, 'utf8'));

type PluginEntry = string | [string, Record<string, unknown>];
const levelplayPlugin = (appJson.expo.plugins as PluginEntry[]).find(
  (entry) => Array.isArray(entry) && entry[0] === './modules/levelplay-ads/app.plugin.js',
) as [string, { appKey?: unknown }] | undefined;

function emptyManifest() {
  return { manifest: { $: {}, application: [{ $: { 'android:name': '.MainApplication' } }] } };
}

/** Un Ad Unit de LevelPlay: letras minúsculas y cifras (en el panel salen de 16 caracteres). */
function isValidAdUnit(adUnit: string): boolean {
  return /^[a-z0-9]{12,20}$/.test(adUnit);
}

describe('Credenciales de LevelPlay', () => {
  it('el proveedor activo de anuncios es LevelPlay', () => {
    expect(ADS_PROVIDER).toBe('levelplay');
  });

  it('el App Key es el de Capicúa y no está vacío', () => {
    expect(LEVELPLAY_APP_KEY).toBe(CAPICUA_APP_KEY);
    expect(isValidLevelplayAppKey(LEVELPLAY_APP_KEY)).toBe(true);
  });

  it('los dos ad units son los de Capicúa, válidos y distintos entre sí', () => {
    expect(LEVELPLAY_INTERSTITIAL_AD_UNIT).toBe(CAPICUA_INTERSTITIAL);
    expect(LEVELPLAY_REWARDED_AD_UNIT).toBe(CAPICUA_REWARDED);
    expect(isValidAdUnit(LEVELPLAY_INTERSTITIAL_AD_UNIT)).toBe(true);
    expect(isValidAdUnit(LEVELPLAY_REWARDED_AD_UNIT)).toBe(true);
    expect(LEVELPLAY_INTERSTITIAL_AD_UNIT).not.toBe(LEVELPLAY_REWARDED_AD_UNIT);
  });

  it('app.json registra el config plugin con el mismo App Key', () => {
    expect(levelplayPlugin).toBeDefined();
    expect(levelplayPlugin?.[1].appKey).toBe(CAPICUA_APP_KEY);
  });

  it('el config plugin lo escribe en el AndroidManifest (referencia del diagnóstico)', () => {
    const result = plugin.setLevelplayMetaData(emptyManifest(), LEVELPLAY_APP_KEY);
    const meta = result.manifest.application[0]['meta-data'] as { $: Record<string, string> }[];
    const value = (name: string) => meta.find((item) => item.$['android:name'] === name)?.$['android:value'];
    expect(value(plugin.APP_KEY_META)).toBe(CAPICUA_APP_KEY);
  });

  it('el config plugin para la compilación si el App Key falta o no vale', () => {
    for (const bad of [undefined, null, '', 'undefined', '  ', 'zz', '2a5d0515dX']) {
      expect(() => plugin.validAppKey(bad)).toThrow(/App Key/);
    }
    expect(plugin.validAppKey(` ${CAPICUA_APP_KEY} `)).toBe(CAPICUA_APP_KEY);
  });
});
