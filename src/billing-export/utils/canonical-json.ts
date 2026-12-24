/**
 * Deterministically stringifies a JSON-safe value with sorted object keys at every depth.
 * Used to compute payload_hash so re-runs produce a stable hash.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_: string, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort()) sorted[k] = (v as Record<string, unknown>)[k];
      return sorted;
    }
    return v;
  });
}
