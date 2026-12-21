/** Local copy: pi-web 0.21's font-preferences keeps this guard private. */
function isFontFamily(value: unknown): value is string {
  return typeof value === "string" && value.length <= 120 && value === value.trim()
    && !/[\u0000-\u001f\u007f-\u009f"'\\,;:{}()<>\[\]\/]/.test(value);
}

export type InstalledFont = { family: string; names?: { lang: string; name: string }[] };

/** Keep native results bounded and safe for a single CSS font-family. */
export function normalizeInstalledFonts(input: unknown): InstalledFont[] {
  if (!Array.isArray(input)) throw new Error("Invalid installed font list");
  const fonts = new Map<string, InstalledFont>();
  for (const entry of input.slice(0, 10000)) {
    if (!entry || !isFontFamily(entry.family) || !entry.family || entry.family.startsWith("@")) continue;
    const names = Array.isArray(entry.names) ? entry.names.filter((n: { lang?: unknown; name?: unknown }) =>
      typeof n?.lang === "string" && n.lang.length <= 35 && isFontFamily(n.name) && n.name).slice(0, 32) : [];
    const key = entry.family.toLowerCase();
    if (!fonts.has(key)) fonts.set(key, { family: entry.family, names });
  }
  return [...fonts.values()].sort((a, b) => a.family.localeCompare(b.family));
}

export function installedFontLabel(font: InstalledFont, locale: string): string {
  const language = locale.toLowerCase();
  const name = font.names?.find((n) => n.lang.toLowerCase() === language)?.name
    ?? (language.startsWith("zh") ? font.names?.find((n) => n.lang.toLowerCase().startsWith("zh"))?.name : undefined);
  return name && name !== font.family ? `${name} (${font.family})` : font.family;
}
