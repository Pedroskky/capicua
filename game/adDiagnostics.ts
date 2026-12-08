/** Hueco de anuncio que se puede probar desde Ajustes → Desarrollo. */
export type AdTestSlot = 'interstitial' | 'rewarded';

/** Proveedor de anuncios activo en game/config.ts. */
export type AdsProviderId = 'startio' | 'levelplay';

/** Lo que enseña «Diagnóstico de anuncios» (solo en los APK de prueba). */
export type AdDiagnostics = {
  /** Proveedor del que viene este diagnóstico (si falta, se asume Start.io). */
  provider?: AdsProviderId;
  /** El SDK está en esta build (false en web y Expo Go). */
  supported: boolean;
  /** Identificador de este juego: App Key de LevelPlay o App ID de Start.io (game/config.ts). */
  expectedAppId: string;
  /** Identificador en el AndroidManifest (lo escriben los config plugins de los módulos de anuncios). */
  manifestAppId: string | null;
  /** Identificador con el que se inició el SDK desde JavaScript. */
  initAppId: string | null;
  initialized: boolean;
  testMode: boolean | null;
  initError: string | null;
  lastAdKey: string | null;
  lastAdResult: 'loaded' | 'failed' | null;
  lastAdMessage: string | null;
};

export type AppIdProblem = 'expected' | 'manifest' | 'init';

/** Un App ID de Start.io válido: solo cifras, nunca vacío ni «undefined». */
export function isValidStartioAppId(appId: string | null | undefined): appId is string {
  return typeof appId === 'string' && /^\d{6,12}$/.test(appId);
}

/** Un App Key de LevelPlay válido: 8-10 caracteres hexadecimales (p. ej. «29d02ef85»). */
export function isValidLevelplayAppKey(appKey: string | null | undefined): appKey is string {
  return typeof appKey === 'string' && /^[0-9a-fA-F]{8,10}$/.test(appKey);
}

function isValidAdIdentifier(provider: AdsProviderId, value: string | null | undefined): boolean {
  return provider === 'levelplay' ? isValidLevelplayAppKey(value) : isValidStartioAppId(value);
}

/** ¿El SDK usa el identificador de este juego, en el manifiesto y en la inicialización? */
export function appIdProblems(diag: AdDiagnostics, expected: string = diag.expectedAppId): AppIdProblem[] {
  const provider = diag.provider ?? 'startio';
  const problems: AppIdProblem[] = [];
  if (!isValidAdIdentifier(provider, expected)) problems.push('expected');
  if (!diag.supported) return problems;
  if (diag.manifestAppId !== expected) problems.push('manifest');
  if (diag.initAppId !== null && diag.initAppId !== expected) problems.push('init');
  return problems;
}
