import { createAdminClient } from "@/lib/supabase/admin";
import { quoteItemPrice } from "@/lib/business/pricing";
import { isSizeGroup } from "@/lib/menu/sizes";
import { comboPriceNowCents, isComboGroup } from "@/lib/menu/combo";
import type { BusinessContext } from "./context";

/**
 * Every dollar amount the AI is about to say is checked against prices that
 * really exist before the caller hears it: the menu (items, sizes, add-ons,
 * combos, specials and promotions, worked out the same way the order is
 * charged), the call's order (each line, subtotal, tax, total), what the
 * tools returned this turn, amounts written in the business's own info,
 * and amounts the caller just said.
 *
 * A launch test had the AI say a $14.99 combo was $12.99. Prices are never
 * left to the AI's arithmetic: a wrong amount is replaced with the right
 * one when the sentence says what it's the price of (a combo, an item, the
 * total), and otherwise that sentence is left out.
 */

const AMOUNT = /\$\s?(\d{1,5}(?:,\d{3})*(?:\.\d{1,2})?)|\b(\d{1,5}(?:\.\d{1,2})?)\s+dollars?\b/gi;

export function amountsIn(text: string): { raw: string; cents: number; index: number }[] {
  const out: { raw: string; cents: number; index: number }[] = [];
  for (const m of text.matchAll(AMOUNT)) {
    const n = (m[1] || m[2] || "").replace(/,/g, "");
    if (!n) continue;
    out.push({ raw: m[0], cents: Math.round(parseFloat(n) * 100), index: m.index ?? 0 });
  }
  return out;
}

type MenuItem = BusinessContext["menu"][number];

export interface ItemPrices {
  name: string;
  nowCents: number;
  sizes: { name: string; cents: number }[];
  combo: { size: string | null; cents: number }[];
  /** Every price that's about this item: on its own, sizes, add-ons, combo, the menu-page combo price. */
  related: Set<number>;
}

export interface KnownPrices {
  /** Every honest price on this call (used when a sentence doesn't say what it's the price of). */
  all: Set<number>;
  items: ItemPrices[];
  order: { subtotalCents: number | null; taxCents: number | null; totalCents: number | null };
  /** The order's subtotal, tax and total, and any totals a tool just returned. */
  orderTotals: Set<number>;
  /** What each order line costs, by item name. */
  orderLines: Map<string, Set<number>>;
  /** Item names on the call's order, newest last ("make that a combo" means the newest one with a combo). */
  orderItemNames: string[];
}

