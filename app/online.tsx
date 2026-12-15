import { StyleSheet, View } from 'react-native';
import { COLORS } from '@/game/config';
import { OnlineLobby } from '@/components/online/OnlineLobby';

// Lobby del multijugador (el provider de la sala vive en la raíz, en app/_layout.tsx).
export default function OnlineRoute() {
  return (
    <View style={styles.root}>
      <OnlineLobby />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
});
