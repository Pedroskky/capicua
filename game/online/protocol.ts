// Protocolo del online (lógica pura, sin React y sin red): asientos, reconstrucción del estado desde el
// log de eventos y validación de las peticiones que recibe el anfitrión. Todo lo que aquí se calcula se
// calcula igual en los cuatro teléfonos: el motor es determinista con la semilla, así que basta
// sincronizar la semilla y la lista de jugadas.
import { DEFAULT_RULES, type AiLevel, type DominoRules } from '@/game/config';
import {
  canDraw,
  createMatch,
  drawTile,
  isLegal,
  mustPass,
  passTurn,
  playMove,
  startNextHand,
  type MatchState,
  type Move,
} from '@/game/engine';
import type { LoggedEvent, PairStyle, RoomMode, RoomSeat } from '@/game/online/types';

/** Orden en que se sientan los humanos según el estilo de parejas (los que falten van a la máquina). */
export const SEAT_ORDER: Record<PairStyle, number[]> = {
  // El segundo humano, enfrente del anfitrión (rivales de siempre).
  rivals: [0, 1, 2, 3],
  // El segundo humano, como pareja del anfitrión (asiento 2).
  teammates: [0, 2, 1, 3],
};

/** Mano a mano: solo dos asientos, cada uno es su propio equipo y hay pozo para robar. */
export const SINGLE_SEAT_ORDER = [0, 1];

/** Cuántas personas caben en la mesa según el modo. */
export function roomCapacity(mode: RoomMode): number {
  return mode === 'single' ? 2 : 4;
}

/** El orden de asientos de una mesa: dos puestos en mano a mano, cuatro en parejas. */
export function seatOrderFor(mode: RoomMode, pairStyle: PairStyle): number[] {
  return mode === 'single' ? SINGLE_SEAT_ORDER : SEAT_ORDER[pairStyle];
}

/** El modo que llega por la red o del log viejo: solo «single» es mano a mano; lo que falta es parejas. */
export function safeMode(raw: unknown): RoomMode {
  return raw === 'single' ? 'single' : 'partners';
}

export function playersOf(seats: readonly RoomSeat[]): number {
  return seats.filter((s) => s.kind === 'human').length;
}

/** Primer asiento libre para el siguiente humano (null si la mesa está llena de personas). */
export function nextSeatFor(mode: RoomMode, pairStyle: PairStyle, seats: readonly RoomSeat[]): number | null {
  const taken = new Set(seats.filter((s) => s.kind === 'human').map((s) => s.seat));
  for (const seat of seatOrderFor(mode, pairStyle)) {
    if (!taken.has(seat)) return seat;
  }
  return null;
}

/** Completa los asientos que quedan con la máquina (mismo orden que nextSeatFor). */
export function fillWithAi(mode: RoomMode, pairStyle: PairStyle, seats: readonly RoomSeat[]): RoomSeat[] {
  const order = seatOrderFor(mode, pairStyle);
  const out: RoomSeat[] = seats.filter((s) => s.kind === 'human') as RoomSeat[];
  const firstFree = order.find((seat) => !out.some((s) => s.seat === seat));
  if (firstFree !== undefined) {
    for (const seat of order.slice(order.indexOf(firstFree))) {
      if (!out.some((s) => s.seat === seat)) out.push({ seat, kind: 'ai' });
    }
  }
  return out.sort((a, b) => a.seat - b.seat);
}

/** Quita a un humano de la sala y reordena los asientos según el modo (para cuando alguien sale). */
export function withoutHuman(seats: readonly RoomSeat[], uid: string, mode: RoomMode, pairStyle: PairStyle): RoomSeat[] {
  const rest = seats.filter((s) => !(s.kind === 'human' && s.uid === uid));
  const humans = rest.filter((s) => s.kind === 'human') as RoomSeat[];
  const order = seatOrderFor(mode, pairStyle);
  return humans
    .map((s, i) => ({ ...(s as RoomSeat), seat: order[i] }))
    .sort((a, b) => a.seat - b.seat);
}

/** El anfitrión humano que sigue (el de menor asiento), o null si no queda ninguno. */
export function nextHostUid(seats: readonly RoomSeat[]): string | null {
  const humans = seats
    .filter((s): s is RoomSeat & { kind: 'human'; uid: string } => s.kind === 'human')
    .sort((a, b) => a.seat - b.seat);
  return humans[0]?.uid ?? null;
}

