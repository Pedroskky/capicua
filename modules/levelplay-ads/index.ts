import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

type EventSubscription = { remove: () => void };

type AdEvent = { key: string };
type FailedEvent = { key: string; message?: string };
type ClosedEvent = { key: string; displayed: boolean };

type LevelplayAdsEvents = {
  onAdLoaded: (event: AdEvent) => void;
  onAdFailed: (event: FailedEvent) => void;
  onAdClosed: (event: ClosedEvent) => void;
  onRewardEarned: (event: AdEvent) => void;
};

interface LevelplayAdsNative {
  setConsent(personalized: boolean): Promise<void>;
  init(appKey: string, testMode: boolean): Promise<boolean>;
  load(key: string, rewarded: boolean, adUnitId: string): Promise<void>;
  isReady(key: string): boolean;
  show(key: string): Promise<boolean>;
  launchTestSuite?(): void;
  getDiagnostics?(): Partial<LevelplayDiagnostics>;
  addListener<E extends keyof LevelplayAdsEvents>(event: E, listener: LevelplayAdsEvents[E]): EventSubscription;
}

/**
 * El módulo nativo solo existe en las builds de Android hechas con EAS o GitHub Actions (no en Expo Go
 * ni en web). Si no está, todas las funciones dicen «no disponible» y el juego sigue sin anuncios.
 */
const native: LevelplayAdsNative | null =
  Platform.OS === 'android' ? requireOptionalNativeModule<LevelplayAdsNative>('LevelplayAds') : null;

/** Lo que sabe el módulo nativo del SDK (Ajustes → Desarrollo → «Diagnóstico de anuncios»). */
export type LevelplayDiagnostics = {
  /** App Key escrito en el AndroidManifest por app.plugin.js (copia de referencia del config plugin). */
  manifestAppId: string | null;
  /** App Key que recibió init desde JavaScript. */
  initAppId: string | null;
  initialized: boolean;
  testMode: boolean | null;
  initError: string | null;
  lastAdKey: string | null;
  lastAdResult: 'loaded' | 'failed' | null;
  lastAdMessage: string | null;
};

const EMPTY_DIAGNOSTICS: LevelplayDiagnostics = {
  manifestAppId: null,
  initAppId: null,
  initialized: false,
  testMode: null,
  initError: null,
  lastAdKey: null,
  lastAdResult: null,
  lastAdMessage: null,
};

const INIT_TIMEOUT_MS = 8000;
const REWARD_GRACE_MS = 300;

export function isLevelplayAvailable(): boolean {
  return native !== null;
}

/** GDPR: anuncios personalizados sí/no. Llamar antes de initLevelplay y cada vez que cambie.
 *  En el módulo nativo es asíncrono y corre en la cola MAIN (paridad con Templo Salvaje): nunca
 *  se ejecuta código del SDK de anuncios en el hilo de JavaScript. */
export function setConsent(personalized: boolean): void {
  try {
    void native?.setConsent(personalized)?.catch(() => undefined);
  } catch {
    // Sin anuncios.
  }
}

/** Inicia el SDK con el App Key. Sin respuesta en INIT_TIMEOUT_MS se sigue igualmente (los anuncios fallarán al cargar). */
export async function initLevelplay(appKey: string, testMode: boolean): Promise<boolean> {
  if (!native) return false;
  try {
    const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(true), INIT_TIMEOUT_MS));
    return await Promise.race([native.init(appKey, testMode), timeout]);
  } catch {
    return false;
  }
}

/** Diagnóstico del SDK. Sin módulo nativo (web, Expo Go) todo sale vacío. */
export function getLevelplayDiagnostics(): LevelplayDiagnostics {
  try {
    return { ...EMPTY_DIAGNOSTICS, ...(native?.getDiagnostics?.() ?? {}) };
  } catch {
    return EMPTY_DIAGNOSTICS;
  }
}

function load(key: string, rewarded: boolean, adUnitId: string): void {
  native?.load(key, rewarded, adUnitId).catch(() => undefined);
}

/** Cada formato usa su Ad Unit ID del panel de LevelPlay (Setup › Ad Units). */
export function loadInterstitial(key = 'interstitial', adUnitId: string): void {
  load(key, false, adUnitId);
}

export function loadRewarded(key = 'rewarded', adUnitId: string): void {
  load(key, true, adUnitId);
}

export function isAdReady(key: string): boolean {
  try {
    return native?.isReady(key) ?? false;
  } catch {
    return false;
  }
}

/** Avisa cuando un anuncio de ese hueco termina de cargar o falla (para enseñar u ocultar botones). */
export function onAdStateChange(listener: (key: string) => void): () => void {
  if (!native) return () => undefined;
  const subs = [
    native.addListener('onAdLoaded', (e) => listener(e.key)),
    native.addListener('onAdFailed', (e) => listener(e.key)),
  ];
  return () => subs.forEach((sub) => sub.remove());
}

/** Espera al cierre del anuncio del hueco `key`. `cancel` quita los avisos si al final no se enseñó. */
function waitClosed(key: string): { done: Promise<boolean>; cancel: () => void } {
  if (!native) return { done: Promise.resolve(false), cancel: () => undefined };
  let earned = false;
  let subs: EventSubscription[] = [];
  const cancel = () => {
    subs.forEach((sub) => sub.remove());
    subs = [];
  };
  const done = new Promise<boolean>((resolve) => {
    subs = [
      native.addListener('onRewardEarned', (e) => {
        if (e.key === key) earned = true;
      }),
      native.addListener('onAdClosed', (e) => {
        if (e.key !== key) return;
        // El aviso de recompensa puede llegar justo antes del cierre: se espera un instante.
        setTimeout(() => {
          cancel();
          resolve(earned);
        }, REWARD_GRACE_MS);
      }),
    ];
  });
  return { done, cancel };
}

/** Enseña el intersticial. Termina cuando se cierra; false si no había anuncio listo. */
export async function showInterstitial(key = 'interstitial'): Promise<boolean> {
  if (!native || !isAdReady(key)) return false;
  const closed = waitClosed(key);
  const shown = await native.show(key).catch(() => false);
  if (!shown) {
    closed.cancel();
    return false;
  }
  await closed.done;
  return true;
}

/**
 * Enseña el vídeo con recompensa. Devuelve true solo si el SDK confirmó la recompensa (onAdRewarded).
 * Si no había anuncio o falla, devuelve false.
 */
export async function showRewarded(key = 'rewarded'): Promise<boolean> {
  if (!native || !isAdReady(key)) return false;
  const closed = waitClosed(key);
  const shown = await native.show(key).catch(() => false);
  if (!shown) {
    closed.cancel();
    return false;
  }
  return closed.done;
}

/** Test Suite del SDK: comprueba la integración en el propio teléfono (para depurar). */
export function launchLevelplayTestSuite(): void {
  try {
    native?.launchTestSuite?.();
  } catch {
    // Sin módulo nativo no hay Test Suite.
  }
}
