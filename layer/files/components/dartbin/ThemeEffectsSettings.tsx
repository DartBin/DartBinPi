"use client";

import { useI18n } from "@/hooks/useI18n";
import {
  setThemeEffectEnabled,
  setThemeEffectLevel,
  themeEffects,
  useThemeEffectEnabled,
  useThemeEffectLevel,
  type ThemeEffect,
} from "@/lib/dartbin/theme-effects";
import { ConfigSwitch } from "../SettingsUi";

function ThemeEffectRow({ effect }: { effect: ThemeEffect }) {
  const { locale } = useI18n();
  const enabled = useThemeEffectEnabled(effect);
  const level = useThemeEffectLevel(effect);
  const label = effect.labels[locale] ?? effect.labels.en;
  const levelLabel = effect.levelLabels?.[locale] ?? effect.levelLabels?.en ?? label;

  return (
    <>
      <div className="settings-chat-option settings-chat-switch-option">
        <span>{label}</span>
        <ConfigSwitch
          label={label}
          checked={enabled}
          onChange={(value) => setThemeEffectEnabled(effect, value)}
        />
      </div>
      {enabled && effect.levels && effect.levels.length > 0 && (
        <div className="settings-chat-option settings-chat-switch-option" role="radiogroup" aria-label={levelLabel}>
          <span>{levelLabel}</span>
          <div className="settings-send-mode-options">
            {effect.levels.map((option) => (
              <label key={option.value} className="settings-send-mode-option">
                <input
                  type="radio"
                  name={`theme-effect-level-${effect.id}`}
                  value={option.value}
                  checked={level === option.value}
                  onChange={() => setThemeEffectLevel(effect, option.value)}
                  className="sr-only"
                />
                <span className="settings-send-mode-label">{option.labels[locale] ?? option.labels.en}</span>
              </label>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

export function ThemeEffectsSettings() {
  if (!themeEffects.length) return null;
  return (
    <div className="settings-chat-options db-theme-effects">
      {themeEffects.map((effect) => <ThemeEffectRow key={effect.id} effect={effect} />)}
    </div>
  );
}
