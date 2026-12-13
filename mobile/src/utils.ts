import { AnalysisResult, Candidate, ConfidenceLabel } from './types';

export const SUPPORTED_VIDEO_EXTENSIONS = [
  'mp4',
  'mov',
  'mkv',
  'webm',
  'avi',
  'm4v',
  '3gp',
  'mts',
  'm2ts',
  'ts',
  'mpg',
  'mpeg',
];

export const SUPPORTED_VIDEO_FORMATS_TEXT = 'mp4, mov, mkv, webm, avi, m4v, 3gp';

export function getBestCandidate(result: AnalysisResult | null | undefined): Candidate | undefined {
  if (!result) {
    return undefined;
  }
  return result.best ?? result.candidates?.[0];
}

export function isResultCredible(result: AnalysisResult | null | undefined): boolean {
  if (!result) {
    return false;
  }
  // The backend three-band verdict is authoritative when present: an
  // "uncertain" band result must be shown as an uncertain estimate even
  // if the legacy confidence score dips below 0.5.
  if (result.segment?.band) {
    return result.segment.band !== 'rejected' && !!getBestCandidate(result);
  }
  if (result.credible === false) {
    return false;
  }
  const best = getBestCandidate(result);
  if (!best) {
    return false;
  }
  return result.confidence >= 0.5 && best.correlation >= 0.75;
}

// Three-band rule: confirmed date / uncertain estimate (confidence shown) /
// rejected (honest no-signal state). Uses the backend band when present.
export function getResultBand(
  result: AnalysisResult | null | undefined,
): 'confirmed' | 'uncertain' | 'rejected' {
  if (!result) {
    return 'rejected';
  }
  if (result.segment?.band) {
    return result.segment.band;
  }
  const best = getBestCandidate(result);
  if (!best || result.credible === false) {
    return 'rejected';
  }
  const rmseMhz = best.rmse_hz * 1000;
  const consensus = result.segment?.consensus ?? 0;
  if ((result.extracted?.snr_db ?? 99) < 6) {
    return 'rejected';
  }
  if (
    best.correlation >= 0.9 &&
    rmseMhz <= 8 &&
    (consensus >= 2 || best.correlation >= 0.97) &&
    !result.ambiguous
  ) {
    return 'confirmed';
  }
  if (best.correlation >= 0.75 && rmseMhz <= 15) {
    return 'uncertain';
  }
  return 'rejected';
}

// Signal-quality indicator 0..1 from measured SNR, segment consensus,
// correlation and RMSE. A rejected band caps the score so a loud but
// unusable signal never looks "good".
export function signalQuality(result: AnalysisResult | null | undefined): number {
  if (!result) {
    return 0;
  }
  const snr = result.extracted?.snr_db ?? 0;
  const snrScore = Math.min(1, Math.max(0, snr / 25));
  const consensus = result.segment?.consensus ?? 0;
  const consensusScore = Math.min(1, consensus / 3);
  const best = getBestCandidate(result);
  const corrScore = best ? Math.min(1, Math.max(0, best.correlation)) : 0;
  const rmseMhz = best ? best.rmse_hz * 1000 : 30;
  const rmseScore = Math.min(1, Math.max(0, 1 - rmseMhz / 30));
  let score = 0.3 * snrScore + 0.2 * consensusScore + 0.3 * corrScore + 0.2 * rmseScore;
  const band = getResultBand(result);
  if (band === 'rejected') {
    score = Math.min(score, 0.3);
  }
  if (result.ambiguous) {
    score *= 0.85;
  }
  return Math.round(score * 100) / 100;
}

export function parseUtcTimestamp(utcStr: string | undefined | null): Date | null {
  if (!utcStr) {
    return null;
  }
  const trimmed = utcStr.trim();
  const match = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:\s*UTC|Z)?$/i,
  );
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }
  const fallback = new Date(trimmed);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

export function formatItalianDateTime(
  utcStr?: string | null,
  fallbackLocal?: string | null,
): string {
  const parsed = parseUtcTimestamp(utcStr);
  if (parsed) {
    try {
      return new Intl.DateTimeFormat('it-IT', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }).format(parsed);
    } catch {
      return fallbackLocal || utcStr || '';
    }
  }
  return fallbackLocal || utcStr || 'Data non disponibile';
}

