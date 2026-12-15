import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY, loadSettings, normalizeSettings, saveSettings } from './settings';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

describe('normalizeSettings', () => {
  it('returns the defaults for anything that is not an object', () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings('compact')).toEqual(DEFAULT_SETTINGS);
  });

  it('keeps valid fields and drops invalid ones', () => {
    expect(normalizeSettings({ density: 'compact', defaultSort: 'color', showOwner: 'yes' })).toEqual({
      ...DEFAULT_SETTINGS,
      density: 'compact',
    });
  });

  it('trims the display name and ignores an empty one', () => {
    expect(normalizeSettings({ displayName: '  Ada  ' }).displayName).toBe('Ada');
    expect(normalizeSettings({ displayName: '   ' }).displayName).toBe(DEFAULT_SETTINGS.displayName);
  });
});

describe('loadSettings / saveSettings', () => {
  it('round-trips through storage', () => {
    const storage = memoryStorage();
    const settings = { ...DEFAULT_SETTINGS, displayName: 'Grace', showOwner: false };
    saveSettings(storage, settings);
    expect(loadSettings(storage)).toEqual(settings);
  });

  it('falls back to the defaults when the stored value is corrupt', () => {
    const storage = memoryStorage({ [SETTINGS_STORAGE_KEY]: '{not json' });
    expect(loadSettings(storage)).toEqual(DEFAULT_SETTINGS);
  });
});
