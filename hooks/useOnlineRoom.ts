// Motor del multijugador online en la app (un solo hook para toda la sala, lo monta OnlineProvider).
// La sala vive en una fila de Postgres (`rooms.events` es el log autoritativo). El anfitrión es la
// autoridad: aplica las jugadas con el motor, las guarda con append_event y las retransmite por el canal;
// los demás rearmean la partida con el motor desde la semilla y el log (misma matemática, cero servidor).
// Tres caminos convergen en applyEvent: la fila por postgres_changes, el broadcast (latencia baja) y la
// carga inicial al reconectar. Todo es idempotente por el índice del log.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { DEFAULT_RULES, ONLINE, type AiLevel, type DominoRules } from '@/game/config';
import { canDraw, canPlay, createMatch, drawTile, legalMoves, passTurn, playMove, startNextHand, type MatchState, type Move } from '@/game/engine';
import {
  acceptsRequest,
  fillWithAi,
  nextHostUid,
  rebuildMatch,
  safeAiLevel,
  safeMode,
  safeRules,
  safeSeed,
  withoutHuman,
} from '@/game/online/protocol';
import type { HumanSeat, LoggedEvent, PairStyle, RoomInfo, RoomMode, RoomSeat, RoomVisibility } from '@/game/online/types';
import { supabaseClient } from '@/lib/supabase';
import type { TranslationKey } from '@/lib/i18n';