export function formatItalianShortDate(isoStr: string): string {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) {
    return isoStr;
  }
  try {
    return new Intl.DateTimeFormat('it-IT', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(d);
  } catch {
    return isoStr;
  }
}

export function formatBytes(bytes?: number | null): string {
  if (bytes === undefined || bytes === null || bytes <= 0) {
    return 'Dimensione sconosciuta';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb.toFixed(1)} MB`;
  }
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatDuration(seconds?: number | null): string {
  if (seconds === undefined || seconds === null || seconds <= 0 || Number.isNaN(seconds)) {
    return '';
  }
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins === 0) {
    return `${secs} s`;
  }
  return `${mins} min ${secs.toString().padStart(2, '0')} s`;
}

export function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export function formatRmseMhz(rmseHz: number): string {
  return `${(rmseHz * 1000).toFixed(1)} mHz`;
}

export function translateConfidence(
  label?: ConfidenceLabel | null,
  credible = true,
): { text: string; tone: 'high' | 'medium' | 'low' | 'neutral' } {
  if (!credible) {
    return { text: 'Non stimabile', tone: 'neutral' };
  }
  switch (label) {
    case 'High':
      return { text: 'Alta', tone: 'high' };
    case 'Medium':
      return { text: 'Media', tone: 'medium' };
    case 'Low':
      return { text: 'Bassa', tone: 'low' };
    default:
      return { text: 'Non stimabile', tone: 'neutral' };
  }
}

export function translateModality(modality: 'visual' | 'audio'): string {
  return modality === 'visual' ? 'Luce / sfarfallio (visivo)' : 'Ronzio audio della rete';
}

export function isSupportedVideoFile(name?: string | null, mimeType?: string | null): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith('video/')) {
    return true;
  }
  if (!name) {
    return false;
  }
  const parts = name.toLowerCase().split('.');
  if (parts.length < 2) {
    return !mimeType;
  }
  const ext = parts[parts.length - 1];
  return SUPPORTED_VIDEO_EXTENSIONS.includes(ext);
}

export function mapNoSignalReason(
  result?: AnalysisResult | null,
  errorMsg?: string | null,
): string {
  if (result?.no_signal_reason && result.no_signal_reason.trim().length > 0) {
    return result.no_signal_reason.trim();
  }

  const combined = [errorMsg ?? '', ...(result?.warnings ?? [])]
    .join(' ')
    .toLowerCase();

  if (
    combined.includes('unsupported') ||
    combined.includes('format') ||
    combined.includes('codec') ||
    combined.includes('decode') ||
    combined.includes('invalid data') ||
    combined.includes('not a video') ||
    combined.includes('ffmpeg') ||
    combined.includes('415')
  ) {
    return `Formato video non supportato o file non leggibile. Usa un video nei formati supportati: ${SUPPORTED_VIDEO_FORMATS_TEXT}.`;
  }

  if (
    combined.includes('short') ||
    combined.includes('duration') ||
    combined.includes('breve') ||
    combined.includes('too few')
  ) {
    return 'Il video è troppo corto per confrontare la variazione di frequenza con i dati ufficiali della rete elettrica.';
  }

  if (
    combined.includes('no hum') ||
    combined.includes('no signal') ||
    combined.includes('no enf') ||
    combined.includes('flicker') ||
    combined.includes('snr') ||
    combined.includes('silent') ||
    combined.includes('noise')
  ) {
    return 'Nel video non si rileva il ronzio della rete elettrica né lo sfarfallio delle luci in modo abbastanza nitido per datare la registrazione.';
  }

  if (result) {
    const best = getBestCandidate(result);
    if (!best || best.correlation < 0.75 || result.confidence < 0.5) {
      return 'Il segnale estratto è troppo debole o ambiguo per determinare con sicurezza data e ora di registrazione.';
    }
  }

  if (errorMsg && errorMsg.trim().length > 0) {
    return `Impossibile completare l'analisi: ${errorMsg.trim()}`;
  }

  return 'Nel video non si rileva il ronzio della rete né lo sfarfallio delle luci con qualità sufficiente per stimare una data affidabile.';
}
