// Contexto del multijugador online: monta useOnlineRoom una sola vez para toda la app (así la sala
// sobrevive al cambiar del lobby a la partida y volver). Sin configuración de Supabase expone enabled:
// false y la app funciona igual que siempre.
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useOnlineRoom, type OnlineApi } from '@/hooks/useOnlineRoom';
import { onlineNameStore, useOnlineIdentity } from '@/lib/onlineIdentity';

const OnlineContext = createContext<OnlineApi | null>(null);

export function OnlineProvider({ children }: { children: ReactNode }): ReactNode {
  const identity = useOnlineIdentity();
  const api = useOnlineRoom(identity.uid);
  return <OnlineContext.Provider value={api}>{children}</OnlineContext.Provider>;
}

/** La sala online actual (o una API deshabilitada si no hay configuración de Supabase). */
export function useOnline(): OnlineApi {
  const api = useContext(OnlineContext);
  if (api) return api;
  return disabledApi;
}

const disabledApi: OnlineApi = createDisabledApi();

function createDisabledApi(): OnlineApi {
  const never = () => Promise.resolve();
  return {
    enabled: false,
    phase: 'idle',
    room: null,
    uid: null,
    mySeat: null,
    isHost: false,
    match: null,
    connectedUids: [],
    remoteCall: null,
    awaitingReply: false,
    errorKey: null,
    noticeKey: null,
    autoStartAt: null,
    quickMatch: never,
    createRoom: never,
    joinByCode: never,
    startMatch: never,
    sendMove: () => undefined,
    sendNextHand: () => undefined,
    rematch: never,
    setPairStyle: never,
    leave: never,
    dismissError: () => undefined,
  };
}

/** Nombre guardado del jugador (para el lobby) sincronizado con el almacén. */
export function useOnlineName(fallback: string): [string, (name: string) => void] {
  const [name, setName] = useState(fallback);
  useEffect(() => {
    let active = true;
    onlineNameStore
      .load()
      .then((saved) => {
        if (active && saved) setName(saved);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  const save = useMemo(
    () =>
      (next: string) => {
        const clean = next.trim().slice(0, 16);
        setName(clean);
        onlineNameStore.save(clean).catch(() => undefined);
      },
    [onlineNameStore],
  );
  return [name, save];
}
