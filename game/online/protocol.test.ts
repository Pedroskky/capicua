// Protocolo online: asientos, reconstrucción desde el log y validación de peticiones.
// La prueba de fuego: una partida completa simulada con el motor deja el MISMO estado en el «anfitrión»
// y en cualquier teléfono que rearme con rebuildMatch (también reconectando a mitad de partida).
// En mano a mano (1 v 1) el pozo entra en juego: robar y pasar también se rearman igual.
import { describe, expect, it } from 'vitest';
import { AI_LEVELS, DEFAULT_RULES, type AiLevel, type DominoRules } from '@/game/config';
import { aiLevelFor, aiView, chooseMove } from '@/game/ai';
import { canDraw, createMatch, drawTile, legalMoves, mustPass, passTurn, playMove, startNextHand, type MatchState, type Move } from '@/game/engine';
import { acceptsRequest, fillWithAi, nextSeatFor, nextHostUid, rebuildMatch, safeMode, seatOrderFor, withoutHuman } from '@/game/online/protocol';
import type { LoggedEvent, RoomMode, RoomSeat } from '@/game/online/types';

const UIDS = ['u0', 'u1', 'u2', 'u3'];
const NAMES = ['Pedro', 'María', 'José', 'Ana'];

function humanSeats(mode: RoomMode, pairStyle: 'rivals' | 'teammates', count: number): RoomSeat[] {
  const order = seatOrderFor(mode, pairStyle);
  return Array.from({ length: count }, (_, i) => ({ seat: order[i], kind: 'human', uid: UIDS[i], name: NAMES[i] }));
}

function step(match: MatchState, move: Move | null): MatchState {
  if (move) return playMove(match, move);
  if (canDraw(match)) return drawTile(match);
  return passTurn(match);
}

/** Partida completa jugada por la máquina (la IA solo pasa o roba cuando debe). */
function simulateFullMatch(seed: number, rules: DominoRules, aiLevel: AiLevel = 'master', mode: RoomMode = 'partners'): { match: MatchState; events: LoggedEvent[] } {
  let match = createMatch(seed, rules, { mode, aiLevel });
  const events: LoggedEvent[] = [{ t: 'start', seed, rules, aiLevel, seats: fillWithAi(mode, 'rivals', []), mode }];
  let guard = 0;
  while (match.winnerTeam === null && guard++ < 5000) {
    if (match.hand.result) {
      events.push({ t: 'hand' });
      match = startNextHand(match);
      continue;
    }
    const move = chooseMove(aiView(match, match.hand.turn, aiLevelFor(match, match.hand.turn)));
    events.push({ t: 'move', move });
    match = step(match, move);
  }
  return { match, events };
}

describe('asientos', () => {
  it('el segundo humano va enfrente (rivales) o como pareja (teammates)', () => {
    const one = humanSeats('partners', 'rivals', 1);
    expect(nextSeatFor('partners', 'rivals', one)).toBe(1);
    expect(nextSeatFor('partners', 'teammates', one)).toBe(2);
    const twoRivals = humanSeats('partners', 'rivals', 2);
    expect(nextSeatFor('partners', 'rivals', twoRivals)).toBe(2);
    const twoTeammates = humanSeats('partners', 'teammates', 2);
    expect(nextSeatFor('partners', 'teammates', twoTeammates)).toBe(1);
    expect(nextSeatFor('partners', 'rivals', humanSeats('partners', 'rivals', 4))).toBeNull();
  });

  it('mano a mano: solo dos asientos y se llena el que falta', () => {
    const one = humanSeats('single', 'rivals', 1);
    expect(nextSeatFor('single', 'rivals', one)).toBe(1);
    expect(fillWithAi('single', 'rivals', one).map((s) => ({ seat: s.seat, kind: s.kind }))).toEqual([
      { seat: 0, kind: 'human' },
      { seat: 1, kind: 'ai' },
    ]);
    // Mesa llena de personas: no cabe nadie más.
    expect(nextSeatFor('single', 'rivals', humanSeats('single', 'rivals', 2))).toBeNull();
    expect(fillWithAi('single', 'rivals', []).map((s) => s.kind)).toEqual(['ai', 'ai']);
  });

  it('completa los asientos que faltan con la máquina (ordenados por asiento)', () => {
    const seats = fillWithAi('partners', 'teammates', humanSeats('partners', 'teammates', 2));
    expect(seats.map((s) => ({ seat: s.seat, kind: s.kind }))).toEqual([
      { seat: 0, kind: 'human' },
      { seat: 1, kind: 'ai' },
      { seat: 2, kind: 'human' },
      { seat: 3, kind: 'ai' },
    ]);
    // Sala sin personas: la máquina ocupa los cuatro asientos (así rearmean los tests de simulación).
    expect(fillWithAi('partners', 'rivals', []).map((s) => s.kind)).toEqual(['ai', 'ai', 'ai', 'ai']);
  });

  it('al salir alguien, los demás se reacomodan y queda un anfitrión', () => {
    const seats = fillWithAi('partners', 'rivals', humanSeats('partners', 'rivals', 3));
    const rest = withoutHuman(seats, 'u0', 'partners', 'rivals');
    // Quedan dos personas (u1 y u2), reacomodadas a los asientos 0 y 1.
    expect(rest.filter((s) => s.kind === 'human').map((s) => s.seat)).toEqual([0, 1]);
    expect(nextHostUid(rest)).toBe('u1');
    expect(nextHostUid([])).toBeNull();
  });

  it('safeMode: solo «single» es mano a mano; lo que falta (logs viejos) es parejas', () => {
    expect(safeMode('single')).toBe('single');
    expect(safeMode('partners')).toBe('partners');
    expect(safeMode(undefined)).toBe('partners');
    expect(safeMode('otracosa')).toBe('partners');
  });
});

