-- Capicúa online: salas de dominó por turnos sobre el plan gratis de Supabase.
-- Pega TODO este archivo en el SQL Editor de tu proyecto (pestaña SQL → New query → Run). Es seguro
-- volver a pegarlo después de actualizar la app: todo es idempotente (create or replace / if not exists).
-- Qué crea:
--   * tabla public.rooms: la sala (código, modo, asientos, reglas y el log autoritativo de eventos)
--   * seguridad por filas (RLS): solo se ven salas públicas en espera o donde estás sentado
--   * funciones RPC: crear/unirse/quick match, arrancar, append de eventos con control de versión,
--     latido del anfitrión, migración de anfitrión y salir
-- Modos de mesa (columna `mode`):
--   * 'partners': el de siempre, 4 asientos (parejas 0+2 contra 1+3, rivales o como pareja)
--   * 'single':   mano a mano, 2 asientos, cada uno por su cuenta y con pozo para robar
-- Las RPC viejas (sin p_mode) siguen existiendo para la app ya publicada y crean mesas de parejas.
-- Después habilita Authentication → Providers → Anonymous (ver supabase/README.md).

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  code varchar(6) unique not null,
  visibility varchar(10) not null default 'public' check (visibility in ('public', 'private')),
  status varchar(10) not null default 'waiting' check (status in ('waiting', 'playing', 'finished')),
  pair_style varchar(10) not null default 'rivals' check (pair_style in ('rivals', 'teammates')),
  ai_level varchar(10) not null default 'veteran',
  rules jsonb not null default '{}'::jsonb,
  seats jsonb not null default '[]'::jsonb,
  host_uid uuid not null,
  -- Log autoritativo: [{t:'start'|'move'|'hand'|'rematch'|'host', ...}] (ver game/online/types.ts).
  events jsonb not null default '[]'::jsonb,
  -- Invariante: version = jsonb_array_length(events). Con él, append_event rechaza escrituras desfasadas.
  version bigint not null default 0,
  host_seen timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Mesas mano a mano (1 v 1 con pozo). En instalaciones viejas añade la columna; en las nuevas la
-- create table de arriba no la trae, así que se deja al ALTER como única fuente (idempotente).
alter table public.rooms add column if not exists mode varchar(10) not null default 'partners'
  check (mode in ('partners', 'single'));

create index if not exists rooms_waiting_public on public.rooms (created_at)
  where visibility = 'public' and status = 'waiting';

-- La fila llega a los teléfonos por Realtime (postgres_changes).
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'rooms') then
    alter publication supabase_realtime add table public.rooms;
  end if;
end $$;

-- ---------------------------------------------------------------- funciones auxiliares

-- Orden en que se sientan los humanos (igual que seatOrderFor en game/online/protocol.ts).
create or replace function public.seat_preference(p_mode text, p_pair_style text)
returns int[]
language sql immutable
as $$
  select case
    when p_mode = 'single' then array[0, 1]
    when p_pair_style = 'teammates' then array[0, 2, 1, 3]
    else array[0, 1, 2, 3]
  end;
$$;

-- Limpieza: en instalaciones viejas quedaba una seat_preference(text) de 1 argumento; ya no se usa.
drop function if exists public.seat_preference(text);

-- Capacidad de la mesa según el modo (2 en mano a mano, 4 en parejas).
create or replace function public.room_capacity(p_mode text)
returns int
language sql immutable
as $$
  select case when p_mode = 'single' then 2 else 4 end;
$$;

create or replace function public.room_humans(p_seats jsonb)
returns table (seat int, uid uuid, name text)
language sql immutable
as $$
  select (s ->> 'seat')::int, (s ->> 'uid')::uuid, s ->> 'name'
  from jsonb_array_elements(p_seats) s
  where s ->> 'kind' = 'human';
$$;

create or replace function public.new_room_code()
returns text
language plpgsql volatile
as $$
declare
  c text;
begin
  loop
    c := upper(substring(md5(random()::text || clock_timestamp()::text) from 1 for 5));
    if not exists (select 1 from public.rooms where code = c) then
      return c;
    end if;
  end loop;
end;
$$;

-- ---------------------------------------------------------------- crear, unirse, partida rápida

