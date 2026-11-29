/**
 * An item's combo option: stored as the item's own optional "Combo" group
 * with one option, "Make it a combo (fries & a drink)", priced at the
 * difference. The item keeps its on-its-own price, so "just the
 * cheeseburger" is $7.99 and the combo adds the rest. The AI already
 * offers any combo/meal add-on (lib/ai/systemPrompt.ts) and never makes
 * up a price that isn't on the menu.
 */
export const COMBO_GROUP_NAME = "Combo";

interface GroupLike {
  name: string;
  is_template?: boolean;
  modifiers: { name: string; price_delta_cents: number; is_active?: boolean }[];
}

export function isComboGroup(g: { name: string; is_template?: boolean }): boolean {
  return !g.is_template && g.name.trim().toLowerCase() === COMBO_GROUP_NAME.toLowerCase();
}

export function comboOptionName(comesWith: string): string {
  const w = comesWith.trim();
  return w ? `Make it a combo (${w})` : "Make it a combo";
}

/** The item's combo, if it has one: the price as a combo and what it comes with. */
export function readCombo(item: { price_cents: number; modifier_groups: GroupLike[] }): { comboPriceCents: number; comesWith: string } | null {
  const group = item.modifier_groups.find(isComboGroup);
  const option = group?.modifiers.find((m) => m.is_active !== false);
  if (!option) return null;
  const m = option.name.match(/\(([^)]*)\)\s*$/);
  return { comboPriceCents: item.price_cents + option.price_delta_cents, comesWith: m ? m[1] : "" };
}

/**
 * What the combo option adds to the order RIGHT NOW. The combo price is the
 * one the owner set (item price + option), and it stays that price while
 * the item's special price is running: the special lowers the item on its
 * own, not the combo. So during a special the option adds the special's
 * discount back on top. `priceBeforePromotionCents` is the item's price now
 * (special-aware) from quoteItemPrice.
 */
export function comboChargeDeltaCents(item: { price_cents: number }, optionDeltaCents: number, priceBeforePromotionCents: number): number {
  return optionDeltaCents + Math.max(0, item.price_cents - priceBeforePromotionCents);
}

/** The full price of the item as a combo right now (any promotion on the item still applies). */
export function comboPriceNowCents(
  item: { price_cents: number },
  optionDeltaCents: number,
  quote: { unitPriceCents: number; priceBeforePromotionCents: number },
  sizeDeltaCents = 0
): number {
  return quote.unitPriceCents + sizeDeltaCents + comboChargeDeltaCents(item, optionDeltaCents, quote.priceBeforePromotionCents);
}

/** Ids of an item's combo options (the owner's "Combo" group). */
export function comboOptionIds(item: { modifier_groups: (GroupLike & { modifiers: { id?: string }[] })[] }): Set<string> {
  const ids = new Set<string>();
  for (const g of item.modifier_groups) if (isComboGroup(g)) for (const m of g.modifiers) if (m.id) ids.add(m.id);
  return ids;
}
