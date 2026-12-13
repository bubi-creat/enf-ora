import React from 'react';
import {
  Pressable,
  StyleProp,
  StyleSheet,
  Text,
  View,
  ViewStyle,
} from 'react-native';

export const THEME = {
  navy: '#0b1e3a',
  navyLight: '#132c52',
  navyBorder: '#1f4275',
  primary: '#2563eb',
  primaryPressed: '#1d4ed8',
  primarySoft: '#eff6ff',
  surface: '#ffffff',
  background: '#f1f5f9',
  text: '#0f172a',
  textMuted: '#475569',
  textOnDark: '#ffffff',
  textOnDarkMuted: '#cbd5e1',
  border: '#cbd5e1',
  borderLight: '#e2e8f0',
  success: '#16a34a',
  successBg: '#dcfce7',
  successText: '#166534',
  warning: '#d97706',
  warningBg: '#fef3c7',
  warningText: '#92400e',
  danger: '#dc2626',
  dangerBg: '#fee2e2',
  dangerText: '#991b1b',
  neutralBg: '#e2e8f0',
  neutralText: '#334155',
} as const;

export type BadgeTone = 'high' | 'medium' | 'low' | 'neutral';

interface BadgeProps {
  label: string;
  tone?: BadgeTone;
}

export function Badge({ label, tone = 'neutral' }: BadgeProps) {
  const palette = {
    high: { bg: THEME.successBg, fg: THEME.successText },
    medium: { bg: THEME.warningBg, fg: THEME.warningText },
    low: { bg: THEME.dangerBg, fg: THEME.dangerText },
    neutral: { bg: THEME.neutralBg, fg: THEME.neutralText },
  }[tone];

  return (
    <View style={[styles.badge, { backgroundColor: palette.bg }]}>
      <Text style={[styles.badgeText, { color: palette.fg }]}>{label}</Text>
    </View>
  );
}

// Signal-quality traffic light (Codex's proposal in the team meeting):
// shows at a glance whether the ENF signal is strong enough for a
// reliable dating. Thresholds mirror the backend three-band rule:
// SNR < 6 dB = below the minimum-signal floor (red), 6-12 dB = weak
// (amber), > 12 dB = good (green).
export function SignalTrafficLight({
  snrDb,
  dark = false,
}: {
  snrDb: number | null;
  dark?: boolean;
}) {
  const level =
    snrDb === null ? 'unknown' : snrDb < 6 ? 'red' : snrDb <= 12 ? 'amber' : 'green';
  const label =
    level === 'unknown'
      ? 'Qualità del segnale: in misura…'
      : level === 'red'
        ? `Segnale debole (${snrDb?.toFixed(1)} dB): datazione affidabile improbabile`
        : level === 'amber'
          ? `Segnale discreto (${snrDb?.toFixed(1)} dB): possibile stima incerta`
          : `Segnale buono (${snrDb?.toFixed(1)} dB): datazione affidabile possibile`;
  const dot = (active: boolean, color: string) => ({
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: active ? color : dark ? '#334155' : '#e2e8f0',
  });
  return (
    <View style={styles.trafficRow}>
      <View style={styles.trafficDots}>
        <View style={dot(level === 'red', THEME.danger)} />
        <View style={dot(level === 'amber', THEME.warning)} />
        <View style={dot(level === 'green', THEME.success)} />
      </View>
      <Text
        style={[
          styles.trafficLabel,
          { color: dark ? THEME.textOnDark : THEME.text },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

interface CardProps {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  dark?: boolean;
}

export function Card({ children, style, dark = false }: CardProps) {
  return (
    <View style={[styles.card, dark && styles.cardDark, style]}>{children}</View>
  );
}

interface ButtonProps {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
}

export function AppButton({
  title,
  onPress,
  disabled = false,
  style,
  variant = 'primary',
}: ButtonProps) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      style={({ pressed }) => [
        styles.buttonBase,
        variant === 'primary' && styles.buttonPrimary,
        variant === 'secondary' && styles.buttonSecondary,
        variant === 'danger' && styles.buttonDanger,
        variant === 'ghost' && styles.buttonGhost,
        pressed && !disabled && styles.buttonPressed,
        disabled && styles.buttonDisabled,
        style,
      ]}
    >
      <Text
        style={[
          styles.buttonTextBase,
          variant === 'primary' && styles.buttonTextPrimary,
          variant === 'secondary' && styles.buttonTextSecondary,
          variant === 'danger' && styles.buttonTextDanger,
          variant === 'ghost' && styles.buttonTextGhost,
          disabled && styles.buttonTextDisabled,
        ]}
      >
        {title}
      </Text>
    </Pressable>
  );
}

interface ProgressBarProps {
  progress: number; // 0..1
  label?: string;
}

export function ProgressBar({ progress, label }: ProgressBarProps) {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  const percent = Math.round(clamped * 100);

  return (
    <View style={styles.progressContainer}>
      {label ? (
        <View style={styles.progressHeader}>
          <Text style={styles.progressLabel}>{label}</Text>
          <Text style={styles.progressPercent}>{percent}%</Text>
        </View>
      ) : null}
      <View
        style={styles.progressTrack}
        accessibilityRole="progressbar"
        accessibilityValue={{ min: 0, max: 100, now: percent }}
      >
        <View style={[styles.progressFill, { width: `${percent}%` }]} />
      </View>
    </View>
  );
}

interface BarChartProps {
  values: number[];
  matchedReference?: number[];
  nominalHz?: number;
  maxBars?: number;
}

const CHART_HEIGHT = 96;

function downsampleValues(values: number[], maxBars: number): number[] {
  const valid = values.filter((v) => Number.isFinite(v));
  if (valid.length <= maxBars) {
    return valid;
  }
  const sampled: number[] = [];
  const step = valid.length / maxBars;
  for (let i = 0; i < maxBars; i += 1) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end && j < valid.length; j += 1) {
      sum += valid[j];
      count += 1;
    }
    sampled.push(count > 0 ? sum / count : valid[start]);
  }
  return sampled;
}

