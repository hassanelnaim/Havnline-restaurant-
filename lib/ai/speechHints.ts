/**
 * Menu words for Twilio's speech recognition, per restaurant. Twilio picks
 * words it was given as hints over similar-sounding ones, so "fries" stops
 * coming back as "price". Filled whenever the restaurant's info loads
 * (lib/ai/context.ts) and read when the listen step is written
 * (twimlHelpers.ts speechGatherOpen). Kept apart so neither imports the other.
 */

const MAX_HINTS = 250;
const hintsByBusiness = new Map<string, string[]>();

export function rememberMenuHints(businessId: string, names: readonly string[]): void {
  const seen = new Set<string>();
  const hints: string[] = [];
  for (const raw of names) {
    // Twilio hints are plain words and phrases; keep each one short and clean.
    const name = raw.replace(/[^\p{L}\p{N}' &-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);
    const key = name.toLowerCase();
    if (name.length < 2 || seen.has(key)) continue;
    seen.add(key);
    hints.push(name);
    if (hints.length >= MAX_HINTS) break;
  }
  hintsByBusiness.set(businessId, hints);
  if (hintsByBusiness.size > 500) {
    const oldest = hintsByBusiness.keys().next().value;
    if (oldest !== undefined) hintsByBusiness.delete(oldest);
  }
}

export function menuHintsFor(businessId: string | null | undefined): string[] {
  return (businessId && hintsByBusiness.get(businessId)) || [];
}
