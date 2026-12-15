import { Button } from '../components/Button';
import { useSettings } from '../hooks/useSettings';
import { SORT_KEYS, SORT_LABELS } from '../lib/sort';
import type { Density, SortKey } from '../types';

const DENSITY_OPTIONS: ReadonlyArray<{ value: Density; label: string }> = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
];

export function SettingsPage() {
  const { settings, updateSettings, resetSettings } = useSettings();

  return (
    <section className="page page--narrow">
      <h1 className="page__title">Settings</h1>

      <form className="form" onSubmit={(event) => event.preventDefault()}>
        <fieldset className="form__section">
          <legend className="form__legend">Profile</legend>
          <div className="form__field">
            <label className="form__label" htmlFor="settings-display-name">
              Display name
            </label>
            <input
              id="settings-display-name"
              className="input"
              type="text"
              value={settings.displayName}
              aria-describedby="settings-display-name-hint"
              onChange={(event) => updateSettings({ displayName: event.target.value })}
            />
            <span id="settings-display-name-hint" className="form__hint">
              Shown as the owner of documents you create.
            </span>
          </div>
        </fieldset>

        <fieldset className="form__section">
          <legend className="form__legend">Document list</legend>
          <label className="form__field">
            <span className="form__label">Default sort</span>
            <select
              className="select"
              value={settings.defaultSort}
              onChange={(event) => updateSettings({ defaultSort: event.target.value as SortKey })}
            >
              {SORT_KEYS.map((key) => (
                <option key={key} value={key}>
                  {SORT_LABELS[key]}
                </option>
              ))}
            </select>
          </label>

          <div className="form__field" role="radiogroup" aria-label="Row density">
            <span className="form__label">Row density</span>
            {DENSITY_OPTIONS.map((option) => (
              <label key={option.value} className="form__choice">
                <input
                  type="radio"
                  name="density"
                  value={option.value}
                  checked={settings.density === option.value}
                  onChange={() => updateSettings({ density: option.value })}
                />
                {option.label}
              </label>
            ))}
          </div>

          <label className="form__choice">
            <input
              type="checkbox"
              checked={settings.showOwner}
              onChange={(event) => updateSettings({ showOwner: event.target.checked })}
            />
            Show the owner column
          </label>
        </fieldset>

        <div className="form__actions">
          <Button variant="secondary" onClick={resetSettings}>
            Reset to defaults
          </Button>
        </div>
      </form>
    </section>
  );
}
