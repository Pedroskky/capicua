// La mesa online: monta GameScreen con la sala del contexto (misma pantalla de siempre, dirigida por los
// eventos de la red). Si la sala se disuelve (salir, caída), vuelve al lobby.
import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { COLORS } from '@/game/config';
import { SkiaGate } from '@/components/game/SkiaGate';
import { useOnline } from '@/components/online/OnlineProvider';
import { t } from '@/lib/i18n';

const loadGameScreen = () => import('@/components/game/GameScreen');

export default function OnlineGameRoute() {
  const router = useRouter();
  const online = useOnline();

  useEffect(() => {
    if (online.phase === 'idle') router.replace('/online');
  }, [online.phase, router]);

  if (online.phase === 'idle') return <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.root} />;

  if (!online.match) {
    return (
      <SafeAreaView edges={['top', 'left', 'right', 'bottom']} style={styles.root}>
        <View style={styles.waiting}>
          <Text>{t('online.connecting')}</Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <View style={styles.root}>
      <SkiaGate getComponent={loadGameScreen} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  waiting: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
