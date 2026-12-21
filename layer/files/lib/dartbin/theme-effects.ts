"use client";

import { useSyncExternalStore } from "react";
import type { Locale } from "@/lib/i18n/types";

export type LocalizedText = Partial<Record<Locale, string>> & { en: string };

export interface ThemeEffectLevel {
  value: number;
  labels: LocalizedText;
}

export interface ThemeEffect {
  id: string;
  labels: LocalizedText;
  defaultEnabled: () => boolean;
  levelLabels?: LocalizedText;
  levels?: readonly ThemeEffectLevel[];
  defaultLevel?: number;
}

export const themeEffects: readonly ThemeEffect[] = [];

const storagePrefix = "dartbin:theme-effect:";
const levelStoragePrefix = "dartbin:theme-effect-level:";
const changeEvent = "dartbin-theme-effects-change";
const temporaryPreferences = new Map<string, boolean>();
const temporaryLevels = new Map<string, number>();

function subscribe(listener: () => void) {
  window.addEventListener(changeEvent, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(changeEvent, listener);
    window.removeEventListener("storage", listener);
  };
}

export function setThemeEffectEnabled(effect: ThemeEffect, enabled: boolean) {
  try {
    window.localStorage.setItem(storagePrefix + effect.id, String(enabled));
    temporaryPreferences.delete(effect.id);
  } catch {
    temporaryPreferences.set(effect.id, enabled);
  }
  window.dispatchEvent(new Event(changeEvent));
}

function readEnabled(effect: ThemeEffect) {
  const temporary = temporaryPreferences.get(effect.id);
  if (temporary !== undefined) return temporary;
  try {
    const value = window.localStorage.getItem(storagePrefix + effect.id);
    if (value === "true" || value === "false") return value === "true";
  } catch {
    // The default still applies when client storage is unavailable.
  }
  return effect.defaultEnabled();
}

export function useThemeEffectEnabled(effect: ThemeEffect) {
  return useSyncExternalStore(subscribe, () => readEnabled(effect), () => false);
}

function fallbackLevel(effect: ThemeEffect): number {
  return effect.defaultLevel ?? effect.levels?.[0]?.value ?? 1;
}

function normalizeLevel(effect: ThemeEffect, candidate: number): number {
  if (!effect.levels?.length) return fallbackLevel(effect);
  return effect.levels.some((option) => option.value === candidate) ? candidate : fallbackLevel(effect);
}

export function setThemeEffectLevel(effect: ThemeEffect, level: number) {
  const normalized = normalizeLevel(effect, level);
  try {
    window.localStorage.setItem(levelStoragePrefix + effect.id, String(normalized));
    temporaryLevels.delete(effect.id);
  } catch {
    temporaryLevels.set(effect.id, normalized);
  }
  window.dispatchEvent(new Event(changeEvent));
}

function readLevel(effect: ThemeEffect): number {
  const temporary = temporaryLevels.get(effect.id);
  if (temporary !== undefined) return normalizeLevel(effect, temporary);
  try {
    const raw = window.localStorage.getItem(levelStoragePrefix + effect.id);
    if (raw !== null) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) return normalizeLevel(effect, parsed);
    }
  } catch {
    // The default still applies when client storage is unavailable.
  }
  return fallbackLevel(effect);
}

export function useThemeEffectLevel(effect: ThemeEffect): number {
  return useSyncExternalStore(subscribe, () => readLevel(effect), () => fallbackLevel(effect));
}
