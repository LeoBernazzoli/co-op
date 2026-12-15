import { render, type RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { SettingsProvider } from '../hooks/useSettings';

/** Renders a component that reads settings, wrapped in the provider every page gets in the app. */
export function renderWithSettings(ui: ReactElement): RenderResult {
  return render(<SettingsProvider>{ui}</SettingsProvider>);
}
