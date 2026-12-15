import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from '../lib/settings';
import { renderWithSettings } from '../test/render';
import { SettingsPage } from './SettingsPage';

function storedSettings(): unknown {
  return JSON.parse(window.localStorage.getItem(SETTINGS_STORAGE_KEY) ?? 'null');
}

describe('SettingsPage', () => {
  it('starts from the defaults', () => {
    renderWithSettings(<SettingsPage />);
    expect(screen.getByLabelText('Display name')).toHaveValue(DEFAULT_SETTINGS.displayName);
    expect(screen.getByLabelText('Comfortable')).toBeChecked();
    expect(screen.getByLabelText('Show the owner column')).toBeChecked();
  });

  it('saves each change as it is made', async () => {
    renderWithSettings(<SettingsPage />);

    await userEvent.click(screen.getByLabelText('Compact'));
    await userEvent.click(screen.getByLabelText('Show the owner column'));
    await userEvent.selectOptions(screen.getByLabelText('Default sort'), 'title');

    expect(storedSettings()).toEqual({
      ...DEFAULT_SETTINGS,
      density: 'compact',
      showOwner: false,
      defaultSort: 'title',
    });
  });

  it('resets to the defaults', async () => {
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_SETTINGS, displayName: 'Margaret', density: 'compact' }),
    );
    renderWithSettings(<SettingsPage />);
    expect(screen.getByLabelText('Display name')).toHaveValue('Margaret');

    await userEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));

    expect(screen.getByLabelText('Display name')).toHaveValue(DEFAULT_SETTINGS.displayName);
    expect(storedSettings()).toEqual(DEFAULT_SETTINGS);
  });
});
