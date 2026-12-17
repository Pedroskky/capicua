// Lobby del multijugador: nombre, partida rápida (sala pública; en parejas se llena con la máquina al
// rato y en mano a mano espera a la otra persona), sala con código para los amigos y la sala en espera
// con sus asientos. Modo de mesa: parejas (4) o mano a mano (1 v 1 con pozo). Sin configuración de
// Supabase avisa con claridad y no se rompe.
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Crown, Globe, KeyRound, RefreshCw, Users, Wifi } from 'lucide-react-native';
import { ONLINE, COLORS } from '@/game/config';
import { fillWithAi } from '@/game/online/protocol';
import type { PairStyle, RoomMode, RoomSeat } from '@/game/online/types';
import { ActionButton } from '@/components/ui/ActionButton';
import { FONTS, shadowText } from '@/components/ui/theme';
import { useOnline, useOnlineName } from '@/components/online/OnlineProvider';
import { t } from '@/lib/i18n';
import { useSettings } from '@/hooks/useSettings';

function seatLabel(seat: number): string {
  if (seat === 0) return t('online.seatYou');
  if (seat === 2) return t('online.seatPartner');
  return t('online.seatRival');
}

export function OnlineLobby() {
  const router = useRouter();
  const online = useOnline();
  const { settings } = useSettings();
  const [name, saveName] = useOnlineName(t('online.defaultName'));
  const [mode, setMode] = useState<RoomMode>('partners');
  const [pairStyle, setPairStyle] = useState<PairStyle>('rivals');
  const [code, setCode] = useState('');
  const [, force] = useState(0);

  // Cuenta atrás del arranque automático de la partida rápida.
  useEffect(() => {
    if (online.autoStartAt === null) return;
    const timer = setInterval(() => force((n) => n + 1), 500);
    return () => clearInterval(timer);
  }, [online.autoStartAt]);

  // La partida empezó: a la mesa.
  useEffect(() => {
    if (online.phase === 'playing' && online.match) router.replace('/online-game');
  }, [online.phase, online.match, router]);

  const seatsPreview = useMemo<RoomSeat[]>(() => {
    if (online.room) return fillWithAi(online.room.mode, online.room.pairStyle, online.room.seats);
    return fillWithAi(mode, pairStyle, []);
  }, [online.room, mode, pairStyle]);

  const exit = () => {
    online.leave().catch(() => undefined);
    router.back();
  };

  const nameOf = (seat: RoomSeat): string => {
    if (seat.kind === 'ai') return t('online.aiSeat');
    if (seat.uid === online.uid) return name || t('online.defaultName');
    return seat.name || t('online.defaultName');
  };

  if (!online.enabled) {
    return (
      <SafeAreaView style={styles.root}>
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={[styles.title, shadowText]}>{t('online.title')}</Text>
          <View style={styles.card}>
            <Wifi size={28} color={COLORS.textMuted} />
            <Text style={styles.bigNotice}>{t('online.unavailable')}</Text>
            <Text style={styles.hint}>{t('online.unavailableHint')}</Text>
          </View>
          <ActionButton label={t('settings.back')} variant="secondary" onPress={() => router.back()} />
        </ScrollView>
      </SafeAreaView>
    );
  }

  // --- Sala en espera --------------------------------------------------------------------------
  if (online.room && (online.phase === 'waiting' || online.phase === 'connecting')) {
    const room = online.room;
    const connected = online.connectedUids;
    const seconds = online.autoStartAt ? Math.max(0, Math.ceil((online.autoStartAt - Date.now()) / 1000)) : null;
    const humansInRoom = room.seats.filter((s) => s.kind === 'human').length;
    return (
      <SafeAreaView style={styles.root}>
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.topRow}>
            <Pressable accessibilityRole="button" onPress={exit} style={({ pressed }) => [styles.back, pressed && styles.pressed]}>
              <Text style={styles.backText}>{t('settings.back')}</Text>
            </Pressable>
            <Text style={[styles.title, shadowText]}>{t('online.title')}</Text>
            <View style={styles.back} />
          </View>

          <View style={styles.card}>
            <Text style={styles.cardTitle}>
              {room.visibility === 'private' ? t('online.codeShare') : t('online.publicRoom')}
              {' · '}
              {room.mode === 'single' ? t('home.single') : t('home.partners')}
            </Text>
            <Text style={[styles.code, shadowText]}>{room.code}</Text>
            <Text style={styles.hint}>{t('online.codeHint')}</Text>
            {online.isHost && room.mode === 'partners' ? (
              <View style={styles.pairRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setPairStyle('rivals');
                    online.setPairStyle('rivals').catch(() => undefined);
                  }}
                  style={({ pressed }) => [styles.chip, room.pairStyle === 'rivals' && styles.chipOn, pressed && styles.pressed]}
                >
                  <Text style={[styles.chipText, room.pairStyle === 'rivals' && styles.chipTextOn]}>{t('online.rivals')}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setPairStyle('teammates');
                    online.setPairStyle('teammates').catch(() => undefined);
                  }}
                  style={({ pressed }) => [styles.chip, room.pairStyle === 'teammates' && styles.chipOn, pressed && styles.pressed]}
                >
                  <Text style={[styles.chipText, room.pairStyle === 'teammates' && styles.chipTextOn]}>{t('online.teammates')}</Text>
                </Pressable>
              </View>
            ) : (
              <Text style={styles.hint}>{online.isHost && room.mode === 'single' ? t('home.singleHint') : t('online.waitingHost')}</Text>
            )}
            {/* Salas de 3: en la mesa de parejas caben 3 personas y la máquina completa el cuarto asiento. */}
            {room.mode === 'partners' && humansInRoom >= 3 && (
              <Text style={styles.hint}>{t('online.roomOfThree', { n: humansInRoom })}</Text>
            )}
          </View>

          <View style={styles.card}>
            {seatsPreview.map((seat) => {
              const connectedNow = seat.kind === 'human' && connected.includes(seat.uid);
              return (
                <View key={seat.seat} style={styles.seatRow}>
                  <Text style={[styles.seatTag, seat.seat === 0 || seat.seat === 2 ? styles.seatUs : styles.seatThem]}>{seatLabel(seat.seat)}</Text>
                  <Text style={styles.seatName} numberOfLines={1}>
                    {nameOf(seat)}
                  </Text>
                  {seat.kind === 'human' ? (
                    <View style={[styles.dot, connectedNow && styles.dotOn]} />
                  ) : (
                    <Text style={styles.seatAi}>{t('online.aiTag')}</Text>
                  )}
                </View>
              );
            })}
          </View>

          {online.errorKey && (
            <Pressable onPress={online.dismissError} style={styles.errorBox}>
              <Text style={styles.errorText}>{t(online.errorKey)}</Text>
            </Pressable>
          )}

          {online.isHost ? (
            <>
              <ActionButton label={t('online.startNow')} icon={Users} onPress={() => online.startMatch().catch(() => undefined)} />
              {seconds !== null && <Text style={styles.countdown}>{t('online.quickCountdown', { n: seconds })}</Text>}
              <Text style={styles.hint}>{t('online.startAiHint')}</Text>
            </>
          ) : (
            <Text style={styles.bigNotice}>{t('online.waitingStart')}</Text>
          )}
        </ScrollView>
      </SafeAreaView>
    );
  }

  // --- Conectando ------------------------------------------------------------------------------
  if (online.phase === 'connecting') {
    return (
      <SafeAreaView style={styles.root}>
        <View style={styles.centerBox}>
          <RefreshCw size={30} color={COLORS.accent} />
          <Text style={styles.bigNotice}>{t('online.connecting')}</Text>
          {online.errorKey && (
            <Pressable onPress={online.dismissError} style={styles.errorBox}>
              <Text style={styles.errorText}>{t(online.errorKey)}</Text>
            </Pressable>
          )}
          <ActionButton label={t('settings.back')} variant="secondary" onPress={exit} />
        </View>
      </SafeAreaView>
    );
  }

  // --- Menú principal --------------------------------------------------------------------------
  return (
    <SafeAreaView style={styles.root}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.topRow}>
          <Pressable accessibilityRole="button" onPress={() => router.back()} style={({ pressed }) => [styles.back, pressed && styles.pressed]}>
            <Text style={styles.backText}>{t('settings.back')}</Text>
          </Pressable>
          <Text style={[styles.title, shadowText]}>{t('online.title')}</Text>
          <View style={styles.back} />
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('online.nameLabel')}</Text>
          <TextInput
            value={name}
            onChangeText={saveName}
            maxLength={ONLINE.codeLength + 11}
            placeholder={t('online.namePlaceholder')}
            placeholderTextColor={COLORS.textMuted}
            style={styles.input}
          />
          <View style={styles.pairRow}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setMode('partners')}
              style={({ pressed }) => [styles.chip, mode === 'partners' && styles.chipOn, pressed && styles.pressed]}
            >
              <Text style={[styles.chipText, mode === 'partners' && styles.chipTextOn]}>{t('home.partners')}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setMode('single')}
              style={({ pressed }) => [styles.chip, mode === 'single' && styles.chipOn, pressed && styles.pressed]}
            >
              <Text style={[styles.chipText, mode === 'single' && styles.chipTextOn]}>{t('home.single')}</Text>
            </Pressable>
          </View>
          {mode === 'partners' ? (
            <>
              <View style={styles.pairRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setPairStyle('rivals')}
                  style={({ pressed }) => [styles.chip, pairStyle === 'rivals' && styles.chipOn, pressed && styles.pressed]}
                >
                  <Text style={[styles.chipText, pairStyle === 'rivals' && styles.chipTextOn]}>{t('online.rivals')}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setPairStyle('teammates')}
                  style={({ pressed }) => [styles.chip, pairStyle === 'teammates' && styles.chipOn, pressed && styles.pressed]}
                >
                  <Text style={[styles.chipText, pairStyle === 'teammates' && styles.chipTextOn]}>{t('online.teammates')}</Text>
                </Pressable>
              </View>
              <Text style={styles.hint}>{t('online.pairHint')}</Text>
            </>
          ) : (
            <Text style={styles.hint}>{t('home.singleHint')}</Text>
          )}
        </View>

        <ActionButton
          label={t('online.quick')}
          icon={Globe}
          variant="primary"
          onPress={() => online.quickMatch(mode, pairStyle, settings.rules, settings.aiLevel, name).catch(() => undefined)}
        />
        <Text style={styles.modeHint}>{mode === 'partners' ? t('online.quickHint') : t('home.singleHint')}</Text>
        <ActionButton
          label={t('online.create')}
          icon={Crown}
          variant="secondary"
          onPress={() => online.createRoom('private', mode, pairStyle, settings.rules, settings.aiLevel, name).catch(() => undefined)}
        />
        <Text style={styles.modeHint}>{t('online.createHint')}</Text>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('online.joinTitle')}</Text>
          <View style={styles.joinRow}>
            <TextInput
              value={code}
              onChangeText={(next) => setCode(next.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, ONLINE.codeLength))}
              maxLength={ONLINE.codeLength}
              placeholder={t('online.joinCode')}
              placeholderTextColor={COLORS.textMuted}
              autoCapitalize="characters"
              style={[styles.input, styles.codeInput]}
            />
            <Pressable
              accessibilityRole="button"
              disabled={code.length < 3}
              onPress={() => online.joinByCode(code, name).catch(() => undefined)}
              style={({ pressed }) => [styles.joinGo, code.length < 3 && styles.off, pressed && styles.pressed]}
            >
              <KeyRound size={18} color={COLORS.accentText} />
              <Text style={styles.joinGoText}>{t('online.go')}</Text>
            </Pressable>
          </View>
        </View>

        {online.errorKey && (
          <Pressable onPress={online.dismissError} style={styles.errorBox}>
            <Text style={styles.errorText}>{t(online.errorKey)}</Text>
          </Pressable>
        )}
        <Text style={styles.modeHint}>{t('online.noCoins')}</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  content: {
    paddingHorizontal: 20,
    paddingBottom: 32,
    gap: 12,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
  },
  back: {
    minWidth: 70,
  },
  backText: {
    fontSize: 15,
    fontWeight: '800',
    color: COLORS.accent,
  },
  title: {
    fontFamily: FONTS.title,
    fontSize: 34,
    color: COLORS.accent,
    textAlign: 'center',
  },
  card: {
    padding: 14,
    borderRadius: 16,
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    gap: 10,
    alignItems: 'center',
  },
  cardTitle: {
    fontSize: 13,
    fontWeight: '800',
    color: COLORS.textMuted,
    textTransform: 'uppercase',
  },
  input: {
    alignSelf: 'stretch',
    minHeight: 46,
    borderRadius: 12,
    backgroundColor: COLORS.background,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    color: COLORS.text,
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
  },
  codeInput: {
    fontWeight: '900',
    letterSpacing: 6,
    fontSize: 20,
  },
  joinRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    alignSelf: 'stretch',
  },
  joinGo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 46,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: COLORS.accent,
  },
  joinGoText: {
    fontSize: 15,
    fontWeight: '900',
    color: COLORS.accentText,
  },
  off: {
    opacity: 0.4,
  },
  pairRow: {
    flexDirection: 'row',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 14,
    backgroundColor: COLORS.background,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
  },
  chipOn: {
    backgroundColor: COLORS.accent,
    borderColor: COLORS.accent,
  },
  chipText: {
    fontSize: 14,
    fontWeight: '800',
    color: COLORS.textMuted,
  },
  chipTextOn: {
    color: COLORS.accentText,
  },
  code: {
    fontFamily: FONTS.title,
    fontSize: 56,
    letterSpacing: 10,
    color: COLORS.accent,
  },
  seatRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    alignSelf: 'stretch',
  },
  seatTag: {
    fontSize: 12,
    fontWeight: '900',
    width: 82,
  },
  seatUs: {
    color: COLORS.us,
  },
  seatThem: {
    color: COLORS.them,
  },
  seatName: {
    flex: 1,
    fontSize: 15,
    fontWeight: '700',
    color: COLORS.text,
  },
  seatAi: {
    fontSize: 12,
    fontWeight: '800',
    color: COLORS.textMuted,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: COLORS.surfaceBorder,
  },
  dotOn: {
    backgroundColor: COLORS.us,
  },
  bigNotice: {
    fontSize: 16,
    fontWeight: '800',
    color: COLORS.text,
    textAlign: 'center',
    marginTop: 6,
  },
  hint: {
    fontSize: 13,
    color: COLORS.textMuted,
    textAlign: 'center',
    lineHeight: 18,
  },
  modeHint: {
    marginTop: -6,
    fontSize: 12,
    color: COLORS.textMuted,
    textAlign: 'center',
  },
  countdown: {
    fontSize: 14,
    fontWeight: '900',
    color: COLORS.accent,
  },
  errorBox: {
    alignSelf: 'stretch',
    padding: 12,
    borderRadius: 12,
    backgroundColor: COLORS.danger,
    alignItems: 'center',
  },
  errorText: {
    fontSize: 14,
    fontWeight: '800',
    color: COLORS.ivoryLight,
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
    padding: 24,
  },
  pressed: {
    opacity: 0.8,
  },
});