/** Every price that can honestly be said on this call right now. */
export async function knownPrices(
  ctx: BusinessContext,
  callId: string,
  extra: { toolResults?: unknown[]; callerWords?: string[] } = {}
): Promise<KnownPrices> {
  const all = new Set<number>();
  const items: ItemPrices[] = [];
  const tz = ctx.business.timezone;
  const twoAndThree = (set: Set<number>, c: number) => { if (c > 0) for (const n of [1, 2, 3]) set.add(c * n); };

  for (const item of ctx.menu as MenuItem[]) {
    const related = new Set<number>();
    const q = quoteItemPrice(item, ctx.activePromotions, tz);
    for (const c of [item.price_cents, item.special_price_cents || 0, q.priceBeforePromotionCents, q.unitPriceCents]) twoAndThree(related, c);
    const sizeGroup = item.modifier_groups.find(isSizeGroup);
    const sizes = (sizeGroup?.modifiers || []).map((m) => ({ name: m.name, cents: q.unitPriceCents + m.price_delta_cents, delta: m.price_delta_cents }));
    for (const z of sizes) for (const c of [z.cents, q.priceBeforePromotionCents + z.delta, item.price_cents + z.delta]) twoAndThree(related, c);
    const combo: { size: string | null; cents: number }[] = [];
    for (const g of item.modifier_groups) {
      for (const m of g.modifiers) {
        related.add(Math.abs(m.price_delta_cents));
        if (isComboGroup(g)) {
          if (sizes.length) for (const z of sizes) combo.push({ size: z.name, cents: comboPriceNowCents(item, m.price_delta_cents, q, z.delta) });
          else combo.push({ size: null, cents: comboPriceNowCents(item, m.price_delta_cents, q) });
        } else if (!isSizeGroup(g)) {
          related.add(q.unitPriceCents + m.price_delta_cents); // "with bacon it's $9.49"
        }
      }
    }
    for (const c of combo) {
      twoAndThree(related, c.cents);
      related.add(c.cents - q.unitPriceCents); // "it's $7 more as a combo"
    }
    related.delete(0);
    for (const c of related) all.add(c);
    items.push({ name: item.name, nowCents: q.unitPriceCents, sizes: sizes.map(({ name, cents }) => ({ name, cents })), combo, related });
  }

  // Money written in the restaurant's own info, promotions and settings,
  // and amounts the caller just said.
  const texts: string[] = [
    ...(ctx.knowledge || []).map((k) => `${(k as { title?: string }).title || ""} ${(k as { content?: string }).content || ""}`),
    ...(ctx.activePromotions || []).map((p) => `${(p as { title?: string }).title || ""} ${(p as { description?: string }).description || ""}`),
    (ctx.ai as { ordering_rules?: string | null } | null)?.ordering_rules || "",
    ...(extra.callerWords || []),
  ];
  for (const t of texts) for (const a of amountsIn(t)) all.add(a.cents);
  for (const p of ctx.activePromotions || []) {
    const v = (p as { discount_type?: string; discount_value?: number }).discount_value;
    if ((p as { discount_type?: string }).discount_type === "fixed" && v) all.add(Math.round(v * 100));
  }
  const cashMax = (ctx.business as { cash_max_cents?: number | null }).cash_max_cents;
  if (cashMax) all.add(cashMax);

  // Totals a tool handed back this turn.
  const orderTotals = new Set<number>();
  const walk = (v: unknown, key = "") => {
    if (typeof v === "number" && /total|subtotal|tax|amount/i.test(key)) orderTotals.add(Math.round(v * (/_cents$/i.test(key) ? 1 : 100)));
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  for (const r of extra.toolResults || []) walk(r);

  // The call's own order: each line, subtotal, tax and total.
  const order: KnownPrices["order"] = { subtotalCents: null, taxCents: null, totalCents: null };
  const orderLines = new Map<string, Set<number>>();
  const orderItemNames: string[] = [];
  try {
    const admin = createAdminClient();
    const { data: o } = await admin
      .from("orders")
      .select("id, subtotal_cents, tax_cents, total_cents")
      .eq("call_id", callId)
      .neq("status", "cancelled")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (o) {
      const { data: lines } = await admin.from("order_items").select("id, item_name, quantity, unit_price_cents").eq("order_id", o.id).order("created_at", { ascending: true });
      const ids = (lines || []).map((l) => l.id);
      const { data: mods } = ids.length ? await admin.from("order_item_modifiers").select("order_item_id, price_delta_cents").in("order_item_id", ids) : { data: [] as { order_item_id: string; price_delta_cents: number }[] };
      let subtotal = 0;
      for (const l of lines || []) {
        orderItemNames.push(l.item_name);
        const unit = l.unit_price_cents + (mods || []).filter((m) => m.order_item_id === l.id).reduce((s, m) => s + m.price_delta_cents, 0);
        const set = orderLines.get(l.item_name) || new Set<number>();
        set.add(unit);
        set.add(unit * l.quantity);
        orderLines.set(l.item_name, set);
        all.add(unit);
        all.add(unit * l.quantity);
        subtotal += unit * l.quantity;
      }
      order.subtotalCents = o.subtotal_cents || subtotal;
      order.taxCents = o.tax_cents || null;
      order.totalCents = o.total_cents || null;
      for (const c of [subtotal, o.subtotal_cents, o.tax_cents, o.total_cents, (o.subtotal_cents || subtotal) + (o.tax_cents || 0)]) if (c) orderTotals.add(c);
    }
  } catch (err) {
    console.error("[price check] could not load the order:", err);
  }
  for (const c of orderTotals) all.add(c);
  return { all, items, order, orderTotals, orderLines, orderItemNames };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const COMBO_WORD = /\b(combo|meal)\b/;
const TOTAL_WORD = /\b(total|totals|comes to|come to|altogether|all together|in all|before tax|subtotal|with tax|grand total|for everything|for all of it|for all of that|for the whole order)\b/;

interface Subject {
  kind: "combo" | "total" | "items" | "unknown";
  items: ItemPrices[];
  /** The sentence also talks about a combo: its prices count, and a total can't be safely swapped in. */
  mentionsCombo?: boolean;
}

/** The newest item on the order that can be a combo ("make that a combo"). */
function lastComboItem(known: KnownPrices): ItemPrices | undefined {
  return [...known.orderItemNames].reverse().map((n) => known.items.find((i) => i.name === n)).find((i): i is ItemPrices => Boolean(i && i.combo.length));
}

/** What a sentence is giving the price of. */
function subjectOf(text: string, known: KnownPrices): Subject {
  const s = ` ${norm(text)} `;
  const named = known.items.filter((i) => s.includes(` ${norm(i.name)} `)).sort((a, b) => b.name.length - a.name.length);
  // Drop a name that's only part of a longer one found ("Fries" inside "Chili Fries").
  const items = named.filter((i) => !named.some((o) => o !== i && norm(o.name).includes(norm(i.name))));
  const combo = COMBO_WORD.test(s);
  const comboItems = combo ? (items.filter((i) => i.combo.length).length ? items.filter((i) => i.combo.length) : [lastComboItem(known)].filter((i): i is ItemPrices => Boolean(i))) : [];
  // "If you make it a combo it's $14.99 total": both a combo and a total.
  // The combo's prices are allowed, and no total is ever swapped in for it.
  // A total with no order behind it is never true; it's still a total
  // sentence (so no other price gets swapped in), and gets left out below.
  if (TOTAL_WORD.test(s)) return { kind: "total", items: [...items, ...comboItems.filter((c) => !items.includes(c))], mentionsCombo: combo };
  if (combo && comboItems.length) return { kind: "combo", items: comboItems };
  if (items.length) return { kind: "items", items };
  return { kind: "unknown", items: [] };
}

/** The prices a sentence about this subject may say. */
function allowedFor(subject: Subject, known: KnownPrices): Set<number> {
  if (subject.kind === "unknown") return known.all;
  const out = new Set<number>(subject.kind === "total" ? known.orderTotals : []);
  for (const i of subject.items) {
    for (const c of i.related) out.add(c);
    for (const c of known.orderLines.get(i.name) || []) out.add(c);
  }
  // A total sentence can also name the items in it ("one cheeseburger, which comes to $14.99").
  return out;
}

const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "comes to $X", "your total is $X", "$X before tax": the amount is plainly the order's total. */
function isTotalAmount(text: string, raw: string): boolean {
  const a = esc(raw);
  return (
    new RegExp(`(comes? to|total(?: is| of| comes to| will be)?|subtotal(?: is| of)?|altogether(?: is)?|that'?s|that will be|that'll be)\\s*(?:about\\s*)?${a}`, "i").test(text) ||
    new RegExp(`${a}\\s*(before tax|plus tax|with tax|in total|total|altogether|all together)`, "i").test(text)
  );
}

/** The right amount for a sentence, when it plainly says what the price is of. */
function rightAmountFor(text: string, subject: Subject, known: KnownPrices, raw: string): number | null {
  const s = ` ${norm(text)} `;
  if (subject.kind === "total") {
    // "With the combo it'd be $27.96 total" is a total for an order that
    // doesn't exist yet, and any other total not plainly next to the amount
    // could be either: leave it out rather than guess.
    const hypothetical = /\b(would|if|instead|could|with the combo|make it|make that|as a combo)\b/.test(s);
    if ((subject.mentionsCombo && hypothetical) || !isTotalAmount(text, raw)) return null;
    if (!known.orderTotals.size) return null; // no order yet: nothing true to put in its place
    if (/\b(before tax|subtotal)\b/.test(s)) return known.order.subtotalCents;
    return known.order.totalCents ?? known.order.subtotalCents;
  }
  if (subject.kind === "combo" && subject.items.length === 1) {
    const combos = subject.items[0].combo;
    const sized = combos.find((c) => c.size && s.includes(` ${norm(c.size)} `));
    if (sized) return sized.cents;
    return combos.length === 1 ? combos[0].cents : null;
  }
  if (subject.kind === "items" && subject.items.length === 1) {
    const item = subject.items[0];
    const sized = item.sizes.find((z) => s.includes(` ${norm(z.name)} `));
    if (sized) return sized.cents;
    return item.sizes.length ? null : item.nowCents;
  }
  return null;
}

const $ = (c: number) => `$${(c / 100).toFixed(2)}`;

export interface PriceCheckResult {
  reply: string;
  changed: boolean;
  wrong: { said: string; fixedTo: string | null; sentence: string }[];
}

/** Checks and, if needed, corrects the dollar amounts in a reply. */
export function correctPrices(reply: string, known: KnownPrices): PriceCheckResult {
  if (!amountsIn(reply).length) return { reply, changed: false, wrong: [] };
  // Sentences, without splitting a price like $12.99 at its dot.
  const sentences = reply.match(/(?:[^.!?]|\.(?=\d))+[.!?]*\s*/g) || [reply];
  const wrong: PriceCheckResult["wrong"] = [];
  const out: string[] = [];
  let prev = "";
  for (const sentence of sentences) {
    const amounts = amountsIn(sentence);
    if (!amounts.length) { out.push(sentence); prev = sentence; continue; }
    // "It comes with fries and a drink for $X." says what it's the price
    // of in the sentence before it.
    const leansBack = /^\s*(it|that|that's|thats|which|this|they|it's|its)\b/i.test(sentence) && prev;
    const text = leansBack ? `${prev} ${sentence}` : sentence;
    const subject = subjectOf(text, known);
    const allowed = allowedFor(subject, known);
    const bad = amounts.filter((a) => !allowed.has(a.cents));
    prev = sentence;
    if (!bad.length) { out.push(sentence); continue; }
    const right = bad.length === 1 ? rightAmountFor(text, subject, known, bad[0].raw) : null;
    if (right !== null && right > 0) {
      wrong.push({ said: bad[0].raw, fixedTo: $(right), sentence: sentence.trim() });
      out.push(sentence.replace(bad[0].raw, /dollars?/i.test(bad[0].raw) ? `${(right / 100).toFixed(2)} dollars` : $(right)));
    } else {
      for (const b of bad) wrong.push({ said: b.raw, fixedTo: null, sentence: sentence.trim() });
      // Instead of a made-up combo total, the combo's own real price.
      const comboItem = (subject.mentionsCombo || subject.kind === "combo") ? subject.items.filter((i) => i.combo.length === 1) : [];
      if (comboItem.length === 1) out.push(`As a combo, the ${comboItem[0].name} is ${$(comboItem[0].combo[0].cents)}. `);
    }
  }
  if (!wrong.length) return { reply, changed: false, wrong };
  let text = out.join("").replace(/\s+/g, " ").trim();
  if (!text) text = "Sorry, let me get you the exact price. Which item would you like the price for?";
  return { reply: text, changed: true, wrong };
}
