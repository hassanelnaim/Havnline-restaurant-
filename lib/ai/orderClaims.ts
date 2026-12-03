import { createAdminClient } from "@/lib/supabase/admin";
import { isComboGroup } from "@/lib/menu/combo";
import type { BusinessContext } from "./context";

/**
 * The AI must never tell a caller something is on their order when it
 * isn't. On the Dec 3 launch call it said "Got it, one cheeseburger", "So
 * that's a cheeseburger combo" and "Let me add that Super Man's Breakfast"
 * without the item ever being added (no tool call, or a failed one), and
 * the caller only found out when the order "didn't go through".
 *
 * After every reply HavnLine reads the real order and compares it with
 * what the reply claims. A claim the order doesn't back up sends the AI
 * back once with a plain note to add it or ask for what's missing.
 */

type MenuItem = BusinessContext["menu"][number];

const norm = (s: string) => s.toLowerCase().replace(/[’]/g, "'").replace(/['’]s\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const compact = (s: string) => norm(s).replace(/ /g, "");

/** Wording that says something is on the order now, or being put on it. */
const CLAIM = /\b(got it|i've added|i have added|i added|added|i'll add|i will add|let me add|adding|so that's|so that is|that's one|that's a|you've got|you have|your order (?:is|has)|to confirm|i have you down|putting (?:that|it|in)|i've put|i put|perfect,? (?:so )?that's|one .* coming up)\b/i;
/** Wording that only asks or offers, not claims. */
const ASKS = /\b(would you like|do you want|can i get you|did you say|did you mean|we have|we've got|our menu has)\b/i;
const COMBO = /\b(combo|meal)\b/i;
/** Wording about taking something off, not putting it on. */
const REMOVES = /\b(removed?|took (?:it |that )?off|taken off|no longer|cancel(?:led|ed)?|instead of|swapp?(?:ed)?|without)\b/i;

export interface OrderLine { name: string; combo: boolean }
export interface Claim { item: string; combo: boolean; sentence: string }

/** Sentences in a reply that say an item (or its combo) is on the order. */
export function claimedItems(reply: string, menu: readonly MenuItem[]): Claim[] {
  const sentences = reply.match(/(?:[^.!?]|\.(?=\d))+[.!?]*/g) || [reply];
  const names = [...menu].map((m) => m.name).sort((a, b) => b.length - a.length);
  const out: Claim[] = [];
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence || sentence.endsWith("?") || !CLAIM.test(sentence) || ASKS.test(sentence) || REMOVES.test(sentence)) continue;
    let rest = ` ${norm(sentence)} `;
    const restCompact = () => rest.replace(/ /g, "");
    for (const name of names) {
      const n = norm(name);
      if (!n) continue;
      const found = rest.includes(` ${n} `) || (n.includes(" ") && restCompact().includes(compact(name)));
      if (!found) continue;
      // Remove it so "Fries" isn't found again inside "Cheese Fries".
      rest = rest.replace(` ${n} `, " ");
      // "cheeseburger combo": the word right after the name (or "as a combo" nearby).
      const after = norm(sentence).split(n)[1] || "";
      const combo = COMBO.test(after.split(" ").slice(0, 3).join(" ")) || /\bas a (combo|meal)\b/i.test(sentence) && names.filter((x) => norm(sentence).includes(norm(x))).length === 1;
      out.push({ item: name, combo, sentence });
    }
  }
  // "A cheeseburger combo with fries and a drink", "a Super Man's Breakfast
  // with hash browns": a name that's part of another claimed item (one of
  // its options or its description) isn't a separate item.
  const byName = new Map(menu.map((m) => [norm(m.name), m]));
  return out.filter((c) => {
    const n = norm(c.item);
    return !out.some((o) => {
      if (o === c || o.sentence !== c.sentence) return false;
      const m = byName.get(norm(o.item));
      if (!m) return false;
      const parts = [m.description || "", ...m.modifier_groups.flatMap((g) => g.modifiers.map((x) => x.name))].map(norm);
      return parts.some((p) => ` ${p} `.includes(` ${n} `));
    });
  });
}

/** What's really on this call's order right now (the building one, or the one just placed). */
export async function orderLines(callId: string, menu: readonly MenuItem[]): Promise<OrderLine[] | null> {
  const admin = createAdminClient();
  const { data: order } = await admin
    .from("orders")
    .select("id")
    .eq("call_id", callId)
    .neq("status", "cancelled")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!order) return [];
  const { data: lines, error } = await admin.from("order_items").select("id, item_name").eq("order_id", order.id);
  if (error) return null;
  const ids = (lines || []).map((l) => l.id);
  const { data: mods } = ids.length ? await admin.from("order_item_modifiers").select("order_item_id, modifier_id").in("order_item_id", ids) : { data: [] as { order_item_id: string; modifier_id: string | null }[] };
  const comboIds = new Set(menu.flatMap((m) => m.modifier_groups.filter(isComboGroup).flatMap((g) => g.modifiers.map((x) => x.id))));
  return (lines || []).map((l) => ({
    name: l.item_name,
    combo: (mods || []).some((m) => m.order_item_id === l.id && m.modifier_id !== null && comboIds.has(m.modifier_id)),
  }));
}

/** Claims the order doesn't back up. */
export function unbackedClaims(claims: readonly Claim[], lines: readonly OrderLine[]): Claim[] {
  return claims.filter((c) => {
    const onOrder = lines.filter((l) => norm(l.name) === norm(c.item));
    if (!onOrder.length) return true;
    return c.combo && !onOrder.some((l) => l.combo);
  });
}

/** The note the AI gets when its reply claimed things that aren't on the order. */
export function claimNote(missing: readonly Claim[]): string {
  const list = missing.map((c) => (c.combo ? `${c.item} as a combo` : c.item)).join(", ");
  return (
    `\n\n[HavnLine check: your last reply told the caller this is on the order, but it is NOT on the order: ${list}. ` +
    `Don't say it's added until it is. Call add_item_to_order now (with the combo option and any required choices it needs), or update_item_modifiers to make an item a combo. ` +
    `If a tool says it can't add it yet (a required choice, which one they meant, anything else), ask the caller for exactly that instead. ` +
    `If it's really part of something already on the order (like the fries and drink in a combo), don't add it; just don't describe it as a separate item. Then give your reply to the caller again.]`
  );
}
