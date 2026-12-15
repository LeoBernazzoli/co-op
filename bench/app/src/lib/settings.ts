import type { Density, Settings, SortKey } from '../types';

export const SETTINGS_STORAGE_KEY = 'folio.settings';

export const DEFAULT_SETTINGS: Settings = {
  displayName: 'Guest',
  density: 'comfortable',
  defaultSort: 'updatedAt',
  showOwner: true,
};

const DENSITIES: readonly Density[] = ['comfortable', 'compact'];
const SORT_KEYS: readonly SortKey[] = ['title', 'updatedAt', 'sizeBytes'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lays an untrusted value (parsed JSON, for example) over the defaults, dropping anything invalid. */
export function normalizeSettings(value: unknown): Settings {
  if (!isRecord(value)) return { ...DEFAULT_SETTINGS };
  const settings = { ...DEFAULT_SETTINGS };
  if (typeof value.displayName === 'string' && value.displayName.trim() !== '') {
    settings.displayName = value.displayName.trim();
  }
  if (DENSITIES.includes(value.density as Density)) {
    settings.density = value.density as Density;
  }
  if (SORT_KEYS.includes(value.defaultSort as SortKey)) {
    settings.defaultSort = value.defaultSort as SortKey;
  }
  if (typeof value.showOwner === 'boolean') {
    settings.showOwner = value.showOwner;
  }
  return settings;
}

export function loadSettings(storage: Pick<Storage, 'getItem'>): Settings {
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    return raw === null ? { ...DEFAULT_SETTINGS } : normalizeSettings(JSON.parse(raw));
  } catch {
    // Corrupt JSON or storage blocked by the browser: fall back to the defaults.
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(storage: Pick<Storage, 'setItem'>, settings: Settings): void {
  try {
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Quota exceeded or storage blocked: the settings still apply for this visit.
  }
}
