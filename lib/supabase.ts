// Cliente de Supabase para el multijugador online. Solo se crea si el proyecto está configurado con las
// variables EXPO_PUBLIC_SUPABASE_URL y EXPO_PUBLIC_SUPABASE_ANON_KEY (ver supabase/README.md).
// Sin configuración el juego funciona exactamente como siempre: el online queda deshabilitado con un
// aviso claro y nada de esto lanza al cargar el módulo (protección de arranque).
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface OnlineConfig {
  url: string;
  anonKey: string;
}

/** Lee y valida la configuración del proyecto de Supabase (null = online deshabilitado). */
export function onlineConfig(): OnlineConfig | null {
  let url = '';
  let anonKey = '';
  try {
    url = (process.env.EXPO_PUBLIC_SUPABASE_URL ?? '').trim();
    anonKey = (process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '').trim();
  } catch {
    return null;
  }
  if (!/^https?:\/\/.+/.test(url) || anonKey.length < 20) return null;
  return { url, anonKey };
}

/** ¿Hay proyecto de Supabase configurado para el online? */
export function onlineEnabled(): boolean {
  return onlineConfig() !== null;
}

let client: SupabaseClient | null = null;

/** Cliente único de Supabase (null si no hay configuración o no se pudo crear). */
export function supabaseClient(): SupabaseClient | null {
  if (client) return client;
  const config = onlineConfig();
  if (!config) return null;
  try {
    client = createClient(config.url, config.anonKey, {
      auth: {
        storage: AsyncStorage,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
      realtime: { params: { eventsPerSecond: 15 } },
    });
  } catch {
    client = null;
  }
  return client;
}

/** Solo para las pruebas: olvida el cliente creado. */
export function resetSupabaseClientForTest(): void {
  client = null;
}