/** Índice del último «start» o «rematch» (la partida actual empieza ahí). */
function lastStartIndex(events: readonly LoggedEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].t === 'start' || events[i].t === 'rematch') return i;
  }
  return -1;
}

function applyMove(match: MatchState, move: Move | null): MatchState {
  if (move) return playMove(match, move);
  if (canDraw(match)) return drawTile(match);
  return passTurn(match);
}

/** La partida de los eventos logueados, jugada con el motor (para reconectar o para resincronizar). */
export function rebuildMatch(events: readonly LoggedEvent[]): MatchState | null {
  const start = lastStartIndex(events);
  if (start < 0) return null;
  const open = events[start];
  if (open.t === 'start' || open.t === 'rematch') {
    const rules = safeRules(open.rules, DEFAULT_RULES);
    const aiLevel = safeAiLevel(open.aiLevel, 'veteran');
    // Los logs viejos no traen modo: eran de parejas. Los nuevos traen el modo de la sala.
    let match = createMatch(safeSeed(open.seed) ?? 0, rules, { mode: safeMode(open.mode), aiLevel });
    for (let i = start + 1; i < events.length; i++) {
      const ev = events[i];
      try {
        if (ev.t === 'move') match = applyMove(match, ev.move);
        else if (ev.t === 'hand' && match.hand.result && match.winnerTeam === null) match = startNextHand(match);
      } catch {
        // Un log corrupto no debe romper la app: se devuelve lo reconstruido hasta ahora.
        return match;
      }
    }
    return match;
  }
  return null;
}

/** La partida está lista para la siguiente mano o ya se ganó (para saber quién manda el «hand»). */
export function awaitingHand(match: MatchState): boolean {
  return match.hand.result !== null && match.winnerTeam === null;
}

/** ¿Puede el anfitrión aceptar esta petición del jugador `seat`? */
export function acceptsRequest(match: MatchState, seat: number, move: Move | null): boolean {
  if (match.hand.result !== null || match.winnerTeam !== null) return false;
  if (match.hand.turn !== seat) return false;
  if (move) return isLegal(match, seat, move);
  return canDraw(match) || mustPass(match);
}

/** Nivel de la máquina de la sala (defensivo: solo los niveles válidos). */
export function safeAiLevel(level: unknown, fallback: AiLevel): AiLevel {
  return level === 'beginner' || level === 'plaza' || level === 'veteran' || level === 'master' ? level : fallback;
}

/** Reglas defensivas para lo que llega de la red (lo que falta, con el valor por defecto). */
export function safeRules(raw: unknown, fallback: DominoRules): DominoRules {
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<DominoRules>;
  const num = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && v >= min && v <= max ? v : d);
  const flag = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  return {
    handSize: num(r.handSize, fallback.handSize, 1, 14),
    targetScore: num(r.targetScore, fallback.targetScore, 1, 10000),
    capicuaBonus: num(r.capicuaBonus, fallback.capicuaBonus, 0, 100),
    capicuaNeedsDifferentEnds: flag(r.capicuaNeedsDifferentEnds, fallback.capicuaNeedsDifferentEnds),
    firstHandOpensWithDoubleSix: flag(r.firstHandOpensWithDoubleSix, fallback.firstHandOpensWithDoubleSix),
    nextStarter: r.nextStarter === 'handWinner' ? 'handWinner' : 'nextPlayer',
    dominoCounts: r.dominoCounts === 'opponents' ? 'opponents' : 'all',
    tranqueCompare: r.tranqueCompare === 'player' ? 'player' : 'team',
    tranqueCounts: r.tranqueCounts === 'opponents' ? 'opponents' : 'all',
    tranqueTie: r.tranqueTie === 'blocker' ? 'blocker' : 'none',
    zapatero: flag(r.zapatero, fallback.zapatero),
  };
}

/** Normaliza una semilla recibida por la red (el motor la usa sin signo). */
export function safeSeed(seed: unknown): number | null {
  return typeof seed === 'number' && Number.isFinite(seed) ? seed >>> 0 : null;
}
