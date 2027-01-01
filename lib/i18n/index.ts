import { getLocales } from 'expo-localization';
import { resolveLanguage } from '@/game/language';
import type { LanguagePreference } from '@/lib/settings';
import { en } from './en';
import { es, type TranslationKey } from './es';

function detectDeviceLanguage(): string | undefined {
  try {
    return getLocales()[0]?.languageCode ?? undefined;
  } catch {
    return undefined;
  }
}

const deviceLanguage = detectDeviceLanguage();
let preference: LanguagePreference = 'auto';

export function setLanguagePreference(value: LanguagePreference): void {
  preference = value;
}

function activeDictionary() {
  return resolveLanguage(preference, deviceLanguage) === 'en' ? en : es;
}

export function t(key: TranslationKey, params?: Record<string, string | number>): string {
  const template = activeDictionary()[key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
}

type Mode = 'partners' | 'single' | 'hotseat';

/** Nombre de cada asiento. Parejas: 0 = tú, 1 = Rafa, 2 = Carmen, 3 = Luis. Mano a mano: tú y Rafa. Dos en el teléfono: Jugador 1 y 2. */
export function playerName(seat: number, mode: Mode = 'partners', rivalId?: string | null): string {
  // En el torneo, los rivales son los dos de la pareja del barrio.
  if (rivalId && mode === 'partners' && (seat === 1 || seat === 3)) return t(`rival.${rivalId}.${seat === 1 ? 'a' : 'b'}` as TranslationKey);
  if (mode === 'hotseat') return t(seat === 0 ? 'players.player1' : 'players.player2');
  const keys: TranslationKey[] = ['players.you', 'players.right', 'players.partner', 'players.left'];
  return t(keys[seat] ?? 'players.you');
}

/** Nombre de cada equipo («Nosotros/Ellos» en parejas; en mano a mano, el de cada jugador). */
export function teamName(team: number, mode: Mode = 'partners', rivalId?: string | null): string {
  if (mode === 'partners') return team === 1 && rivalId ? rivalName(rivalId) : t(team === 0 ? 'team.us' : 'team.them');
  if (mode === 'single') return team === 0 ? t('team.you') : playerName(1, mode);
  return playerName(team, mode);
}

export function rivalName(id: string): string {
  return t(`rival.${id}` as TranslationKey);
}

/** Nombre de un asiento con nombres online (lo que llega de la sala manda sobre el nombre fijo del asiento). */
export function seatLabel(seat: number, mode: Mode, seatNames: readonly string[] | null | undefined, rivalId?: string | null): string {
  return seatNames?.[seat] || playerName(seat, mode, rivalId);
}

/** Etiqueta de equipo con nombres online: en mano a mano, tú y el nombre real del rival (no el de la máquina). */
export function teamLabel(team: 0 | 1, mode: Mode, seatNames: readonly string[] | null | undefined, rivalId?: string | null): string {
  // Mano a mano online: cada lado del marcador muestra el nombre real de su asiento (el tuyo sale «Tú/You»
  // por seatNames), sin importar si entraste como anfitrión o como invitado. Antes el lado izquierdo decía
  // siempre «You»: si entrabas de invitado (asiento 1) el marcador quedaba «You 0 · You 0» y con las
  // puntuaciones cruzadas.
  if (seatNames && mode === 'single') return seatNames[team] || (team === 0 ? t('team.you') : t('online.defaultName'));
  return teamName(team, mode, rivalId);
}

export function levelName(level: 'beginner' | 'plaza' | 'veteran' | 'master', short = false): string {
  return t(`level.${level}${short ? 'Short' : ''}` as TranslationKey);
}

export type { TranslationKey };