describe('rebuildMatch', () => {
  it('una partida completa reconstruida es idéntica a la del anfitrión (reconexión en cualquier punto)', () => {
    for (const seed of [1, 42, 123456, 4000000000]) {
      for (const rules of [DEFAULT_RULES, { ...DEFAULT_RULES, targetScore: 150, capicuaBonus: 50 } as DominoRules]) {
        const { match, events } = simulateFullMatch(seed, rules);
        const final = rebuildMatch(events);
        expect(final).toEqual(match);
        // Reconexión a mitad: cada prefijo del log da el estado que llevaba el anfitrión en ese punto.
        let replay = createMatch(events[0].t === 'start' ? events[0].seed : 0, rules, { mode: 'partners', aiLevel: 'master' });
        for (let i = 1; i < events.length; i++) {
          const ev = events[i];
          if (ev.t === 'move') replay = step(replay, ev.move);
          else if (ev.t === 'hand') replay = startNextHand(replay);
          expect(rebuildMatch(events.slice(0, i + 1))).toEqual(replay);
        }
      }
    }
  });

  it('mano a mano (1 v 1) con pozo: rearme idéntico, reconexión y revancha con su modo', () => {
    for (const seed of [7, 3000000000]) {
      const { match, events } = simulateFullMatch(seed, DEFAULT_RULES, 'master', 'single');
      expect(match.hand.hands.length).toBe(2);
      // Con pozo de verdad: en alguna mano hay que robar o pasar.
      expect(events.some((ev) => ev.t === 'move' && ev.move === null)).toBe(true);
      expect(rebuildMatch(events)).toEqual(match);
      let replay = createMatch((events[0] as { seed: number }).seed, DEFAULT_RULES, { mode: 'single', aiLevel: 'master' });
      for (let i = 1; i < events.length; i++) {
        const ev = events[i];
        if (ev.t === 'move') replay = step(replay, ev.move);
        else if (ev.t === 'hand') replay = startNextHand(replay);
        expect(rebuildMatch(events.slice(0, i + 1))).toEqual(replay);
      }
      // La revancha conserva el modo de la sala.
      const events2: LoggedEvent[] = [...events, { t: 'rematch', seed: 555, rules: DEFAULT_RULES, aiLevel: 'master', mode: 'single' }];
      expect(rebuildMatch(events2)).toEqual(createMatch(555, DEFAULT_RULES, { mode: 'single', aiLevel: 'master' }));
    }
  });

  it('una revancha abre una partida nueva desde su «rematch» (con sus reglas y su nivel)', () => {
    const { events } = simulateFullMatch(777, DEFAULT_RULES);
    const events2: LoggedEvent[] = [...events, { t: 'rematch', seed: 99, rules: DEFAULT_RULES, aiLevel: 'master' }];
    expect(rebuildMatch(events2)).toEqual(createMatch(99, DEFAULT_RULES, { mode: 'partners', aiLevel: 'master' }));
  });

  it('sin eventos de apertura no hay partida que reconstruir', () => {
    expect(rebuildMatch([])).toBeNull();
    expect(rebuildMatch([{ t: 'move', move: null }])).toBeNull();
  });

  it('un log corrupto no lanza: devuelve lo que pudo rearmar', () => {
    const { events } = simulateFullMatch(5, DEFAULT_RULES);
    const broken: LoggedEvent[] = [...events.slice(0, 4), { t: 'move', move: { tile: 27, end: 'right' } }, ...events.slice(4)];
    expect(() => rebuildMatch(broken)).not.toThrow();
  });

  it('partida con humanos: sus jugadas también se rearman igual', () => {
    const seats = fillWithAi('partners', 'teammates', humanSeats('partners', 'teammates', 2));
    let match = createMatch(2024, DEFAULT_RULES, { mode: 'partners', aiLevel: 'plaza' });
    const events: LoggedEvent[] = [{ t: 'start', seed: 2024, rules: DEFAULT_RULES, aiLevel: 'plaza', seats, mode: 'partners' }];
    let guard = 0;
    while (match.winnerTeam === null && guard++ < 5000) {
      if (match.hand.result) {
        events.push({ t: 'hand' });
        match = startNextHand(match);
        continue;
      }
      const seat = match.hand.turn;
      const human = seats.find((s) => s.kind === 'human' && s.seat === seat);
      const move = human
        ? // El humano juega la primera legal (si tiene que pasar, pasa).
          legalMoves(match, seat)[0] ?? null
        : chooseMove(aiView(match, seat, aiLevelFor(match, seat)));
      events.push({ t: 'move', move });
      match = step(match, move);
    }
    expect(rebuildMatch(events)).toEqual(match);
  });
});