/** Semilla nueva para la mano de los cuatro (misma idea que la de las partidas contra la máquina). */
export function onlineSeed(): number {
  return (Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0;
}

/** Cuando una mesa de mano a mano se llena de personas, el anfitrión reparte enseguida. */
const FULL_ROOM_START_MS = 1200;

export type OnlinePhase = 'idle' | 'connecting' | 'waiting' | 'playing';

export interface RemoteCall {
  /** Índice del log (para no repetir el bocadillo). */
  seq: number;
  seat: number;
  kind: 'pass' | 'draw';
}

export interface OnlineApi {
  enabled: boolean;
  phase: OnlinePhase;
  room: RoomInfo | null;
  uid: string | null;
  mySeat: number | null;
  isHost: boolean;
  match: MatchState | null;
  /** Uids de la sala conectados ahora (presence). */
  connectedUids: string[];
  /** Último pase o robo ajeno que llegó por la red (para el bocadillo «¡Paso!»). */
  remoteCall: RemoteCall | null;
  /** Mi petición de jugada está en camino (cliente esperando el eco del anfitrión). */
  awaitingReply: boolean;
  errorKey: TranslationKey | null;
  noticeKey: TranslationKey | null;
  /** Fecha en que la partida rápida arranca sola (solo anfitrión) o null. */
  autoStartAt: number | null;
  quickMatch(mode: RoomMode, pairStyle: PairStyle, rules: DominoRules, aiLevel: AiLevel, name: string): Promise<void>;
  createRoom(visibility: RoomVisibility, mode: RoomMode, pairStyle: PairStyle, rules: DominoRules, aiLevel: AiLevel, name: string): Promise<void>;
  joinByCode(code: string, name: string): Promise<void>;
  /** El anfitrión reparte y arranca (rellena los asientos vacíos con la máquina). */
  startMatch(): Promise<void>;
  sendMove(move: Move | null): void;
  sendNextHand(): void;
  rematch(): Promise<void>;
  /** Cambia el estilo de parejas mientras la sala espera (solo el anfitrión, solo en parejas). */
  setPairStyle(pairStyle: PairStyle): Promise<void>;
  leave(): Promise<void>;
  dismissError(): void;
}

type BroadcastPayload =
  | { t: 'ev'; idx: number; ev: LoggedEvent }
  | { t: 'req'; uid: string; idx?: number; move: Move | null }
  | { t: 'nack'; uid: string; idx?: number }
  | { t: 'bye'; uid: string };

/** Los thenables de supabase-js no siempre son Promise: engullo sus fallos sin unhandled rejection. */
function forget(p: PromiseLike<unknown>): void {
  p.then(
    () => undefined,
    () => undefined,
  );
}

interface RoomRow {
  id: string;
  code: string;
  visibility: string;
  status: string;
  mode: string;
  pair_style: string;
  ai_level: string;
  rules: unknown;
  seats: unknown;
  host_uid: string;
  version: number;
  events: unknown;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parseSeat(raw: unknown): RoomSeat | null {
  if (!isObj(raw)) return null;
  if (raw.kind === 'ai' && typeof raw.seat === 'number' && raw.seat >= 0 && raw.seat <= 3) return { seat: raw.seat, kind: 'ai' };
  if (raw.kind === 'human' && typeof raw.seat === 'number' && typeof raw.uid === 'string' && typeof raw.name === 'string') {
    if (raw.seat < 0 || raw.seat > 3) return null;
    return { seat: raw.seat, kind: 'human', uid: raw.uid, name: raw.name.slice(0, 16) };
  }
  return null;
}

function parseSeats(raw: unknown): RoomSeat[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(parseSeat).filter((s): s is RoomSeat => s !== null);
}

/** La fila de Supabase, normalizada y a prueba de red rota. */
function normalizeRoom(row: RoomRow): RoomInfo | null {
  if (!isObj(row) || typeof row.id !== 'string' || typeof row.code !== 'string' || typeof row.host_uid !== 'string') return null;
  return {
    id: row.id,
    code: row.code,
    visibility: row.visibility === 'private' ? 'private' : 'public',
    status: row.status === 'playing' ? 'playing' : row.status === 'finished' ? 'finished' : 'waiting',
    mode: safeMode(row.mode),
    pairStyle: row.pair_style === 'teammates' ? 'teammates' : 'rivals',
    aiLevel: safeAiLevel(row.ai_level, 'veteran'),
    rules: safeRules(row.rules, DEFAULT_RULES),
    hostUid: row.host_uid,
    seats: parseSeats(row.seats),
    version: typeof row.version === 'number' && Number.isFinite(row.version) ? row.version : 0,
  };
}

function parseEvents(raw: unknown): LoggedEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((e) => isObj(e) && typeof (e as { t?: unknown }).t === 'string') as LoggedEvent[];
}

function rowOf(result: unknown): RoomRow | null {
  // Los RPC devuelven la fila como jsonb; postgres_changes la trae dentro de `new`.
  const row = isObj(result) && isObj((result as { new?: unknown }).new) ? ((result as { new: unknown }).new as unknown) : result;
  return isObj(row) ? (row as unknown as RoomRow) : null;
}

export function useOnlineRoom(uid: string | null): OnlineApi {
  const client = supabaseClient();
  const enabled = client !== null && uid !== null;

  const [phase, setPhase] = useState<OnlinePhase>('idle');
  const [room, setRoom] = useState<RoomInfo | null>(null);
  const [match, setMatch] = useState<MatchState | null>(null);
  const [connectedUids, setConnectedUids] = useState<string[]>([]);
  const [remoteCall, setRemoteCall] = useState<RemoteCall | null>(null);
  const [awaitingReply, setAwaitingReply] = useState(false);
  const [errorKey, setErrorKey] = useState<TranslationKey | null>(null);
  const [noticeKey, setNoticeKey] = useState<TranslationKey | null>(null);
  const [autoStartAt, setAutoStartAt] = useState<number | null>(null);

  const roomRef = useRef<RoomInfo | null>(null);
  const matchRef = useRef<MatchState | null>(null);
  const appliedRef = useRef(0);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const uidRef = useRef(uid);
  const awaitingRef = useRef(false);
  const replySeq = useRef(0);
  const replyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hostGoneSince = useRef<number | null>(null);
  /** Fecha del último evento aplicado o recarga de la fila: con ella se detecta una mesa atascada. */
  const lastEventAt = useRef<number>(Date.now());

  uidRef.current = uid;

  const clearChannel = useCallback(() => {
    const channel = channelRef.current;
    channelRef.current = null;
    if (channel && client) client.removeChannel(channel).catch(() => undefined);
  }, [client]);

  const clearReply = useCallback(() => {
    replySeq.current++;
    if (replyTimer.current) clearTimeout(replyTimer.current);
    replyTimer.current = null;
    awaitingRef.current = false;
    setAwaitingReply(false);
  }, []);

  const reset = useCallback(() => {
    clearChannel();
    clearReply();
    roomRef.current = null;
    matchRef.current = null;
    appliedRef.current = 0;
    hostGoneSince.current = null;
    lastEventAt.current = Date.now();
    setRoom(null);
    setMatch(null);
    setConnectedUids([]);
    setRemoteCall(null);
    setAutoStartAt(null);
    setPhase('idle');
  }, [clearChannel, clearReply]);

  /** Rearma todo desde la fila autoritativa (al conectar, reconectar o tras un conflicto). */
  const fullReload = useCallback(async () => {
    const current = roomRef.current;
    if (!current || !client) return;
    try {
      const source = channelRef.current;
      const request = replySeq.current;
      const { data, error } = await client.from('rooms').select('*').eq('id', current.id).maybeSingle();
      if (error || !data) return;
      const row = (data ?? null) as RoomRow | null;
      const info = row ? normalizeRoom(row) : null;
      if (!info || source !== channelRef.current || info.id !== roomRef.current?.id ||
          info.version < appliedRef.current || parseEvents(row?.events).length !== info.version) return;
      roomRef.current = info;
      setRoom(info);
      const events = parseEvents(row?.events);
      matchRef.current = info.status === 'waiting' ? null : rebuildMatch(events);
      const before = appliedRef.current;
      appliedRef.current = events.length;
      lastEventAt.current = Date.now();
      if (request === replySeq.current || events.length > before) clearReply();
      setMatch(matchRef.current);
      setPhase(info.status === 'waiting' || !matchRef.current ? 'waiting' : 'playing');
    } catch {
      // Sin red: se queda con lo que tiene; el siguiente evento lo resincroniza.
    }
  }, [client, clearReply]);

  /** Aplica un evento del log al estado local (clientes por la red, anfitrión al rearmar). */
  const applyEvent = useCallback(
    (ev: LoggedEvent, seq: number): boolean => {
      const m = matchRef.current;
      try {
        if (ev.t === 'start' || ev.t === 'rematch') {
          matchRef.current = createMatch(safeSeed(ev.seed) ?? 0, safeRules(ev.rules, DEFAULT_RULES), {
            mode: safeMode(ev.mode),
            aiLevel: safeAiLevel(ev.aiLevel, 'veteran'),
          });
          clearReply();
          setMatch(matchRef.current);
        } else if (ev.t === 'hand') {
          if (m && m.hand.result && m.winnerTeam === null) {
            matchRef.current = startNextHand(m);
            setMatch(matchRef.current);
          }
        } else if (ev.t === 'move') {
          if (!m) return false;
          const current = m;
          if (ev.move) matchRef.current = playMove(current, ev.move);
          else if (canDraw(current)) {
            matchRef.current = drawTile(current);
            setRemoteCall({ seq, seat: current.hand.turn, kind: 'draw' });
          } else {
            matchRef.current = passTurn(current);
            setRemoteCall({ seq, seat: current.hand.turn, kind: 'pass' });
          }
          setMatch(matchRef.current);
          clearReply();
        } else if (ev.t === 'host') {
          const current = roomRef.current;
          if (current && ev.hostUid !== current.hostUid) {
            const next = { ...current, hostUid: ev.hostUid };
            roomRef.current = next;
            setRoom(next);
            hostGoneSince.current = null;
          }
        }
        lastEventAt.current = Date.now();
        return true;
      } catch {
        return false;
      }
    },
    [clearReply],
  );

  // Un solo envío por posición del log. Postgres puede confirmar antes que la RPC.
  const writing = useRef<{ channel: RealtimeChannel; index: number } | null>(null);
  const emitEvent = useCallback(
    async (ev: LoggedEvent): Promise<boolean> => {
      const current = roomRef.current;
      const channel = channelRef.current;
      if (!current || !channel || !client || current.hostUid !== uidRef.current) return false;
      const idx = appliedRef.current;
      if (writing.current?.channel === channel && writing.current.index === idx) return false;
      if (idx !== current.version) {
        void fullReload();
        return false;
      }
      const ticket = { channel, index: idx };
      writing.current = ticket;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const { data, error } = await client.rpc('append_event', {
          p_room_id: current.id, p_entry: ev, p_expected_version: idx,
        }).abortSignal(controller.signal);
        if (channelRef.current !== channel || roomRef.current?.id !== current.id) return false;
        if (error || data !== idx + 1) {
          await fullReload();
          return false;
        }
        if (appliedRef.current === idx) {
          if (!applyEvent(ev, idx)) {
            await fullReload();
            return false;
          }
          appliedRef.current = data;
          roomRef.current = { ...roomRef.current, version: data };
          setRoom(roomRef.current);
        }
        forget(channel.send({ type: 'broadcast', event: 'ev', payload: { t: 'ev', idx, ev } }));
        return true;
      } catch {
        if (channelRef.current === channel) void fullReload();
        return false;
      } finally {
        clearTimeout(timeout);
        if (writing.current === ticket) writing.current = null;
      }
    },
    [applyEvent, client, fullReload],
  );

  const onBroadcast = useCallback(
    (payload: BroadcastPayload) => {
      if (!roomRef.current) return;
      if (payload.t === 'bye') {
        setNoticeKey('online.someoneLeft');
        return;
      }
      if (payload.t === 'nack') {
        // El anfitrión rechazó mi petición: soltar la espera y rearmar ya (no esperar los 8 s).
        if (payload.uid === uidRef.current && (payload.idx === undefined || payload.idx === appliedRef.current)) {
          clearReply();
          void fullReload();
        }
        return;
      }
      if (payload.t === 'req') {
        // Solo le importa al anfitrión: valida la petición y la aplica como propia.
        const current = roomRef.current;
        if (!current || current.hostUid !== uidRef.current || !matchRef.current) return;
        const seat = current.seats.find((s) => s.kind === 'human' && s.uid === payload.uid)?.seat;
        if ((payload.idx !== undefined && payload.idx !== appliedRef.current) || seat === undefined || !acceptsRequest(matchRef.current, seat, payload.move)) {
          // Rechazo con aviso: el que pidió suelta la espera al momento y rearma desde la fila.
          forget(
            channelRef.current?.send({ type: 'broadcast', event: 'ev', payload: { t: 'nack', uid: payload.uid, idx: payload.idx } }) ?? Promise.resolve(),
          );
          return;
        }
        emitEvent({ t: 'move', move: payload.move });
        return;
      }
      const idx = payload.idx;
      if (idx === appliedRef.current) {
        if (!applyEvent(payload.ev, idx)) fullReload();
        else {
          appliedRef.current = idx + 1;
          roomRef.current = { ...roomRef.current, version: idx + 1 };
          setRoom(roomRef.current);
        }
      } else if (idx > appliedRef.current) void fullReload();
    },
    [applyEvent, clearReply, emitEvent, fullReload],
  );

  const ingestLog = useCallback(
    (events: LoggedEvent[]) => {
      let ok = true;
      for (let i = appliedRef.current; i < events.length && ok; i++) {
        ok = applyEvent(events[i], i);
      }
      if (!ok) {
        fullReload();
        return;
      }
      if (events.length !== appliedRef.current) appliedRef.current = events.length;
      const current = roomRef.current;
      if (current) setPhase(current.status === 'playing' && matchRef.current ? 'playing' : 'waiting');
    },
    [applyEvent, fullReload],
  );

  /** Trae una fila por RPC y la normaliza; marca el error traducible si falla. */
  const installRow = useCallback(
    async (rpcName: string, args: Record<string, unknown>): Promise<RoomInfo | null> => {
      if (!client) return null;
      try {
        const { data, error } = await client.rpc(rpcName, args);
        if (error) {
          const message = typeof error.message === 'string' ? error.message : '';
          if (message.includes('full')) setErrorKey('online.errFull');
          else if (message.includes('not found')) setErrorKey('online.errNotFound');
          else if (message.includes('taken')) setErrorKey('online.errTaken');
          else setErrorKey('online.errNetwork');
          return null;
        }
        const row = rowOf(data);
        const info = row ? normalizeRoom(row) : null;
        if (!info) setErrorKey('online.errNetwork');
        return info;
      } catch {
        setErrorKey('online.errNetwork');
        return null;
      }
    },
    [client],
  );

  /** Entra en la sala: suscripción Realtime (broadcast + presencia + fila) y rearme desde el log. */
  const enterRoom = useCallback(
    (info: RoomInfo, opts: { autoStart?: boolean } = {}) => {
      clearChannel();
      clearReply();
      if (!client || !uidRef.current) return;
      roomRef.current = info;
      matchRef.current = null;
      appliedRef.current = 0;
      hostGoneSince.current = null;
      lastEventAt.current = Date.now();
      setRoom(info);
      setMatch(null);
      setErrorKey(null);
      setNoticeKey(null);
      setRemoteCall(null);
      setPhase(info.status === 'waiting' ? 'waiting' : 'connecting');
      const channel = client.channel(`room:${info.id}`, {
        // ack: true hace que send() espere al servidor: si el canal está muerto se sabe al instante (y no
        // a los 8 s del temporizador) y las peticiones no se pierden en silencio.
        config: { broadcast: { self: false, ack: true }, presence: { key: uidRef.current } },
      });
      channel
        .on('broadcast', { event: 'ev' }, ({ payload }) => { if (channelRef.current === channel) onBroadcast(payload as BroadcastPayload); })
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'rooms', filter: `id=eq.${info.id}` }, (change) => {
          const row = rowOf(change as unknown);
          const next = row ? normalizeRoom(row) : null;
          if (!next || !row || channelRef.current !== channel || next.version < appliedRef.current) return;
          if (parseEvents(row.events).length !== next.version) {
            void fullReload();
            return;
          }
          roomRef.current = next;
          setRoom(next);
          ingestLog(parseEvents(row.events));
        })
        .on('presence', { event: 'sync' }, () => setConnectedUids(Object.keys(channel.presenceState())))
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            const seat = roomRef.current?.seats.find((s) => s.kind === 'human' && s.uid === uidRef.current)?.seat ?? -1;
            channel.track({ seat }).catch(() => undefined);
            fullReload();
          }
        });
      channelRef.current = channel;
      if (opts.autoStart) setAutoStartAt(Date.now() + ONLINE.quickWaitMs);
    },
    [client, clearChannel, clearReply, fullReload, ingestLog, onBroadcast],
  );

  const mySeat = useMemo(() => {
    if (!room || !uid) return null;
    const seat = room.seats.find((s) => s.kind === 'human' && s.uid === uid)?.seat;
    return typeof seat === 'number' ? seat : null;
  }, [room, uid]);

  const isHost = Boolean(room && uid && room.hostUid === uid);

  // --- Acciones ---------------------------------------------------------------------------------

  const startMatch = useCallback(async () => {
    const current = roomRef.current;
    if (!current || current.hostUid !== uidRef.current) return;
    const seats = fillWithAi(current.mode, current.pairStyle, current.seats);
    let data: unknown;
    try {
      const result = await client?.rpc('start_game', {
        p_room_id: current.id,
        p_seed: onlineSeed(),
        p_rules: current.rules,
        p_ai_level: current.aiLevel,
        p_seats: seats,
      });
      if (!result || result.error) {
        setErrorKey('online.errNetwork');
        return;
      }
      data = result.data;
    } catch {
      setErrorKey('online.errNetwork');
      return;
    }
    const row = rowOf(data);
    const info = row ? normalizeRoom(row) : null;
    if (!info) return;
    roomRef.current = info;
    setRoom(info);
    setAutoStartAt(null);
    const events = parseEvents(row?.events);
    matchRef.current = rebuildMatch(events);
    appliedRef.current = events.length;
    setMatch(matchRef.current);
    setPhase('playing');
    const last = events[events.length - 1];
    if (last && last.t === 'start') {
      forget(channelRef.current!.send({ type: 'broadcast', event: 'ev', payload: { t: 'ev', idx: events.length - 1, ev: last } }));
    }
  }, [client]);

  const quickMatch = useCallback(
    async (mode: RoomMode, pairStyle: PairStyle, rules: DominoRules, aiLevel: AiLevel, name: string) => {
      if (!enabled) {
        setErrorKey('online.errDisabled');
        return;
      }
      reset();
      setPhase('connecting');
      // En parejas la partida rápida arranca sola al rato (con la máquina en los asientos que falten);
      // en mano a mano espera a que llegue la otra persona (el anfitrión puede arrancar cuando quiera).
      const info = await installRow('quick_match', {
        p_name: name.slice(0, 16),
        p_mode: mode,
        p_pair_style: pairStyle,
        p_rules: rules,
        p_ai_level: aiLevel,
      });
      if (info) enterRoom(info, { autoStart: mode === 'partners' && info.hostUid === uidRef.current });
      else setPhase('idle');
    },
    [enabled, enterRoom, installRow, reset],
  );

  const createRoom = useCallback(
    async (visibility: RoomVisibility, mode: RoomMode, pairStyle: PairStyle, rules: DominoRules, aiLevel: AiLevel, name: string) => {
      if (!enabled) {
        setErrorKey('online.errDisabled');
        return;
      }
      reset();
      setPhase('connecting');
      const info = await installRow('create_room', {
        p_visibility: visibility,
        p_mode: mode,
        p_pair_style: pairStyle,
        p_rules: rules,
        p_ai_level: aiLevel,
        p_name: name.slice(0, 16),
      });
      if (info) enterRoom(info);
      else setPhase('idle');
    },
    [enabled, enterRoom, installRow, reset],
  );

  const joinByCode = useCallback(
    async (code: string, name: string) => {
      if (!enabled) {
        setErrorKey('online.errDisabled');
        return;
      }
      reset();
      setPhase('connecting');
      const info = await installRow('join_room_by_code', { p_code: code.trim().toUpperCase().slice(0, 6), p_name: name.slice(0, 16) });
      if (info) enterRoom(info);
      else setPhase('idle');
    },
    [enabled, enterRoom, installRow, reset],
  );

  const sendMove = useCallback(
    (move: Move | null) => {
      const current = roomRef.current;
      const m = matchRef.current;
      if (!current || !m || m.hand.result) return;
      const turn = m.hand.turn;
      const mySeat = current.seats.find((s) => s.kind === 'human' && s.uid === uidRef.current)?.seat;
      const iAmHost = current.hostUid === uidRef.current;
      const seatIsHuman = current.seats.some((s) => s.kind === 'human' && s.seat === turn);
      if (iAmHost && !seatIsHuman) {
        // El anfitrión juega por cualquier máquina de la sala.
        if (!acceptsRequest(m, turn, move)) return;
        emitEvent({ t: 'move', move });
        return;
      }
      if (mySeat === undefined || turn !== mySeat) return;
      if (iAmHost) {
        if (!acceptsRequest(m, mySeat, move)) return;
        emitEvent({ t: 'move', move });
        return;
      }
      // Cliente: pide la jugada al anfitrión y espera el eco.
      if (awaitingRef.current) return;
      const channel = channelRef.current;
      if (!channel) {
        // Sin canal no viaja la petición: rearmar para reconectar enseguida.
        void fullReload();
        return;
      }
      const request = ++replySeq.current;
      const idx = appliedRef.current;
      awaitingRef.current = true;
      setAwaitingReply(true);
      const recover = () => {
        if (request !== replySeq.current || channel !== channelRef.current) return;
        clearReply();
        void fullReload();
      };
      // Armar el temporizador antes del envío, incluso si el ACK nunca llega.
      replyTimer.current = setTimeout(recover, ONLINE.moveReplyMs);
      void (async () => {
        try {
          const status = await channel.send({ type: 'broadcast', event: 'ev', payload: { t: 'req', uid: uidRef.current ?? '', idx, move } });
          if (status !== 'ok') recover();
        } catch {
          recover();
        }
      })();
    },
    [clearReply, emitEvent, fullReload],
  );

  const sendNextHand = useCallback(() => {
    const current = roomRef.current;
    if (!current || current.hostUid !== uidRef.current || !matchRef.current) return;
    if (matchRef.current.hand.result && matchRef.current.winnerTeam === null) emitEvent({ t: 'hand' });
  }, [emitEvent]);

  const rematch = useCallback(async () => {
    const current = roomRef.current;
    if (!current || current.hostUid !== uidRef.current) return;
    try {
      const result = await client?.rpc('restart_match', {
        p_room_id: current.id,
        p_seed: onlineSeed(),
        p_rules: current.rules,
        p_ai_level: current.aiLevel,
      });
      if (!result || result.error) {
        setErrorKey('online.errNetwork');
        return;
      }
      const row = rowOf(result.data);
      const info = row ? normalizeRoom(row) : null;
      if (!info) return;
      roomRef.current = info;
      setRoom(info);
      const events = parseEvents(row?.events);
      matchRef.current = rebuildMatch(events);
      appliedRef.current = events.length;
      setMatch(matchRef.current);
      setPhase('playing');
      const last = events[events.length - 1];
      if (last && last.t === 'rematch') {
        forget(channelRef.current!.send({ type: 'broadcast', event: 'ev', payload: { t: 'ev', idx: events.length - 1, ev: last } }));
      }
    } catch {
      setErrorKey('online.errNetwork');
    }
  }, [client]);

  const setPairStyle = useCallback(
    async (pairStyle: PairStyle) => {
      const current = roomRef.current;
      if (!current || current.hostUid !== uidRef.current || current.status !== 'waiting' || current.mode !== 'partners') return;
      try {
        const result = await client?.rpc('set_pair_style', { p_room_id: current.id, p_pair_style: pairStyle });
        const row = result?.data ? rowOf(result.data) : null;
        const info = row ? normalizeRoom(row) : null;
        if (info) {
          roomRef.current = info;
          setRoom(info);
        }
      } catch {
        // Un fallo de red no cambia el estilo; se queda el que había.
      }
    },
    [client],
  );

  const leave = useCallback(async () => {
    const current = roomRef.current;
    if (!current) {
      reset();
      return;
    }
    try {
      forget(channelRef.current!.send({ type: 'broadcast', event: 'ev', payload: { t: 'bye', uid: uidRef.current ?? '' } }));
      if (current.hostUid === uidRef.current && uidRef.current) {
        const nextHost = nextHostUid(withoutHuman(current.seats, uidRef.current, current.mode, current.pairStyle));
        if (nextHost) await emitEvent({ t: 'host', hostUid: nextHost });
      }
      await client?.rpc('leave_room', { p_room_id: current.id });
    } catch {
      // Salir no debe fallar nunca: si la red va mal, la presencia y el TTL limpian la sala.
    }
    reset();
  }, [client, emitEvent, reset]);

  const dismissError = useCallback(() => setErrorKey(null), []);

  // --- Vigilantes ---------------------------------------------------------------------------------

  // Sin anfitrión en la sala: el siguiente humano conectado la toma.
  useEffect(() => {
    if (!enabled || !room || phase !== 'playing' || isHost) return;
    const timer = setInterval(() => {
      const current = roomRef.current;
      if (!current || current.status !== 'playing') return;
      if (connectedUids.includes(current.hostUid)) {
        hostGoneSince.current = null;
        return;
      }
      if (hostGoneSince.current === null) {
        hostGoneSince.current = Date.now();
        return;
      }
      if (Date.now() - hostGoneSince.current < ONLINE.hostTimeoutMs) return;
      const humans = current.seats
        .filter((s): s is HumanSeat => s.kind === 'human')
        .sort((a, b) => a.seat - b.seat)
        .filter((s) => connectedUids.includes(s.uid));
      if (humans[0]?.uid !== uidRef.current) return;
      hostGoneSince.current = null;
      if (client) {
        client.rpc('claim_host', { p_room_id: current.id }).then(() => fullReload(), () => undefined);
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [client, connectedUids, enabled, fullReload, isHost, phase, room]);

  // Mesa atascada aunque presence diga que el anfitrión está: en Android, la app al fondo pausa los
  // temporizadores (latido, IA, paso por AFK, apertura de mano) y la mesa se congela con el socket aún
  // abierto, así que el vigilante de arriba nunca reclama. Si no llega NINGÚN evento en stuckTurnMs,
  // este cliente toma el mando (claim_host lo acepta cuando la fila en juego lleva quieta); al quedar
  // como anfitrión, su IA, su auto-paso y su apertura de mano desbloquean la mesa para todos.
  useEffect(() => {
    if (!enabled || phase !== 'playing' || isHost) return;
    const timer = setInterval(() => {
      const current = roomRef.current;
      if (!current || current.status !== 'playing' || !matchRef.current) return;
      if (Date.now() - lastEventAt.current < ONLINE.stuckTurnMs) return;
      lastEventAt.current = Date.now(); // no insistir cada 5 s si la RPC falla
      if (client) client.rpc('claim_host', { p_room_id: current.id }).then(() => fullReload(), () => undefined);
    }, 5000);
    return () => clearInterval(timer);
  }, [client, enabled, fullReload, isHost, phase]);

  // Latido del anfitrión (para que la sala no parezca muerta).
  useEffect(() => {
    if (!isHost) return;
    const timer = setInterval(() => {
      const id = roomRef.current?.id;
      if (id && client) forget(client.rpc('heartbeat', { p_room_id: id }));
    }, ONLINE.heartbeatMs);
    return () => clearInterval(timer);
  }, [client, isHost]);

  // El anfitrión abre la siguiente mano él solo, poco después del resumen (nadie tiene que pulsar).
  useEffect(() => {
    if (!isHost || !match || !match.hand.result || match.winnerTeam !== null) return;
    const timer = setTimeout(() => {
      const m = matchRef.current;
      if (m && m.hand.result && m.winnerTeam === null && roomRef.current?.hostUid === uidRef.current) emitEvent({ t: 'hand' });
    }, ONLINE.nextHandDelayMs);
    return () => clearTimeout(timer);
  }, [emitEvent, isHost, match]);

  // Humano remoto AFK: la mesa no se muere. Si tiene que pasar, se le pasa; si tiene jugadas, se le
  // juega la primera legal (como haría la máquina) pasado un rato largo. Si llega su jugada antes, el
  // temporizador se cancela (depende del match) o la petición se rechaza porque ya no es su turno.
  useEffect(() => {
    if (!isHost || !match || match.hand.result) return;
    const current = roomRef.current;
    if (!current) return;
    const seat = match.hand.turn;
    const human = current.seats.find((s): s is HumanSeat => s.kind === 'human' && s.seat === seat);
    if (!human || human.uid === uidRef.current) return;
    const ms = canPlay(match, seat) ? ONLINE.remotePlayMs : ONLINE.remotePassMs;
    const timer = setTimeout(() => {
      const m = matchRef.current;
      if (!m || m.hand.result || m.hand.turn !== seat || roomRef.current?.hostUid === undefined || roomRef.current.hostUid !== uidRef.current) return;
      emitEvent({ t: 'move', move: legalMoves(m, seat)[0] ?? null });
    }, ms);
    return () => clearTimeout(timer);
  }, [emitEvent, isHost, match]);

  // Partida rápida de parejas: si nadie más se une en QUICK_WAIT, el anfitrión arranca con la máquina.
  useEffect(() => {
    if (!autoStartAt || !isHost || phase !== 'waiting') return;
    const remaining = autoStartAt - Date.now();
    const timer = setTimeout(() => {
      const current = roomRef.current;
      if (current && current.status === 'waiting' && current.hostUid === uidRef.current) startMatch().catch(() => undefined);
      setAutoStartAt(null);
    }, Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [autoStartAt, isHost, phase, startMatch]);

  // Mano a mano: cuando entra la segunda persona, el anfitrión reparte enseguida (partida rápida).
  useEffect(() => {
    if (!isHost || phase !== 'waiting') return;
    const current = roomRef.current;
    if (!current || current.mode !== 'single') return;
    const humans = current.seats.filter((s) => s.kind === 'human').length;
    if (humans < 2) return;
    const timer = setTimeout(() => {
      const live = roomRef.current;
      if (live && live.status === 'waiting' && live.hostUid === uidRef.current) startMatch().catch(() => undefined);
    }, FULL_ROOM_START_MS);
    return () => clearTimeout(timer);
  }, [isHost, phase, room, startMatch]);

  // Vigilante del canal Realtime: puede morir en silencio (app al fondo, cambio de red) y entonces las
  // peticiones y los ecos se pierden y la mesa se ve congelada con el botón como si fuera tu turno. Si
  // el canal no está unido, se vuelve a entrar en la sala (la fila autoritativa rearma el estado).
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => {
      const current = roomRef.current;
      if (!current) return;
      const channel = channelRef.current;
      if (channel && (channel.state === 'joined' || channel.state === 'joining')) return;
      enterRoom(current);
    }, 5000);
    return () => clearInterval(timer);
  }, [enabled, enterRoom]);

  useEffect(() => () => clearChannel(), [clearChannel]);

  return {
    enabled,
    phase,
    room,
    uid,
    mySeat,
    isHost,
    match,
    connectedUids,
    remoteCall,
    awaitingReply,
    errorKey,
    noticeKey,
    autoStartAt,
    quickMatch,
    createRoom,
    joinByCode,
    startMatch,
    sendMove,
    sendNextHand,
    rematch,
    setPairStyle,
    leave,
    dismissError,
  };
}