export function BarChart({
  values,
  matchedReference,
  nominalHz = 50,
  maxBars = 120,
}: BarChartProps) {
  const bars = downsampleValues(values, maxBars);

  if (bars.length === 0) {
    return (
      <View style={styles.chartEmpty}>
        <Text style={styles.chartEmptyText}>
          Nessun campione ENF disponibile per il grafico.
        </Text>
      </View>
    );
  }

  let minVal = bars[0];
  let maxVal = bars[0];
  for (const v of bars) {
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const span = maxVal - minVal;
  const effectiveSpan = span > 1e-6 ? span : 0.02;

  const refCount = matchedReference?.length ?? 0;

  return (
    <View style={styles.chartWrapper}>
      <View style={styles.chartAxisRow}>
        <Text style={styles.chartAxisText}>
          Min {minVal.toFixed(3)} Hz
        </Text>
        <Text style={styles.chartAxisText}>
          Nominale {nominalHz} Hz
        </Text>
        <Text style={styles.chartAxisText}>
          Max {maxVal.toFixed(3)} Hz
        </Text>
      </View>
      <View style={styles.chartPlot}>
        {bars.map((val, idx) => {
          const normalized = span > 1e-6 ? (val - minVal) / effectiveSpan : 0.5;
          const heightPx = Math.max(4, Math.round(6 + normalized * (CHART_HEIGHT - 10)));
          return (
            <View
              key={idx}
              style={[
                styles.chartBar,
                { height: heightPx },
              ]}
            />
          );
        })}
      </View>
      <Text style={styles.chartCaption}>
        Traccia ENF estratta ({values.length} s a 1 Hz
        {values.length > bars.length ? `, ridotta a ${bars.length} barre` : ''}).
        {refCount > 0
          ? ` Sovrapposizione calcolata su ${refCount} campioni di riferimento ufficiale.`
          : ''}
      </Text>
    </View>
  );
}

interface ScreenHeaderProps {
  title: string;
  onBack?: () => void;
  rightSlot?: React.ReactNode;
}

export function ScreenHeader({ title, onBack, rightSlot }: ScreenHeaderProps) {
  return (
    <View style={styles.header}>
      <View style={styles.headerLeft}>
        {onBack ? (
          <Pressable
            onPress={onBack}
            accessibilityRole="button"
            accessibilityLabel="Torna indietro"
            style={({ pressed }) => [
              styles.backBtn,
              pressed && styles.backBtnPressed,
            ]}
          >
            <Text style={styles.backBtnText}>← Indietro</Text>
          </Pressable>
        ) : null}
        <Text style={styles.headerTitle} numberOfLines={1}>
          {title}
        </Text>
      </View>
      {rightSlot ? <View>{rightSlot}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: THEME.surface,
    borderRadius: 16,
    padding: 18,
    borderWidth: 1,
    borderColor: THEME.borderLight,
    shadowColor: '#0b1e3a',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 2,
  },
  cardDark: {
    backgroundColor: THEME.navyLight,
    borderColor: THEME.navyBorder,
  },
  badge: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
  },
  trafficRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  trafficDots: {
    flexDirection: 'row',
    gap: 5,
  },
  trafficLabel: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 18,
  },
  badgeText: {
    fontSize: 13,
    fontWeight: '700',
  },
  buttonBase: {
    minHeight: 48,
    borderRadius: 12,
    paddingHorizontal: 18,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonPrimary: {
    backgroundColor: THEME.primary,
  },
  buttonSecondary: {
    backgroundColor: THEME.surface,
    borderWidth: 1.5,
    borderColor: THEME.navy,
  },
  buttonDanger: {
    backgroundColor: THEME.danger,
  },
  buttonGhost: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: THEME.border,
  },
  buttonPressed: {
    opacity: 0.85,
  },
  buttonDisabled: {
    opacity: 0.45,
  },
  buttonTextBase: {
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
  },
  buttonTextPrimary: {
    color: '#ffffff',
  },
  buttonTextSecondary: {
    color: THEME.navy,
  },
  buttonTextDanger: {
    color: '#ffffff',
  },
  buttonTextGhost: {
    color: THEME.text,
  },
  buttonTextDisabled: {
    color: '#e2e8f0',
  },
  progressContainer: {
    width: '100%',
  },
  progressHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  progressLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: THEME.text,
  },
  progressPercent: {
    fontSize: 14,
    fontWeight: '700',
    color: THEME.primary,
  },
  progressTrack: {
    height: 10,
    backgroundColor: THEME.borderLight,
    borderRadius: 999,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: THEME.primary,
    borderRadius: 999,
  },
  chartWrapper: {
    marginTop: 8,
  },
  chartAxisRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  chartAxisText: {
    fontSize: 11,
    color: THEME.textMuted,
    fontVariant: ['tabular-nums'],
  },
  chartPlot: {
    height: CHART_HEIGHT,
    backgroundColor: '#f8fafc',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: THEME.borderLight,
    paddingHorizontal: 6,
    paddingVertical: 4,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 1,
  },
  chartBar: {
    flex: 1,
    minWidth: 1,
    backgroundColor: THEME.primary,
    borderTopLeftRadius: 2,
    borderTopRightRadius: 2,
  },
  chartCaption: {
    marginTop: 6,
    fontSize: 12,
    lineHeight: 17,
    color: THEME.textMuted,
  },
  chartEmpty: {
    padding: 14,
    backgroundColor: '#f8fafc',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: THEME.borderLight,
  },
  chartEmptyText: {
    fontSize: 13,
    color: THEME.textMuted,
  },
  header: {
    backgroundColor: THEME.navy,
    paddingHorizontal: 16,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#ffffff',
    flexShrink: 1,
  },
  backBtn: {
    minHeight: 40,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: THEME.navyLight,
    borderWidth: 1,
    borderColor: THEME.navyBorder,
    justifyContent: 'center',
  },
  backBtnPressed: {
    opacity: 0.75,
  },
  backBtnText: {
    color: '#ffffff',
    fontSize: 14,
    fontWeight: '600',
  },
});
