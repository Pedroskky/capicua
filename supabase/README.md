# Capicúa online (Supabase gratis)

El multijugador funciona **sin servidor propio**: la sala vive en una tabla de Postgres y las jugadas
viajan por el Realtime de Supabase. El plan **Free** de Supabase alcanza de sobra para empezar
(500 MB de base de datos, 50.000 usuarios activos al mes, 2 M de mensajes Realtime al mes, sin tarjeta).

## 1. Crear el proyecto (una vez, 5 minutos)

1. Entra en <https://supabase.com> → **Start your project** → crea cuenta gratis.
2. **New project** → nombre `capicua` (o el que quieras) → contraseña de la base de datos (guárdala) → región
   cercana a tus jugadores (`South America (São Paulo)` va bien para Venezuela) → **Create**.
3. Cuando el proyecto esté listo: **Project Settings → API** y copia dos valores:
   - **Project URL** (algo como `https://abcd1234.supabase.co`)
   - **anon public key** (una clave larga que empieza por `eyJ...`)

## 2. Instalar el esquema (una vez)

1. En el panel: **SQL Editor** → **New query**.
2. Pega **completo** el contenido de [`schema.sql`](./schema.sql) y pulsa **Run**.
   Debe terminar con `Success. No rows returned`.
3. Habilita el acceso anónimo: **Authentication → Providers → Anonymous** → **Enable** → **Save**.
   (Es lo que da a cada teléfono un `uid` propio sin pedir registro a nadie.)

## 3. Conectar la app

En la carpeta del proyecto crea un archivo `.env` (no se sube al repo):

```
EXPO_PUBLIC_SUPABASE_URL=https://abcd1234.supabase.co
EXPO_PUBLIC_SUPABASE_ANON_KEY=eyJ...la-clave-anon...
```

Sin este archivo el juego funciona exactamente como siempre y el botón de online avisa que no está
configurado (nada se rompe).

Para las compilaciones de EAS:

```bash
eas secret:create --name EXPO_PUBLIC_SUPABASE_URL --type string --value "https://abcd1234.supabase.co" --force
eas secret:create --name EXPO_PUBLIC_SUPABASE_ANON_KEY --type string --value "eyJ..." --force
```

(Secrets de cuenta, no de proyecto: los perfiles `preview` y `production` comparten la app.)

## 4. Probar

1. `npm run dev` (Expo Go o emulador) → Pestaña Jugar → **Jugar online**.
2. Con el mismo teléfono o dos: **Partida rápida** llena los asientos vacíos con la máquina al cabo de
   20 s si no llega nadie; **Crear sala** te da un código de 5 letras para compartirla con tus amigos
   (podéis jugar de rivales o como pareja); **Unirse** con ese código.
3. Si cierras la app a mitad de partida y vuelves a **Partida rápida**, regresa a la sala donde estaba.

## Cómo funciona (resumen)

- El reparto es **determinista con la semilla**: el anfitrión elige una semilla, la manda en el evento
  `start` y cada teléfono rearma la partida con el mismo motor (`game/engine.ts`). Por la red solo viajan
  la semilla y la lista de jugadas (`play`/`pass`/`draw`), nada más.
- El **anfitrión** es la autoridad: valida cada jugada con `acceptsRequest`, la aplica, la guarda en
  `rooms.events` (`append_event` con control de versión) y la retransmite.
- **Reconexión**: cualquier teléfono rearma el estado leyendo el log de la fila (`rebuildMatch`).
- **Migración de anfitrión**: si el anfitrión se cae (sin presencia 12 s), el siguiente humano conectado
  llama a `claim_host` y sigue la partida con el mismo log.
- **Partida rápida**: `quick_match` entra en la primera sala pública en espera con sitio o crea una;
  el anfitrión arranca solo a los 20 s con la máquina en los asientos vacíos.
- Las salas sin anfitrión 30 minutos se borran solas (lo hace `quick_match` al pasar).

## Privacidad y trampas

- Las manos de los rivales **no viajan por la red**; cada teléfono las deriva de la semilla con el mismo
  algoritmo del motor y la interfaz nunca las enseña (igual que contra la máquina).
- Quien invierta en ingeniería inversa del protocolo podría derivar el reparto a partir de la semilla
  (es la contrapartida de no tener servidor). Para la v1 entre amigos está bien; si algún día hace falta
  privacidad fuerte o un marcador público, el paso siguiente es mover el reparto y la validación a una
  función de Postgres (mismo plan gratis).
- El online **no da monedas, ELO, retos ni logros**: así dos teléfonos no pueden farmear la economía.
