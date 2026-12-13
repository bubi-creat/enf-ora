import AsyncStorage from '@react-native-async-storage/async-storage';
import { HistoryEntry } from './types';

export const HISTORY_STORAGE_KEY = 'enf-history';
export const BACKEND_URL_STORAGE_KEY = 'enf-backend-url';
const ENV_BACKEND_URL = process.env.EXPO_PUBLIC_BACKEND_URL?.trim();
export const DEFAULT_BACKEND_URL = ENV_BACKEND_URL
  ? /^https?:\/\//i.test(ENV_BACKEND_URL)
    ? ENV_BACKEND_URL.replace(/\/+$/, '')
    : `http://${ENV_BACKEND_URL.replace(/\/+$/, '')}`
  : 'http://127.0.0.1:8000';
const MAX_HISTORY_ITEMS = 50;

export function normalizeBackendUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return DEFAULT_BACKEND_URL;
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

export async function loadBackendUrl(): Promise<string> {
  try {
    const saved = await AsyncStorage.getItem(BACKEND_URL_STORAGE_KEY);
    if (!saved || !saved.trim()) {
      return DEFAULT_BACKEND_URL;
    }
    return normalizeBackendUrl(saved);
  } catch {
    return DEFAULT_BACKEND_URL;
  }
}

export async function saveBackendUrl(rawUrl: string): Promise<string> {
  const normalized = normalizeBackendUrl(rawUrl);
  await AsyncStorage.setItem(BACKEND_URL_STORAGE_KEY, normalized);
  return normalized;
}

export async function loadHistory(): Promise<HistoryEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (item): item is HistoryEntry =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as HistoryEntry).id === 'string' &&
        typeof (item as HistoryEntry).fileName === 'string',
    );
  } catch {
    return [];
  }
}

export async function saveHistoryItem(entry: HistoryEntry): Promise<HistoryEntry[]> {
  const current = await loadHistory();
  const filtered = current.filter((item) => item.id !== entry.id);
  const next = [entry, ...filtered].slice(0, MAX_HISTORY_ITEMS);
  await AsyncStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(next));
  return next;
}

export async function deleteHistoryItem(id: string): Promise<HistoryEntry[]> {
  const current = await loadHistory();
  const next = current.filter((item) => item.id !== id);
  await AsyncStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(next));
  return next;
}

export async function clearHistory(): Promise<void> {
  await AsyncStorage.removeItem(HISTORY_STORAGE_KEY);
}
