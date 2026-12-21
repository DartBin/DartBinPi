/**
 * Format a server-bundle id returned by `pi_runtime_check` / `pi_runtime_status`
 * for insertion into templates that already prefix `v{version}`.
 */
export function formatRuntimeBundleLabel(id: string): string {
  const match = /^(\d+\.\d+\.\d+)(?:_web-(\d+\.\d+\.\d+))?(?:_([0-9a-f]{4,64}))?$/i.exec(id);
  if (!match) return id;
  const extras: string[] = [];
  if (match[2]) extras.push(`web v${match[2]}`);
  if (match[3]) extras.push(match[3].slice(0, 8));
  return extras.length > 0 ? `${match[1]} (${extras.join(" · ")})` : match[1];
}