create or replace function public.create_room(
  p_visibility text default 'public',
  p_mode text default 'partners',
  p_pair_style text default 'rivals',
  p_name text default '',
  p_rules jsonb default '{}'::jsonb,
  p_ai_level text default 'veteran'
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  insert into public.rooms (code, visibility, mode, pair_style, rules, ai_level, host_uid, seats)
  values (
    public.new_room_code(),
    case when p_visibility = 'private' then 'private' else 'public' end,
    case when p_mode = 'single' then 'single' else 'partners' end,
    case when p_pair_style = 'teammates' then 'teammates' else 'rivals' end,
    p_rules,
    left(coalesce(p_ai_level, 'veteran'), 10),
    auth.uid(),
    jsonb_build_array(jsonb_build_object('seat', 0, 'kind', 'human', 'uid', auth.uid()::text, 'name', left(coalesce(p_name, ''), 16)))
  )
  returning * into r;
  return to_jsonb(r);
end;
$$;

-- Firma vieja (app ya publicada): mesa de parejas, como siempre. En bases ya instaladas esta firma
-- existe CON valores por omisión y Postgres no permite quitárselos con create or replace (error
-- 42P13), así que se suelta primero y se crea de nuevo con los mismos defaults. Idempotente.
drop function if exists public.create_room(text, text, text, jsonb, text);
create or replace function public.create_room(
  p_visibility text default 'public',
  p_pair_style text default 'rivals',
  p_name text default '',
  p_rules jsonb default '{}'::jsonb,
  p_ai_level text default 'veteran'
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
begin
  return public.create_room(p_visibility, 'partners', p_pair_style, p_name, p_rules, p_ai_level);
end;
$$;

-- Unirse a una sala por id (atómico con FOR UPDATE). Si ya estás sentado, devuelve la sala tal cual
-- (así reconecta quien se cayó de la partida).
create or replace function public.join_room(p_room_id uuid, p_name text default '')
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
  humans int;
  pref int[];
  my_seat int;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  select * into r from public.rooms where id = p_room_id for update;
  if not found then
    raise exception 'room not found';
  end if;
  if exists (select 1 from public.room_humans(r.seats) where uid = auth.uid()) then
    return to_jsonb(r);
  end if;
  if r.status <> 'waiting' then
    raise exception 'room not found';
  end if;
  select count(*) into humans from public.room_humans(r.seats);
  if humans >= public.room_capacity(r.mode) then
    raise exception 'room full';
  end if;
  pref := public.seat_preference(r.mode, r.pair_style);
  my_seat := pref[humans + 1];
  update public.rooms
  set seats = r.seats || jsonb_build_object('seat', my_seat, 'kind', 'human', 'uid', auth.uid()::text, 'name', left(coalesce(p_name, ''), 16)),
      updated_at = now()
  where id = r.id
  returning * into r;
  return to_jsonb(r);
end;
$$;

create or replace function public.join_room_by_code(p_code text, p_name text default '')
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  rid uuid;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  select id into rid from public.rooms where code = upper(coalesce(p_code, '')) limit 1;
  if rid is null then
    raise exception 'room not found';
  end if;
  return public.join_room(rid, p_name);
end;
$$;

-- Partida rápida: si ya estás en una sala viva te devuelve a ella; si no, entra en la primera pública
-- en espera del modo pedido con sitio y, si no hay ninguna, crea una (tú de anfitrión).
create or replace function public.quick_match(
  p_name text default '',
  p_mode text default 'partners',
  p_pair_style text default 'rivals',
  p_rules jsonb default '{}'::jsonb,
  p_ai_level text default 'veteran'
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
  rid uuid;
  my_mode text;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  my_mode := case when p_mode = 'single' then 'single' else 'partners' end;
  -- Limpieza: salas sin anfitrión (30 min) o muy viejas (2 h) se van.
  delete from public.rooms where host_seen < now() - interval '30 minutes' or created_at < now() - interval '2 hours';
  select * into r
  from public.rooms
  where exists (select 1 from public.room_humans(seats) where uid = auth.uid())
    and status <> 'finished'
    and host_seen > now() - interval '30 minutes'
  order by created_at desc
  limit 1;
  if found then
    return to_jsonb(r);
  end if;
  for rid in
    select id from public.rooms
    where visibility = 'public' and status = 'waiting' and host_seen > now() - interval '10 minutes'
      and mode = my_mode
      and (select count(*) from public.room_humans(seats)) < public.room_capacity(mode)
    order by created_at
    limit 5
  loop
    begin
      r := public.join_room(rid, p_name);
      return to_jsonb(r);
    exception when others then
      -- Otra persona la llenó primero: se prueba con la siguiente.
      null;
    end;
  end loop;
  return public.create_room('public', my_mode, p_pair_style, p_name, p_rules, p_ai_level);
end;
$$;

-- Firma vieja (app ya publicada): partida rápida de parejas, como siempre. Mismo caso que
-- create_room: se suelta primero (podía tener defaults) y se crea de nuevo igual. Idempotente.
drop function if exists public.quick_match(text, text, jsonb, text);
create or replace function public.quick_match(
  p_name text default '',
  p_pair_style text default 'rivals',
  p_rules jsonb default '{}'::jsonb,
  p_ai_level text default 'veteran'
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
begin
  return public.quick_match(p_name, 'partners', p_pair_style, p_name, p_rules, p_ai_level);
end;
$$;

-- ---------------------------------------------------------------- partida en curso

-- El anfitrión reparte y abre la partida: guarda el evento «start» y fija los asientos definitivos.
-- El evento lleva el modo de la sala para que todos rearmen el motor igual (parejas o mano a mano).
create or replace function public.start_game(
  p_room_id uuid,
  p_seed bigint,
  p_rules jsonb default '{}'::jsonb,
  p_ai_level text default 'veteran',
  p_seats jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  select * into r from public.rooms where id = p_room_id and host_uid = auth.uid() for update;
  if not found then
    raise exception 'room not found';
  end if;
  if r.status = 'playing' then
    return to_jsonb(r);
  end if;
  update public.rooms
  set status = 'playing',
      seats = p_seats,
      rules = p_rules,
      ai_level = left(coalesce(p_ai_level, 'veteran'), 10),
      events = r.events || jsonb_build_object('t', 'start', 'seed', p_seed, 'rules', p_rules, 'aiLevel', p_ai_level, 'seats', p_seats, 'mode', r.mode),
      version = r.version + 1,
      host_seen = now(),
      updated_at = now()
  where id = r.id
  returning * into r;
  return to_jsonb(r);
end;
$$;

-- Guarda un evento del anfitrión en el log. Con la versión esperada rechaza escrituras desfasadas:
-- si dos anfitriones (tras una migración) escriben a la vez, solo uno gana y el otro rearma.
create or replace function public.append_event(p_room_id uuid, p_entry jsonb, p_expected_version bigint)
returns bigint
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
  new_version bigint;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  select * into r from public.rooms where id = p_room_id and host_uid = auth.uid() for update;
  if not found then
    raise exception 'room not found';
  end if;
  if r.version is distinct from p_expected_version then
    raise exception 'version conflict';
  end if;
  update public.rooms
  set events = r.events || p_entry,
      version = r.version + 1,
      host_seen = now(),
      updated_at = now()
  where id = r.id
  returning version into new_version;
  return new_version;
end;
$$;

-- Revancha en la misma sala: nueva semilla y de nuevo a jugar (conserva el modo de la sala).
create or replace function public.restart_match(
  p_room_id uuid,
  p_seed bigint,
  p_rules jsonb default '{}'::jsonb,
  p_ai_level text default 'veteran'
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  select * into r from public.rooms where id = p_room_id and host_uid = auth.uid() for update;
  if not found then
    raise exception 'room not found';
  end if;
  update public.rooms
  set status = 'playing',
      rules = p_rules,
      ai_level = left(coalesce(p_ai_level, 'veteran'), 10),
      events = r.events || jsonb_build_object('t', 'rematch', 'seed', p_seed, 'rules', p_rules, 'aiLevel', p_ai_level, 'mode', r.mode),
      version = r.version + 1,
      host_seen = now(),
      updated_at = now()
  where id = r.id
  returning * into r;
  return to_jsonb(r);
end;
$$;

-- Si el anfitrión se cayó (mudo más de 30 s), un humano de la sala toma el mando. El cliente solo lo
-- pide cuando es el humano de menor asiento conectado.
create or replace function public.claim_host(p_room_id uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  select * into r from public.rooms where id = p_room_id for update;
  if not found then
    raise exception 'room not found';
  end if;
  if not exists (select 1 from public.room_humans(r.seats) where uid = auth.uid()) then
    raise exception 'not a member';
  end if;
  if r.host_uid = auth.uid() then
    return to_jsonb(r);
  end if;
  -- Anfitrión con latido reciente… salvo que la mesa EN JUEGO lleve quieta demasiado tiempo. En Android,
  -- la app al fondo pausa los temporizadores (ni latido ni jugadas) mientras el socket Realtime sigue
  -- abierto y presence lo muestra conectado: ahí el cliente ya no espera y se permite el relevo para que
  -- la mesa no se congele. Con anfitrión sano, el latido (15 s) y las jugadas mantienen updated_at fresco
  -- y el relevo sigue bloqueado.
  if r.host_seen > now() - interval '30 seconds'
     and not (r.status = 'playing' and r.updated_at < now() - interval '40 seconds') then
    raise exception 'host alive';
  end if;
  update public.rooms
  set host_uid = auth.uid(),
      events = r.events || jsonb_build_object('t', 'host', 'hostUid', auth.uid()::text),
      version = r.version + 1,
      host_seen = now(),
      updated_at = now()
  where id = r.id
  returning * into r;
  return to_jsonb(r);
end;
$$;

create or replace function public.heartbeat(p_room_id uuid)
returns boolean
language sql security definer set search_path = public
as $$
  update public.rooms set host_seen = now(), updated_at = now()
  where id = p_room_id and host_uid = auth.uid();
  select true;
$$;

-- Cambia el estilo de parejas mientras la sala espera (solo mesas de parejas). NO toca `version`.
create or replace function public.set_pair_style(p_room_id uuid, p_pair_style text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  select * into r from public.rooms where id = p_room_id and host_uid = auth.uid() for update;
  if not found then
    raise exception 'room not found';
  end if;
  if r.status <> 'waiting' or r.mode = 'single' then
    return to_jsonb(r);
  end if;
  update public.rooms
  set pair_style = case when p_pair_style = 'teammates' then 'teammates' else 'rivals' end,
      updated_at = now()
  where id = r.id
  returning * into r;
  return to_jsonb(r);
end;
$$;

-- Salir: quita el asiento; si salía el anfitrión, el mando pasa al siguiente humano; si no queda
-- nadie, la sala se borra. No toca `version` (no añade eventos).
create or replace function public.leave_room(p_room_id uuid)
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  r public.rooms;
  rest jsonb;
  remaining int;
begin
  if auth.uid() is null then
    raise exception 'auth required';
  end if;
  select * into r from public.rooms where id = p_room_id for update;
  if not found then
    return true;
  end if;
  rest := coalesce(
    (select jsonb_agg(s) from jsonb_array_elements(r.seats) s where s ->> 'uid' is distinct from auth.uid()::text),
    '[]'::jsonb
  );
  select count(*) into remaining from public.room_humans(rest);
  if remaining = 0 then
    delete from public.rooms where id = r.id;
    return true;
  end if;
  update public.rooms
  set seats = rest,
      host_uid = case when r.host_uid = auth.uid() then (select uid from public.room_humans(rest) order by seat limit 1) else r.host_uid end,
      host_seen = case when r.host_uid = auth.uid() then now() else r.host_seen end,
      updated_at = now()
  where id = r.id;
  return true;
end;
$$;

-- ---------------------------------------------------------------- seguridad por filas (RLS)

alter table public.rooms enable row level security;

drop policy if exists "rooms: leer" on public.rooms;
create policy "rooms: leer" on public.rooms for select using (
  (visibility = 'public' and status = 'waiting')
  or host_uid = auth.uid()
  or exists (select 1 from public.room_humans(seats) where uid = auth.uid())
);

drop policy if exists "rooms: crear" on public.rooms;
create policy "rooms: crear" on public.rooms for insert with check (host_uid = auth.uid());

drop policy if exists "rooms: editar" on public.rooms;
create policy "rooms: editar" on public.rooms for update using (host_uid = auth.uid());

drop policy if exists "rooms: borrar" on public.rooms;
create policy "rooms: borrar" on public.rooms for delete using (host_uid = auth.uid());

grant select on public.rooms to authenticated, anon;