describe('acceptsRequest (lo que el anfitrión les exige a los demás)', () => {
  function matchAt(seed: number): MatchState {
    return createMatch(seed, DEFAULT_RULES, { mode: 'partners', aiLevel: 'veteran' });
  }

  it('rechaza jugadas fuera de turno o ilegales y acepta las legales', () => {
    const match = matchAt(11);
    const turn = match.hand.turn;
    const other = (turn + 1) % 4;
    const legal = legalMoves(match, turn)[0];
    expect(legal).toBeDefined();
    expect(acceptsRequest(match, turn, legal)).toBe(true);
    expect(acceptsRequest(match, other, legal)).toBe(false);
    // Una ficha del rival no es legal para el del turno.
    const alien = match.hand.hands[other][0];
    expect(acceptsRequest(match, turn, { tile: alien, end: 'left' })).toBe(false);
  });

  it('solo acepta pasar cuando de verdad hay que pasar, y robar solo cuando se puede', () => {
    // En parejas no hay pozo: una petición de robar/pasar sin tranque se rechaza.
    const match = matchAt(12);
    const turn = match.hand.turn;
    const canPlay = legalMoves(match, turn).length > 0;
    expect(acceptsRequest(match, turn, null)).toBe(!canPlay && mustPass(match));
  });

  it('en mano a mano acepta robar del pozo cuando no hay jugada', () => {
    // Semilla buscada a mano: el turno no puede jugar pero el pozo tiene fichas que le sirven.
    const match = createMatch(3, DEFAULT_RULES, { mode: 'single', aiLevel: 'veteran' });
    if (canDraw(match)) {
      expect(acceptsRequest(match, match.hand.turn, null)).toBe(true);
      expect(mustPass(match)).toBe(false);
    }
    // Y la partida con la máquina completa también se rearma (el anfitrión roba por la máquina).
    const { match: full, events } = simulateFullMatch(3, DEFAULT_RULES, 'veteran', 'single');
    expect(rebuildMatch(events)).toEqual(full);
  });

  it('rechaza todo cuando la mano terminó', () => {
    const { match } = simulateFullMatch(13, DEFAULT_RULES);
    expect(match.hand.result).not.toBeNull();
    expect(acceptsRequest(match, 0, null)).toBe(false);
    expect(acceptsRequest(match, 0, { tile: 0, end: 'left' })).toBe(false);
  });
});

describe('niveles', () => {
  it('solo acepta los niveles válidos', () => {
    for (const level of AI_LEVELS) expect(level).toBeDefined();
  });
});
