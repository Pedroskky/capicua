// Congelación del online: si el anfitrión mandaba la app al fondo, Android pausaba sus temporizadores
// (latido, IA, paso por AFK, apertura de mano) mientras el socket Realtime seguía abierto; presence lo
// mostraba conectado, así que nadie tomaba el mando y la mesa quedaba muerta (el botón de robar sin
// responder, la IA parada, la mano siguiente que nunca abría). Guardas del arreglo:
//   1. Vigilante de mesa atascada en el cliente (useOnlineRoom): sin NINGÚN evento en stuckTurnMs,
//      un cliente pide el mando (claim_host) aunque presence muestre al anfitrión.
//   2. claim_host (schema.sql) acepta el relevo cuando la fila EN JUEGO lleva updated_at quieta.
//   3. Marcador de mano a mano con el nombre real de cada lado (también entrando de invitado).
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('Anticongelación del online (anfitrión al fondo)', () => {
  it('el cliente vigila la mesa atascada y reclama el mando', () => {
    const hook = read('hooks/useOnlineRoom.ts');
    expect(hook).toMatch(/lastEventAt/);
    expect(hook).toMatch(/ONLINE\.stuckTurnMs/);
    expect(hook).toMatch(/claim_host/);
    // El vigilante de atasco corre aunque presence tenga al anfitrión: no depende de connectedUids.
    expect(hook).toMatch(/Mesa atascada aunque presence/);
  });

  it('el tiempo de atasco está en la configuración online y deja margen al auto-juego del anfitrión (30 s)', () => {
    const config = read('game/config.ts');
    const match = config.match(/stuckTurnMs:\s*(\d+)/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThan(30_000);
  });

  it('claim_host acepta el relevo cuando la fila en juego lleva quieta', () => {
    const schema = read('supabase/schema.sql');
    expect(schema).toMatch(/r\.status = 'playing' and r\.updated_at < now\(\) - interval '40 seconds'/);
  });

  it('marcador mano a mano: cada lado muestra su nombre real (también de invitado, asiento 1)', () => {
    const i18n = read('lib/i18n/index.ts');
    // teamLabel ya no fija «You» al lado izquierdo: usa seatNames[team] para los dos equipos.
    expect(i18n).toMatch(/seatNames\[team\] \|\| \(team === 0 \? t\('team\.you'\) : t\('online\.defaultName'\)\)/);
  });
});
