import {
  getLevelplayDiagnostics,
  initLevelplay,
  isAdReady,
  isLevelplayAvailable,
  loadInterstitial,
  loadRewarded,
  onAdStateChange,
  setConsent,
  showInterstitial,
  showRewarded,
} from '@/modules/levelplay-ads';
import {
  ADS_RETRY_SECONDS,
  LEVELPLAY_APP_KEY,
  LEVELPLAY_INTERSTITIAL_AD_UNIT,
  LEVELPLAY_REWARDED_AD_UNIT,
} from '@/game/config';
import type { AdsBackend, RewardedKind } from './types';

const INTERSTITIAL = 'interstitial';
/** Un solo vídeo con recompensa precargado para todos los usos (pista, duplicar monedas, repetir torneo). */
const REWARDED = 'rewarded';

let started = false;
const listeners = new Set<() => void>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

/** Ad Unit ID que corresponde a cada hueco (panel de LevelPlay → Setup → Ad Units). */
function adUnitId(key: string): string {
  return key === INTERSTITIAL ? LEVELPLAY_INTERSTITIAL_AD_UNIT : LEVELPLAY_REWARDED_AD_UNIT;
}

function load(key: string): void {
  if (key === INTERSTITIAL) loadInterstitial(key, adUnitId(key));
  else loadRewarded(key, adUnitId(key));
}

/** Sin conexión o sin anuncio disponible: se reintenta más tarde, sin molestar al juego. */
function scheduleRetry(key: string): void {
  if (retryTimers.has(key)) return;
  retryTimers.set(
    key,
    setTimeout(() => {
      retryTimers.delete(key);
      load(key);
    }, ADS_RETRY_SECONDS * 1000),
  );
}

export const levelplayBackend: AdsBackend = {
  available: isLevelplayAvailable,

  async init(personalized, testMode) {
    if (!isLevelplayAvailable()) return false;
    // El consentimiento va antes de iniciar el SDK.
    setConsent(personalized);
    if (started) return true;
    started = true;
    const ok = await initLevelplay(LEVELPLAY_APP_KEY, testMode);
    onAdStateChange((key) => {
      if (!isAdReady(key)) scheduleRetry(key);
      notify();
    });
    load(INTERSTITIAL);
    load(REWARDED);
    return ok;
  },

  setConsent,

  isRewardedReady: (_kind: RewardedKind) => isAdReady(REWARDED),
  isInterstitialReady: () => isAdReady(INTERSTITIAL),

  async showRewarded(_kind) {
    const earned = await showRewarded(REWARDED);
    load(REWARDED);
    notify();
    return earned;
  },

  async showInterstitial() {
    const shown = await showInterstitial(INTERSTITIAL);
    load(INTERSTITIAL);
    return shown;
  },

  diagnostics: getLevelplayDiagnostics,

  load: (slot) => load(slot === 'interstitial' ? INTERSTITIAL : REWARDED),

  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
