import React from 'react';

export type PrefsToggleRowProps = {
  title: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
};

export function PrefsToggleRow({
  title,
  description,
  checked,
  onChange,
  disabled = false,
}: PrefsToggleRowProps): React.JSX.Element {
  return (
    <div className="velo-prefs-row">
      <div className="velo-prefs-row__copy">
        <p className="velo-prefs-row__title">{title}</p>
        <p className="velo-prefs-row__desc">{description}</p>
      </div>
      <div className="velo-prefs-row__control">
        <label className="preferences-switch velo-prefs-switch">
          <input
            className="preferences-switch__input"
            type="checkbox"
            checked={checked}
            onChange={(event) => onChange(event.target.checked)}
            disabled={disabled}
            aria-label={title}
          />
          <span className="preferences-switch__track" aria-hidden="true" />
        </label>
      </div>
    </div>
  );
}
