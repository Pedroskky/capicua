// Identidad online: cuenta anónima de Supabase (un uid real, necesario para las reglas RLS de la sala)
// y el nombre con el que se juega. El nombre se guarda en el teléfono; el uid lo lleva Supabase.
// Todo en try/catch: si la red o Supabase fallan, la app sigue y el lobby muestra el aviso.
import { useEffect, useState } from 'react';
import { createStoredValue } from '@/lib/storedValue';
import { supabaseClient } from '@/lib/supabase';

/** Nombre elegido en el lobby (vacío = el del idioma: «Jugador»). */
export const onlineNameStore = createStoredValue<string>(
  'capicua.onlineName',
  '',
  (raw) => (typeof raw === 'string' ? raw.trim().slice(0, 16) : ''),
);

/**
 * Sesión anónima garantizada: devuelve el uid de Supabase del teléfono, creando la cuenta anónima si es
 * la primera vez. Null si no hay cliente configurado, no hay red o el anónimo está deshabilitado.
 */
export async function ensureAnonymousUid(): Promise<string | null> {
  const client = supabaseClient();
  if (!client) return null;
  try {
    const { data: current } = await client.auth.getSession();
    const existing = current.session?.user?.id;
    if (existing) return existing;
    const { data, error } = await client.auth.signInAnonymously();
    if (error) return null;
    return data.user?.id ?? null;
  } catch {
    return null;
  }
}

/** Nombre que se muestra si el jugador no eligió uno (lo arma la UI con i18n; aquí solo el corto). */
export function shortUid(uid: string): string {
  return uid.slice(0, 6);
}

export interface OnlineIdentity {
  uid: string | null;
  /** ¿Ya se intentó la sesión anónima? */
  ready: boolean;
}

/** Hook de la identidad: resuelve el uid una vez y avisa cuando está listo. */
export function useOnlineIdentity(): OnlineIdentity {
  const [state, setState] = useState<OnlineIdentity>({ uid: null, ready: false });
  useEffect(() => {
    let active = true;
    ensureAnonymousUid()
      .then((uid) => {
        if (active) setState({ uid, ready: true });
      })
      .catch(() => {
        if (active) setState({ uid: null, ready: true });
      });
    return () => {
      active = false;
    };
  }, []);
  return state;
}
