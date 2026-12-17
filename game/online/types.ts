// Tipos del multijugador online (por turnos, sin servidor propio: sala en Supabase + Realtime).
// La sala vive en una fila de Postgres (`rooms`); las jugadas viajan por un canal Realtime y quedan
// guardadas en la fila (`events`) para reconectar y para que cualquier jugador rearme el estado con
// el motor (que es determinista con la semilla).
import type { AiLevel, DominoRules } from '@/game/config';
import type { Move } from '@/game/engine';

/** Con quién se sienta el segundo humano: enfrente (rivales) o como tu pareja (teammates). */
export type PairStyle = 'rivals' | 'teammates';
/** Modo de la sala: parejas (4 asientos, 0 y 2 contra 1 y 3) o mano a mano (2 asientos, con pozo). */
export type RoomMode = 'partners' | 'single';
export type RoomVisibility = 'public' | 'private';
export type RoomStatus = 'waiting' | 'playing' | 'finished';

/** Un asiento de la sala: una persona (uid anónimo de Supabase) o la máquina. */
export interface HumanSeat {
  seat: number;
  kind: 'human';
  uid: string;
  name: string;
}
export interface AiSeat {
  seat: number;
  kind: 'ai';
}
export type RoomSeat = HumanSeat | AiSeat;

/** La fila `rooms` de Supabase, normalizada para la app. */
export interface RoomInfo {
  id: string;
  /** Código corto para invitar (5 caracteres). */
  code: string;
  visibility: RoomVisibility;
  status: RoomStatus;
  /** Parejas o mano a mano: fija cuántos asientos tiene la mesa y si se roba del pozo. */
  mode: RoomMode;
  pairStyle: PairStyle;
  aiLevel: AiLevel;
  rules: DominoRules;
  hostUid: string;
  seats: RoomSeat[];
  /** Índice del último evento guardado (events.length − 1). Con este se evita aplicar dos veces. */
  version: number;
}

/** Lo que viaja por el canal de la sala y queda en el log (`rooms.events`). */
export type RoomEvent =
  /** El anfitrión abre la partida: semilla, reglas y asientos definitivos. */
  | { t: 'start'; seed: number; rules: DominoRules; aiLevel: AiLevel; seats: RoomSeat[]; mode?: RoomMode }
  /** Jugada del turno (move null = robar si se puede, si no pasar). */
  | { t: 'move'; move: Move | null }
  /** Pasar a la siguiente mano (tras el resumen). */
  | { t: 'hand' }
  /** Nueva partida en la misma sala (revancha) con otra semilla. Lleva reglas y nivel: no depende de eventos anteriores. */
  | { t: 'rematch'; seed: number; rules: DominoRules; aiLevel: AiLevel; mode?: RoomMode }
  /** Migración de anfitrión (el anterior se cayó o salió). */
  | { t: 'host'; hostUid: string };

/** Evento tal y como se guarda en `rooms.events`: el índice del arreglo es la secuencia. */
export type LoggedEvent = RoomEvent;

/** Petición de un cliente al anfitrión (solo por broadcast, no se guarda en el log). */
export type MoveRequest = { t: 'req'; move: Move | null };
