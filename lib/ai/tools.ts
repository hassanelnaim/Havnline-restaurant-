import { createAdminClient } from "@/lib/supabase/admin";
import { findAllergyMentions, headsUpLine, type MenuTextItem } from "@/lib/ai/allergyCheck";
import { withCallKey } from "@/lib/ai/callUrlKey";
import { runAfterResponse } from "@/lib/runtime/afterResponse";
import { smsClient } from "@/lib/integrations/sms";
import { sendEscalationEmail } from "@/lib/notifications/escalation-email";
import { cancelOrderPayment, createOrderPayment, recordCheckoutAccount } from "@/lib/billing/stripeConnect";
import { newPayToken, payLinkExpiry, payUrl } from "@/lib/billing/payLink";
import { checkTextConsent } from "@/lib/ai/textConsent";
import { effectivePlatformFeeBps } from "@/lib/billing/platformFee";
import { queuePrintJob } from "@/lib/integrations/printer-app";
import { getSiteUrl } from "@/lib/env";
import { isBusinessOpenNow } from "@/lib/business/hours";
import { normalizePhoneDigits } from "@/lib/phone-utils";
import { closedDatesOf } from "@/lib/ai/context";
import { checkItemChoice } from "@/lib/menu/similarItems";
import { calculateTaxCents } from "@/lib/billing/stripeTax";
import { describeTimePricing, quoteItemPrice } from "@/lib/business/pricing";
import { comboChargeDeltaCents, comboOptionIds, comboPriceNowCents, isComboGroup } from "@/lib/menu/combo";
import { shouldAttemptLiveTransfer, escalationTargetPhone, LIVE_TRANSFER_MARKER } from "./liveTransfer";
import { buildOrderSnapshot, orderSubtotalCents, type OrderSnapshot, type OrderItemRow, type OrderModifierRow } from "./orderState";
import type { BusinessContext } from "./context";
import type { OrderWithItems } from "@/lib/database/types";

export interface ToolContext {
  businessId: string;
  callId: string;
  channel: "test" | "phone";
  context: BusinessContext;
  // The real, Twilio-verified caller ID for this call (calls.phone,
  // set once at call start from Twilio's own From param) — never a
  // phone number the model merely heard/inferred mid-conversation.
  // null for the test channel, which has no real caller.
  callerPhone: string | null;
  // What the caller has actually said lately (this turn first) and the
  // assistant's last reply, so add_item_to_order can check the caller
  // really asked for the specific item the model chose (see
  // lib/menu/similarItems.ts). Optional: without it the check is skipped.
  recentWords?: { customer: string[]; lastAssistant: string | null };
  // Allergies the caller has named on this call so far, heard in code
  // (lib/ai/allergyCheck.ts allergiesOnCall). add_item_to_order writes them
  // on the order and checks each new item against them, so an allergy said
  // before the food is ordered still gets checked.
  callerAllergies?: string[];
}

export interface ToolResult {
  [key: string]: unknown;
}

/**
 * What a chosen add-on is charged at on this item right now. The same as the
 * menu, except the owner's combo option: a combo keeps the price the owner
 * set even while the item's special price runs (lib/menu/combo.ts).
 */
function chargedDeltaCents(menuItem: BusinessContext["menu"][number], modifier: { id: string; price_delta_cents: number }, ctx: ToolContext): number {
  if (!comboOptionIds(menuItem).has(modifier.id)) return modifier.price_delta_cents;
  const quote = quoteItemPrice(menuItem, ctx.context.activePromotions, ctx.context.business.timezone);
  return comboChargeDeltaCents(menuItem, modifier.price_delta_cents, quote.priceBeforePromotionCents);
}

async function get_business_information(_input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const { business, hours } = ctx.context;
  return { name: business.name, description: business.description, address: business.address, phone: business.phone, hours };
}

async function get_menu(_input: unknown, ctx: ToolContext): Promise<ToolResult> {
  return {
    menu: ctx.context.menu.map((item) => {
      const schedule = describeTimePricing(item);
      const quote = quoteItemPrice(item, ctx.context.activePromotions, ctx.context.business.timezone);
      return {
        name: item.name,
        price: quote.priceBeforePromotionCents / 100,
        // Present only while a real discount applies to this item right now.
        // This is the price the customer will actually be charged.
        ...(quote.promotion ? { price_with_promotion: quote.unitPriceCents / 100, promotion: `${quote.promotion.title} (${quote.promotion.description})` } : {}),
        // Only present for an item with time-based pricing — tells the
        // AI the full schedule so it can explain why the price is
        // different earlier/later, not just quote the current number.
        ...(schedule ? { price_schedule: schedule } : {}),
        description: item.description,
        modifier_groups: item.modifier_groups.map((g) => ({
          name: g.name,
          required: g.is_required,
          min_select: g.min_select,
          max_select: g.max_select,
          options: g.modifiers.map((m) => ({ name: m.name, price_delta: m.price_delta_cents / 100 })),
        })),
        // The full combo price, worked out here so it's never added up by the AI.
        ...(() => {
          const g = item.modifier_groups.find(isComboGroup);
          const opt = g?.modifiers[0];
          return opt ? { combo_price_now: comboPriceNowCents(item, opt.price_delta_cents, quote) / 100 } : {};
        })(),
      };
    }),
  };
}

async function lookup_customer(input: { phone: string }, ctx: ToolContext): Promise<ToolResult> {
  const admin = createAdminClient();
  // On a real call, always look up by the verified caller ID Twilio
  // gave us at call start — never the phone number the model just
  // heard/inferred from what the customer said. Otherwise a caller
  // could fish for another customer's name/email/notes simply by
  // asking to look up a number that isn't theirs. The test channel has
  // no real caller ID, so it keeps the free-form lookup for the
  // owner's own testing.
  const phone = ctx.channel === "phone" && ctx.callerPhone ? ctx.callerPhone : input.phone;
  const { data } = await admin.from("customers").select("*").eq("business_id", ctx.businessId).eq("phone", phone).maybeSingle();
  return data ? { found: true, customer: data } : { found: false };
}

async function create_customer(input: { name: string; phone: string }, ctx: ToolContext): Promise<ToolResult> {
  const admin = createAdminClient();
  const { data: existing } = await admin.from("customers").select("*").eq("business_id", ctx.businessId).eq("phone", input.phone).maybeSingle();
  if (existing) return { customer: existing };

  const { data, error } = await admin
    .from("customers")
    .insert({ business_id: ctx.businessId, name: input.name, phone: input.phone })
    .select()
    .single();
  if (error) return { error: error.message };
  return { customer: data };
}

// --------------------------------------------------------------------------
// Order building. An order is built up across several tool calls in the
// same phone call (one per item added), then locked in with
// confirm_and_place_order. Everything before that lives at status
// "building" and is invisible to the business's Orders dashboard —
// nothing is real until the customer has actually confirmed it.
// --------------------------------------------------------------------------

async function getOrCreateBuildingOrder(ctx: ToolContext): Promise<string> {
  const admin = createAdminClient();
  const { data: existing } = await admin
    .from("orders")
    .select("id")
    .eq("call_id", ctx.callId)
    .eq("status", "building")
    .maybeSingle();

  if (existing) return existing.id;

  const { data: created, error } = await admin
    .from("orders")
    .insert({ business_id: ctx.businessId, call_id: ctx.callId, status: "building" })
    .select("id")
    .single();

  if (error || !created) {
    // A genuinely concurrent request (a Twilio retry landing while the
    // original turn is still mid-flight — see handleTurn's dedupe
    // comment) can lose this exact race: both selects above find
    // nothing, then both try to insert. A DB-level constraint
    // (migration 019) makes the loser's insert fail with a unique
    // violation (Postgres 23505) instead of silently succeeding and
    // creating a second order for the same call. Treat that as a win,
    // not an error — re-select the row the other request just created.
    if (error?.code === "23505") {
      const { data: winner } = await admin.from("orders").select("id").eq("call_id", ctx.callId).eq("status", "building").maybeSingle();
      if (winner) return winner.id;
    }
    throw new Error(error?.message || "Could not start an order.");
  }
  return created.id;
}

// Speech-to-text and casual phrasing almost never match a menu name's
// exact punctuation/spacing ("cheese burger" vs "Cheeseburger", a
// trailing period, double spaces) — the model is still the one
// deciding WHICH item was meant, this just stops a real menu item
// from being falsely rejected over formatting alone. Strips everything
// but letters/digits/spaces, collapses whitespace, lowercases.
function normalizeForMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The item's add-ons the AI asked for. Exact names first; otherwise a
 * close match that only one of this item's options fits: "pancakes" for
 * "2 Pancakes", "hashbrowns" for "Hash Browns", "scrambled eggs" for
 * "Eggs Scrambled". An add with a required choice used to fail outright on
 * wording like that (launch call, Dec 3: the Super Man's Breakfast).
 */
function matchModifiers<T extends { name: string }>(options: readonly T[], requested: readonly string[]): T[] {
  const FILLER = new Set(["a", "an", "the", "of", "with", "and", "please", "side", "order"]);
  const toks = (x: string) => normalizeForMatch(x).split(" ").filter((t) => t && !FILLER.has(t) && !/^\d+$/.test(t)).map((t) => t.replace(/s$/, ""));
  const compact = (x: string) => toks(x).join("");
  const out: T[] = [];
  for (const raw of requested) {
    const want = normalizeForMatch(raw);
    let hit = options.filter((o) => normalizeForMatch(o.name) === want);
    if (!hit.length) hit = options.filter((o) => compact(o.name) !== "" && compact(o.name) === compact(raw));
    if (!hit.length) {
      const w = toks(raw);
      // "No onions" must never match the "Onions" add-on, or the other way round.
      const NEG = /\b(no|without|hold|minus)\b/;
      hit = options.filter((o) => {
        const t = toks(o.name);
        if (NEG.test(normalizeForMatch(raw)) !== NEG.test(normalizeForMatch(o.name))) return false;
        return w.length > 0 && t.length > 0 && (w.every((x) => t.includes(x)) || t.every((x) => w.includes(x)));
      });
    }
    if (hit.length > 1) {
      const sameSize = hit.filter((o) => toks(o.name).length === toks(raw).length);
      hit = sameSize.length === 1 ? sameSize : hit;
    }
    if (hit.length === 1 && !out.includes(hit[0])) out.push(hit[0]);
  }
  return out;
}

// Exact normalized match first; if nothing matches, fall back to a
// substring check in either direction (handles the model passing extra
// words like "a cheeseburger" or a shortened "burger" for "Cheeseburger
// Deluxe"). Returns null rather than guessing when more than one item
// would match the fallback, since picking the wrong item silently is
// worse than asking the model to try again.
function findMenuItem<T extends { name: string }>(menu: T[], rawName: string): T | undefined {
  const target = normalizeForMatch(rawName);
  if (!target) return undefined;

  const exact = menu.find((m) => normalizeForMatch(m.name) === target);
  if (exact) return exact;

  const partial = menu.filter((m) => {
    const name = normalizeForMatch(m.name);
    return name.includes(target) || target.includes(name);
  });
  return partial.length === 1 ? partial[0] : undefined;
}

// Writes in this file used to ignore the database's error result, so a
// failed write looked like a success and the AI told the caller their
// change had happened. `must` turns a failed write into a thrown error
// (the tool runner reports it to the AI, which tells the caller there was
// a problem) for steps whose failure leaves the order wrong. `soft` is for
// follow-up bookkeeping after the real work succeeded: failing it must
// not undo or misreport the order, so it only logs. Everything after the
// order has been claimed in confirm_and_place_order uses `soft`: throwing
// there would leave a claimed order behind, and a retry would then be told
// "already placed" for an order the customer was never charged for.
async function must<T extends { error: { message: string } | null }>(label: string, op: PromiseLike<T>): Promise<T> {
  const res = await op;
  if (res.error) throw new Error(`Could not ${label}: ${res.error.message}`);
  return res;
}

async function soft<T extends { error: { message: string } | null }>(label: string, op: PromiseLike<T>): Promise<void> {
  try {
    const res = await op;
    if (res.error) console.error(`[tools] could not ${label}: ${res.error.message}`);
  } catch (err) {
    console.error(`[tools] could not ${label}:`, err);
  }
}

// Recomputes the order's stored subtotal from its actual items and returns it
// together with the order as the AI should see it (every line with its real
// quantity and price). Reading the items to price them and reading them to
// describe them is the same read, so the snapshot costs no extra queries.
async function recomputeOrder(orderId: string): Promise<{ subtotalCents: number; snapshot: OrderSnapshot }> {
  const admin = createAdminClient();
  const { data: items, error: itemsError } = await admin
    .from("order_items")
    .select("id, item_name, quantity, unit_price_cents, notes")
    .eq("order_id", orderId)
    .order("created_at", { ascending: true });
  // A failed read must never be treated as "no items": that would write a
  // $0 subtotal, and a $0 order is treated as free (no payment, straight
  // to the kitchen). Throw instead; the tool runner turns it into an
  // error the AI can report, and the stored subtotal is left untouched.
  if (itemsError) throw new Error(`Could not read the order's items: ${itemsError.message}`);

  // One query for every item's modifiers (it used to be one query PER ITEM,
  // run one after another — an order with six items made seven round trips
  // to the database every time anything was added or changed). A failed read
  // throws rather than returning a partial answer: a missing modifier would
  // under-price the order.
  const itemRows = (items || []) as OrderItemRow[];
  let modifierRows: OrderModifierRow[] = [];
  if (itemRows.length > 0) {
    const { data: mods, error: modsError } = await admin
      .from("order_item_modifiers")
      .select("order_item_id, modifier_name, price_delta_cents")
      .in("order_item_id", itemRows.map((i) => i.id));
    if (modsError) throw new Error(`Could not read an item's modifiers: ${modsError.message}`);
    modifierRows = (mods || []) as OrderModifierRow[];
  }

  const subtotalCents = orderSubtotalCents(itemRows, modifierRows);
  const { error: updateError } = await admin.from("orders").update({ subtotal_cents: subtotalCents, total_cents: subtotalCents }).eq("id", orderId);
  if (updateError) throw new Error(`Could not save the order total: ${updateError.message}`);
  return { subtotalCents, snapshot: buildOrderSnapshot(itemRows, modifierRows) };
}

async function recomputeOrderSubtotal(orderId: string): Promise<number> {
  return (await recomputeOrder(orderId)).subtotalCents;
}

async function add_item_to_order(
  input: { item_name: string; quantity?: number; modifier_names?: string[]; notes?: string },
  ctx: ToolContext
): Promise<ToolResult> {
  const admin = createAdminClient();

  // Hard server-side cutoff — the AI is also told this in the system
  // prompt, but that's just an instruction it could fail to follow. A
  // closed business cannot have an order built or placed, period,
  // regardless of what the model does or says.
  if (!isBusinessOpenNow(ctx.context.business, ctx.context.hours, closedDatesOf(ctx.context))) {
    return { success: false, reason: "This business is currently closed and can't accept orders right now. Tell the customer you're closed rather than adding this item." };
  }

  // Every priced phone order is paid by card, so with payments not set up
  // the order could never be placed. Refuse now rather than after the
  // caller has gone through the whole order (confirm_and_place_order has
  // the same check, for free orders too).
  const biz = ctx.context.business;
  if (ctx.channel === "phone" && (!biz.stripe_connect_charges_enabled || !biz.stripe_connect_account_id)) {
    return { success: false, reason: "Phone orders can't be taken right now: this restaurant hasn't finished setting up card payments. Tell the caller you can't take orders over the phone at the moment, and offer to answer questions or pass a message to the restaurant." };
  }
  // Same for texting: every priced phone order is paid through a texted
  // link, and until the restaurant's texting registration is approved the
  // carriers reject those texts.
  if (ctx.channel === "phone" && ctx.context.textingApproved === false) {
    return { success: false, reason: TEXTING_NOT_READY_REASON };
  }

  // Never invent a menu item or its price — only match against the real
  // menu loaded for this business. Matched leniently (see
  // normalizeForMatch/findMenuItem) because speech-to-text phrasing
  // ("cheese burger," extra articles, odd punctuation) should never make
  // a real menu item come back as "not on the menu."
  const menuItem = findMenuItem(ctx.context.menu, input.item_name);
  if (!menuItem) {
    return { success: false, reason: `"${input.item_name}" isn't on the menu. Only offer items from get_menu.` };
  }

  // "Fries" could be French Fries, American Fries, Cheese Fries... The
  // model used to just pick one. If the caller never named this exact item
  // (and the assistant didn't just offer the choices), it isn't added: the
  // model is told to ask which one, with the real options from the menu.
  if (ctx.recentWords) {
    const choice = checkItemChoice(ctx.context.menu, menuItem.name, ctx.recentWords.customer, ctx.recentWords.lastAssistant);
    if (!choice.ok) {
      const shown = choice.options.slice(0, 5);
      const more = choice.options.length - shown.length;
      return {
        success: false,
        needs_choice: true,
        reason: `Not added: the caller said "${choice.heardWord}" but didn't say which one, and several menu items match. Ask which one they'd like and name the choices (for example: ${shown.join(", ")}${more > 0 ? `, plus ${more} more on the menu` : ""}). Add it only after they pick.`,
        options: choice.options,
      };
    }
  }

  const q = readQuantity(input.quantity, false);
  if (!q.ok) return { success: false, reason: q.reason };
  const quantity = q.value;
  const allModifiers = menuItem.modifier_groups.flatMap((g) => g.modifiers);
  const matchedModifiers = matchModifiers(allModifiers, input.modifier_names || []);

  // Check required modifier groups actually got a selection.
  const missingRequired = menuItem.modifier_groups.filter(
    (g) => g.is_required && !g.modifiers.some((m) => matchedModifiers.includes(m))
  );
  if (missingRequired.length > 0) {
    return {
      success: false,
      reason: `"${menuItem.name}" requires a choice for: ${missingRequired.map((g) => g.name).join(", ")}. Ask the customer and try again.`,
    };
  }

  const orderId = await getOrCreateBuildingOrder(ctx);

  // Guard against a duplicate call for what's really the same logical
  // item — e.g. the model adds "Cheeseburger" plain the moment the
  // customer names it, then a few seconds later calls this AGAIN with
  // "no onions, no pickles" once it has that detail, instead of using
  // update_item_modifiers. Without this, that pattern silently doubles
  // the quantity (two separate rows) and the modifiers only land on
  // one of them. Only merges when the earlier row is still completely
  // bare (no modifiers, no notes, quantity 1) and this new call is also
  // for a single unit — two people deliberately ordering the same
  // plain item never looks like this, since neither call would be
  // "detailing" an existing bare row within seconds of it being added.
  if (quantity === 1) {
    const recentCutoff = new Date(Date.now() - 15_000).toISOString();
    const { data: recentRows } = await admin
      .from("order_items")
      .select("id, quantity, notes")
      .eq("order_id", orderId)
      .eq("item_name", menuItem.name)
      .gte("created_at", recentCutoff)
      .order("created_at", { ascending: false })
      .limit(1);

    const candidate = recentRows?.[0];
    if (candidate && candidate.quantity === 1 && !candidate.notes) {
      const { data: existingMods } = await admin.from("order_item_modifiers").select("id").eq("order_item_id", candidate.id).limit(1);
      if (!existingMods || existingMods.length === 0) {
        if (input.notes) await must("update order item", admin.from("order_items").update({ notes: input.notes }).eq("id", candidate.id));
        if (matchedModifiers.length > 0) {
          await must("add modifiers", admin.from("order_item_modifiers").insert(
            matchedModifiers.map((m) => ({ order_item_id: candidate.id, modifier_id: m.id, modifier_name: m.name, price_delta_cents: chargedDeltaCents(menuItem, m, ctx) }))
          ));
        }
        const { subtotalCents, snapshot } = await recomputeOrder(orderId);
        return {
          success: true,
          added: { item: menuItem.name, quantity: 1, modifiers: matchedModifiers.map((m) => m.name) },
          running_subtotal: subtotalCents / 100,
          current_order: snapshot,
        };
      }
    }
  }

  // Charge whatever this item's real price is RIGHT NOW — for most
  // items that's just price_cents, but an item with time-based pricing
  // (e.g. a Breakfast Special) needs the actual current price locked
  // in at the moment it's added, not a stale price from whenever the
  // menu was quoted earlier in the call.
  // Then any active promotion that actually discounts this item (day/time
  // aware, best single promotion, never stacked) is applied on top, and the
  // discounted price is what's stored on the order line.
  const quote = quoteItemPrice(menuItem, ctx.context.activePromotions, ctx.context.business.timezone);
  const unitPriceCents = quote.unitPriceCents;

  // An item with no price set (an imported item nobody priced yet) used to
  // be kept off orders only by the prompt; a $0 order is placed and printed
  // with nothing to pay, so it went to the kitchen as free food. Its
  // regular price (before any promotion) plus the chosen options must be
  // more than $0 on a real call. The test chat can still use $0 items.
  const regularLineCents = (quote.priceBeforePromotionCents ?? unitPriceCents) + matchedModifiers.reduce((sum, m) => sum + (chargedDeltaCents(menuItem, m, ctx) || 0), 0);
  if (ctx.channel === "phone" && regularLineCents <= 0) {
    return {
      success: false,
      reason: `"${menuItem.name}" doesn't have a price set yet, so it can't be ordered by phone. Tell the caller it isn't available by phone right now and offer something else.`,
    };
  }

  const { data: orderItem, error } = await admin
    .from("order_items")
    .insert({
      order_id: orderId,
      menu_item_id: menuItem.id,
      item_name: menuItem.name,
      unit_price_cents: unitPriceCents,
      quantity,
      notes: input.notes || null,
    })
    .select("id")
    .single();

  if (error || !orderItem) return { success: false, reason: error?.message || "Could not add item." };

  if (matchedModifiers.length > 0) {
    await must("add modifiers", admin.from("order_item_modifiers").insert(
      matchedModifiers.map((m) => ({
        order_item_id: orderItem.id,
        modifier_id: m.id,
        modifier_name: m.name,
        price_delta_cents: chargedDeltaCents(menuItem, m, ctx),
      }))
    ));
  }

  const { subtotalCents, snapshot } = await recomputeOrder(orderId);

  return {
    success: true,
    added: {
      item: menuItem.name,
      quantity,
      modifiers: matchedModifiers.map((m) => m.name),
      unit_price: unitPriceCents / 100,
      ...(quote.promotion
        ? { promotion_applied: `${quote.promotion.title} (${quote.promotion.description})`, regular_unit_price: quote.priceBeforePromotionCents / 100 }
        : {}),
    },
    running_subtotal: subtotalCents / 100,
    current_order: snapshot,
  };
}

// A dedicated, single-call fix for "actually make that just 2" / "I only
// want 1" — changing the quantity of an item already on the order.
// Added because the only prior way to do this was remove_item_from_order
// followed by a second add_item_to_order call, which depends on the
// model actually completing BOTH steps; a model that says "I'll fix
// that" and only completes (or only attempts) one of them leaves the
// order silently wrong — exactly the real-world failure this closes.
/**
 * The most of one item a phone order takes. Real orders are a handful of
 * each; a bigger number is nearly always a mishearing ("fifty" for "fifteen",
 * "a hundred"), and a large catering order is better handled by a person.
 */
export const MAX_ITEM_QUANTITY = 50;

/**
 * Checks a quantity the model sent. A negative number used to be read as
 * zero (removing the item without saying so) and a fraction reached the
 * database as an error; both now come back as a reason to ask the caller.
 * Missing means 1 when adding. Zero is allowed only when changing a
 * quantity, where it means "take it off".
 */
function readQuantity(raw: unknown, allowZero: boolean): { ok: true; value: number } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return allowZero ? { ok: false, reason: "Say how many they want now (the new total)." } : { ok: true, value: 1 };
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n) || !Number.isInteger(n) || n < (allowZero ? 0 : 1)) {
    return {
      ok: false,
      reason: `Nothing changed: ${JSON.stringify(raw)} isn't a valid amount. Use a whole number${allowZero ? " for the new total (0 takes it off the order)" : " of at least 1"}. Ask the caller how many they want if you're not sure.`,
    };
  }
  if (n > MAX_ITEM_QUANTITY) {
    return {
      ok: false,
      reason: `Nothing changed: ${n} is more than ${MAX_ITEM_QUANTITY} of one item, which this phone line doesn't take in one order. Read the number back to the caller to make sure you heard it right. If they really want that many, offer to connect them to the restaurant for a large order (escalate_to_human).`,
    };
  }
  return { ok: true, value: n };
}

async function update_item_quantity(input: { item_name: string; quantity: number }, ctx: ToolContext): Promise<ToolResult> {
  const admin = createAdminClient();
  const { data: order } = await admin.from("orders").select("id").eq("call_id", ctx.callId).eq("status", "building").maybeSingle();
  if (!order) return { success: false, reason: "No order in progress." };

  const { data: matches } = await admin
    .from("order_items")
    .select("id")
    .eq("order_id", order.id)
    .ilike("item_name", input.item_name)
    .order("created_at", { ascending: false })
    .limit(1);

  if (!matches || matches.length === 0) return { success: false, reason: `"${input.item_name}" isn't in the current order.` };

  const q = readQuantity(input.quantity, true);
  if (!q.ok) return { success: false, reason: q.reason };
  const newQuantity = q.value;
  if (newQuantity <= 0) {
    // Same end state as remove_item_from_order — "change it to 0" means
    // take it off the order entirely.
    await must("remove order item", admin.from("order_items").delete().eq("id", matches[0].id));
  } else {
    await must("update order item", admin.from("order_items").update({ quantity: newQuantity }).eq("id", matches[0].id));
  }

  const { subtotalCents, snapshot } = await recomputeOrder(order.id);
  return { success: true, item: input.item_name, new_quantity: newQuantity <= 0 ? 0 : newQuantity, running_subtotal: subtotalCents / 100, current_order: snapshot };
}

// A dedicated, single-call fix for correcting an item's toppings/notes
// AFTER it's already on the order ("actually, no onions on that" said
// a beat after the item itself) — the same reasoning as
// update_item_quantity above, for the same failure mode: the previous
// way to do this was remove_item_from_order + add_item_to_order, which
// depends on the model completing both steps, and skipping the removal
// silently doubles the item instead of just fixing its modifiers.
// REPLACES the item's modifiers/notes outright (not additive) — the
// model should pass the item's full, final set of modifiers each time.
async function update_item_modifiers(input: { item_name: string; modifier_names?: string[]; notes?: string }, ctx: ToolContext): Promise<ToolResult> {
  const admin = createAdminClient();
  const { data: order } = await admin.from("orders").select("id").eq("call_id", ctx.callId).eq("status", "building").maybeSingle();
  if (!order) return { success: false, reason: "No order in progress." };

  const { data: matches } = await admin
    .from("order_items")
    .select("id, menu_item_id")
    .eq("order_id", order.id)
    .ilike("item_name", input.item_name)
    .order("created_at", { ascending: false })
    .limit(1);

  if (!matches || matches.length === 0) return { success: false, reason: `"${input.item_name}" isn't in the current order.` };

  const orderItemId = matches[0].id;
  const menuItem = ctx.context.menu.find((m) => m.id === matches[0].menu_item_id);

  await must("update order item", admin.from("order_items").update({ notes: input.notes || null }).eq("id", orderItemId));
  await must("clear modifiers", admin.from("order_item_modifiers").delete().eq("order_item_id", orderItemId));

  let matchedModifierNames: string[] = [];
  if (menuItem && input.modifier_names?.length) {
    const allModifiers = menuItem.modifier_groups.flatMap((g) => g.modifiers);
    const matchedModifiers = matchModifiers(allModifiers, input.modifier_names);
    if (matchedModifiers.length > 0) {
      await must("add modifiers", admin.from("order_item_modifiers").insert(
        matchedModifiers.map((m) => ({ order_item_id: orderItemId, modifier_id: m.id, modifier_name: m.name, price_delta_cents: chargedDeltaCents(menuItem, m, ctx) }))
      ));
    }
    matchedModifierNames = matchedModifiers.map((m) => m.name);
  }

  const { subtotalCents, snapshot } = await recomputeOrder(order.id);
  return { success: true, item: input.item_name, modifiers: matchedModifierNames, notes: input.notes || null, running_subtotal: subtotalCents / 100, current_order: snapshot };
}

async function remove_item_from_order(input: { item_name: string }, ctx: ToolContext): Promise<ToolResult> {
  const admin = createAdminClient();
  const { data: order } = await admin.from("orders").select("id").eq("call_id", ctx.callId).eq("status", "building").maybeSingle();
  if (!order) return { success: false, reason: "No order in progress." };

  const { data: matches } = await admin
    .from("order_items")
    .select("id")
    .eq("order_id", order.id)
    .ilike("item_name", input.item_name)
    .order("created_at", { ascending: false })
    .limit(1);

  if (!matches || matches.length === 0) return { success: false, reason: `"${input.item_name}" isn't in the current order.` };

  await must("remove order item", admin.from("order_items").delete().eq("id", matches[0].id));
  const { subtotalCents, snapshot } = await recomputeOrder(order.id);
  return { success: true, removed: input.item_name, running_subtotal: subtotalCents / 100, current_order: snapshot };
}

async function get_current_order(_input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const admin = createAdminClient();
  const { data: order } = await admin.from("orders").select("*").eq("call_id", ctx.callId).eq("status", "building").maybeSingle();
  if (!order) return { items: [], subtotal: 0 };

  const { data: items } = await admin.from("order_items").select("*").eq("order_id", order.id);
  // One query for all the items' modifiers instead of one per item.
  const itemIds = (items || []).map((i) => i.id);
  const { data: allMods } = itemIds.length
    ? await admin.from("order_item_modifiers").select("order_item_id, modifier_name").in("order_item_id", itemIds)
    : { data: [] as { order_item_id: string; modifier_name: string }[] };
  const itemsWithModifiers = (items || []).map((item) => ({
    name: item.item_name,
    quantity: item.quantity,
    modifiers: (allMods || []).filter((m) => m.order_item_id === item.id).map((m) => m.modifier_name),
    notes: item.notes,
  }));

  return { items: itemsWithModifiers, subtotal: order.subtotal_cents / 100 };
}

/**
 * The caller named an allergy: write it on the order for the kitchen
 * ("ALLERGY: tomatoes", printed at the top of the ticket) and report what
 * the menu text of the items already ordered says about it, so the AI can
 * point it out ("the cheeseburger comes with tomato") instead of only
 * noting it. Never says anything is safe.
 */
async function note_allergy(input: { allergy: string }, ctx: ToolContext): Promise<ToolResult> {
  const allergy = String(input.allergy || "").trim().slice(0, 120);
  if (!allergy) return { success: false, reason: "Say which allergy (for example \"tomatoes\" or \"peanuts\")." };
  const admin = createAdminClient();
  const { data: order } = await admin.from("orders").select("id, special_instructions").eq("call_id", ctx.callId).eq("status", "building").maybeSingle();

  let items: MenuTextItem[] = [];
  if (order) {
    const line = `ALLERGY: ${allergy}`;
    const current = order.special_instructions || "";
    if (!current.toLowerCase().includes(line.toLowerCase())) {
      await soft("note the allergy", admin.from("orders").update({ special_instructions: current ? `${current}\n${line}` : line }).eq("id", order.id));
    }
    const { data: rows } = await admin.from("order_items").select("id, item_name, menu_item_id").eq("order_id", order.id);
    const ids = (rows || []).map((r) => r.id);
    const { data: mods } = ids.length ? await admin.from("order_item_modifiers").select("order_item_id, modifier_name").in("order_item_id", ids) : { data: [] as { order_item_id: string; modifier_name: string }[] };
    items = (rows || []).map((r) => {
      const menuItem = ctx.context.menu.find((m) => m.id === r.menu_item_id) || ctx.context.menu.find((m) => m.name.toLowerCase() === r.item_name.toLowerCase());
      return { name: r.item_name, description: menuItem?.description || null, modifiers: (mods || []).filter((m) => m.order_item_id === r.id).map((m) => m.modifier_name) };
    });
  }
  const menuMentions = findAllergyMentions(allergy, items);
  return {
    success: true,
    noted_for_kitchen: Boolean(order),
    menu_mentions: menuMentions.map((m) => `${m.item}: the menu says "${m.menuSays}" (${m.allergen})`),
    instruction: menuMentions.length
      ? `Tell the caller now: "${headsUpLine(menuMentions)}" Then say you've noted the allergy for the kitchen but can't guarantee anything, so they should tell the staff at pickup.`
      : order
        ? "The menu text for their items doesn't mention it, which doesn't mean it's safe. Say you've noted the allergy for the kitchen but can't guarantee anything, so they should tell the staff at pickup. If they add more items later, call note_allergy again."
        : "Nothing is ordered yet. Remember the allergy, and call note_allergy again once they've ordered, so it's written on the order and checked against their items.",
  };
}

async function confirm_and_place_order(
  input: { customer_name: string; phone?: string; number_confirmed?: boolean; text_consent?: boolean; special_instructions?: string; payment_method?: "card" | "cash" },
  ctx: ToolContext
): Promise<ToolResult> {
  const admin = createAdminClient();
  // Cash at pickup (migration 052): nothing is texted, so the texting
  // checks below don't apply; the order prints straight away.
  const wantsCash = input.payment_method === "cash";

  // Same hard cutoff as add_item_to_order. Checked again here (not just
  // when items were added) because a call can sit in progress across
  // the exact moment a business's closing time passes.
  if (!isBusinessOpenNow(ctx.context.business, ctx.context.hours, closedDatesOf(ctx.context))) {
    return { success: false, reason: "This business is currently closed and can't accept orders right now. Tell the customer you're closed rather than placing this order." };
  }

  // Where the payment link goes. By default, the number they're calling
  // from: a number heard over the phone can be misheard, and one wrong digit
  // texts a stranger. A different number is used only when the caller asked
  // for it and the assistant read it back (number_confirmed).
  const destination = wantsCash ? resolveCashPhone(input, ctx) : resolveTextDestination(input, ctx);
  if (!destination.ok) return { success: false, reason: destination.reason };
  const textTo = destination.phone;

  const { data: order } = await admin.from("orders").select("*").eq("call_id", ctx.callId).eq("status", "building").maybeSingle();
  if (!order) return placedOrderFollowUp(ctx, textTo);

  // The allergy question is a safety step, so it's enforced here rather
  // than left to the AI's memory: a change of topic made it skip the
  // question (launch test, Dec 2). Asked once per call, or the caller
  // brought allergies up themselves.
  if (ctx.channel === "phone" && !(await allergyQuestionDone(ctx))) {
    return { success: false, reason: ALLERGY_FIRST_REASON };
  }

  // Three independent reads at once: the emptiness check, the subtotal
  // recomputed from the actual items (not trusting the stored number —
  // whether an order is "free" decides if payment is skipped, so that
  // decision must not rest on a value that could be stale or wrong), and
  // whether this caller is already a customer. They only read (the
  // subtotal write is the same value the order already has), so doing them
  // together changes nothing about what happens — it just stops the caller
  // waiting through three round trips in a row.
  const business = ctx.context.business;
  const [{ data: orderItems }, preClaimSubtotal, { data: existingCustomer }] = await Promise.all([
    admin.from("order_items").select("id").eq("order_id", order.id),
    recomputeOrderSubtotal(order.id),
    admin.from("customers").select("*").eq("business_id", ctx.businessId).eq("phone", textTo).order("created_at", { ascending: true }).limit(1).maybeSingle(),
  ]);
  if (!orderItems || orderItems.length === 0) return { success: false, reason: "The order is empty — add at least one item first." };

  // order.subtotal_cents is kept current by recomputeOrderSubtotal on every
  // add/remove; the figure just computed decides whether this order has
  // anything to collect at all. (A $0 subtotal is always a $0 total
  // regardless of tax, so this doesn't need an actual Stripe Tax call.)
  const isFreeOrder = preClaimSubtotal === 0;

  // Phone payments (Stripe Connect) are mandatory for every REAL phone
  // order with an actual cost — there is no pay-at-pickup path for a
  // priced order. Two things are exempt from needing Stripe connected
  // at all: a genuinely free order (nothing to collect, so nothing to
  // gate on payment — and Stripe itself refuses a $0 Checkout Session
  // anyway), and the "test" channel, the dashboard's own preview chat
  // (app/api/ai/chat/route.ts) — the owner talking to their own AI,
  // never an actual customer or a real order.
  if (wantsCash && !isFreeOrder) {
    // accepts_cash only exists once migration 052 has run; before that it
    // reads as undefined and cash stays off.
    if (business.accepts_cash !== true) return { success: false, reason: CASH_OFF_REASON };
    if (existingCustomer?.card_only_since) return { success: false, reason: CARD_ONLY_REASON };
    if (business.cash_max_cents && preClaimSubtotal > business.cash_max_cents) {
      return { success: false, reason: cashLimitReason(business.cash_max_cents) };
    }
  }
  if (!wantsCash && ctx.channel === "phone" && !isFreeOrder && (!business.stripe_connect_charges_enabled || !business.stripe_connect_account_id)) {
    return {
      success: false,
      reason:
        "This business hasn't finished setting up phone payments yet, so orders can't be taken over the phone right now — tell the customer you're unable to take their order at the moment and offer to escalate a message for the business to call them back.",
    };
  }
  // The payment link only works if it can be texted, and until the
  // restaurant's texting registration is approved the carriers reject
  // every text (while the AI would have said "I just texted you a link").
  if (!wantsCash && ctx.channel === "phone" && !isFreeOrder && ctx.context.textingApproved === false) {
    return { success: false, reason: TEXTING_NOT_READY_REASON };
  }
  // Nothing is texted to a caller who hasn't said yes to it on this call
  // (the SMS Terms the carriers approved promise exactly that).
  if (!wantsCash && ctx.channel === "phone" && input.text_consent !== true) {
    return { success: false, reason: TEXT_CONSENT_REASON };
  }
  // ...and the flag alone isn't trusted: the conversation must show the
  // question and the caller's yes (lib/ai/textConsent.ts).
  if (!wantsCash && ctx.channel === "phone" && ctx.recentWords) {
    const consent = checkTextConsent(ctx.recentWords.lastAssistant, ctx.recentWords.customer[0]);
    if (!consent.ok) {
      console.warn(`[tools] call ${ctx.callId}: text consent not shown in the conversation (${consent.why}); asking the caller first.`);
      return { success: false, reason: consent.why === "not_asked" ? TEXT_CONSENT_NOT_ASKED_REASON : TEXT_CONSENT_NO_YES_REASON };
    }
  }

  let customerId = existingCustomer?.id;
  if (!customerId) {
    const { data: newCustomer } = await admin.from("customers").insert({ business_id: ctx.businessId, name: input.customer_name, phone: textTo }).select("id").single();
    customerId = newCustomer?.id;
    // Two overlapping confirms for a new caller both created a customer.
    // Both requests now settle on the earliest record, and each removes the
    // duplicate it made, so the caller ends up with one customer record and
    // one order history.
    if (customerId) {
      const { data: earliest } = await admin
        .from("customers")
        .select("id")
        .eq("business_id", ctx.businessId)
        .eq("phone", textTo)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .limit(1)
        .maybeSingle();
      if (earliest && earliest.id !== customerId) {
        await soft("remove duplicate customer", admin.from("customers").delete().eq("id", customerId));
        customerId = earliest.id;
      }
    }
  }

  // Conditioned on status still being "building" — an atomic claim, not
  // just a write. If two overlapping requests for the same call both reach
  // this point, only the first one's update matches a row; the second gets
  // the placed order's payment details back instead (placedOrderFollowUp)
  // and must NOT print a second ticket, start a second checkout, or text
  // twice.
  const { data: claimedOrder } = await admin
    .from("orders")
    .update({
      status: "confirmed",
      customer_id: customerId,
      customer_name: input.customer_name,
      phone: textTo,
      special_instructions: mergeInstructions(order.special_instructions, input.special_instructions),
    })
    .eq("id", order.id)
    .eq("status", "building")
    .select("id")
    .maybeSingle();

  if (!claimedOrder) return placedOrderFollowUp(ctx, textTo, { racing: true });

  // Proof the caller agreed to the text, kept 4 years (migration 040), long
  // after the 90-day transcript is gone: their own words when they said yes.
  // (A cash order texts nothing, so there's no consent to record.)
  if (ctx.channel === "phone" && !wantsCash) {
    await soft(
      "record texting consent",
      admin.from("sms_consents").insert({
        business_id: ctx.businessId,
        order_id: order.id,
        call_id: ctx.callId,
        phone: textTo,
        method: "verbal_on_call",
        // The question asked and the caller's answer, as proof.
        evidence: (`Asked: "${(ctx.recentWords?.lastAssistant || "").slice(0, 200)}" Caller: "${(ctx.recentWords?.customer?.[0] || "").slice(0, 200)}"`).slice(0, 500),
      })
    );
  }

  // If anything below fails before the payment link exists, the claim is
  // undone: the order goes back to "building", so the AI can simply try
  // again. It used to sit as "confirmed" with nothing to pay, which reports
  // counted as a sale, while a retry was told "No order to confirm".
  const releaseClaim = () =>
    Promise.all([
      soft("put the order back to building", admin.from("orders").update({ status: "building" }).eq("id", order.id).eq("status", "confirmed").neq("payment_status", "paid")),
      soft("reset call outcome", admin.from("calls").update({ outcome: "no_action" }).eq("id", ctx.callId).eq("outcome", "order_placed")),
    ]);

  try {
    // Everything below is independent of everything else in this block, so it
    // runs together instead of one step after another:
    //   - the call is marked "order placed" (bookkeeping, never blocks);
    //   - the order, its items and their modifiers are read for the kitchen
    //     ticket;
    //   - the real sales tax is calculated by Stripe Tax from the business's
    //     own address (lib/billing/stripeTax.ts) — not a manually-entered
    //     percentage. It only needs the subtotal, which was just computed.
    //     Works the same whether or not a printer tablet is paired: the AI
    //     always quotes and records the real total, and the order shows up on
    //     the dashboard with the right tax/total even if it just sits at
    //     "confirmed" for the owner to ring in manually.
    // The tax call is the slow one (a round trip to Stripe), so starting it
    // alongside the database reads, rather than after them, takes the reads
    // off the critical path entirely.
    const taxPromise = calculateTaxCents(business, preClaimSubtotal);
    const [, orderWithItemsRes, itemsRes] = await Promise.all([
      soft("record call outcome", admin.from("calls").update({ outcome: "order_placed" }).eq("id", ctx.callId)),
      admin.from("orders").select("*").eq("id", order.id).single(),
      admin.from("order_items").select("*").eq("order_id", order.id),
    ]);
    const itemIds = (itemsRes.data || []).map((i) => i.id);
    const modifiersRes = itemIds.length ? await admin.from("order_item_modifiers").select("*").in("order_item_id", itemIds) : { data: [] };

    // Attempt to actually send this to the kitchen printer app. If this
    // fails (not paired, printer offline), the order still exists and
    // shows up on the business's Orders dashboard with the failure
    // reason — the customer still hears their order was placed, and the
    // business follows up manually rather than the customer being told
    // something went wrong mid-call for a problem that isn't theirs to
    // solve.
    const fullOrder: OrderWithItems = {
      ...orderWithItemsRes.data,
      items: (itemsRes.data || []).map((i) => ({ ...i, modifiers: (modifiersRes.data || []).filter((m) => m.order_item_id === i.id) })),
    };

    // The tax was calculated from the subtotal computed a moment ago; the
    // row just read must agree. If it somehow doesn't, recalculate from the
    // row rather than charge tax on a different amount than the order holds.
    const taxCents =
      fullOrder.subtotal_cents === preClaimSubtotal ? await taxPromise : await calculateTaxCents(business, fullOrder.subtotal_cents);
    const totalCents = fullOrder.subtotal_cents + taxCents;
    fullOrder.tax_cents = taxCents;
    fullOrder.total_cents = totalCents;
    // Started now, awaited before each return below. soft() never throws.
    const saveTax = soft("save order tax", admin.from("orders").update({ tax_cents: taxCents, total_cents: totalCents }).eq("id", order.id));

    // Cash at pickup: no payment link and no text. The order prints now
    // with "COLLECT $X" on the ticket (payment_status stays "not_required",
    // the pay-at-pickup value) until staff tap "Paid in cash" on the
    // tablet. HavnLine's fee on it is recorded here and billed nightly
    // (app/api/cron/cash-fees).
    if (wantsCash && totalCents > 0) {
      if (business.cash_max_cents && totalCents > business.cash_max_cents) {
        await saveTax;
        await releaseClaim();
        return { success: false, reason: cashLimitReason(business.cash_max_cents, totalCents) };
      }
      await saveTax;
      const feeBps = effectivePlatformFeeBps(business) || 0;
      const { error: cashError } = await admin
        .from("orders")
        .update({ payment_method: "cash", payment_status: "not_required", cash_fee_cents: Math.round((totalCents * feeBps) / 10000) })
        .eq("id", order.id);
      if (cashError) {
        console.error(`[tools] could not mark order ${order.id} as cash (run migration 052):`, cashError.message);
        await releaseClaim();
        return { success: false, reason: CASH_OFF_REASON };
      }
      fullOrder.payment_method = "cash";
      fullOrder.payment_status = "not_required";
      let printed = false;
      if (business.printer_app_paired_at) {
        const queued = await queuePrintJob(fullOrder, business);
        printed = queued.success;
        if (queued.success) {
          await soft("mark order submitted", admin.from("orders").update({ status: "submitted", submitted_at: new Date().toISOString() }).eq("id", order.id));
        } else {
          await soft("record print error", admin.from("orders").update({ submit_error: queued.error }).eq("id", order.id));
        }
      }
      return { success: true, order_id: order.id, total: totalCents / 100, cash: true, placed: true, sent_to_kitchen: printed, tablet_paired: Boolean(business.printer_app_paired_at) };
    }

    // Test channel: simulate a completed payment instead of touching
    // Stripe or texting a real phone number — this is the owner's own
    // preview chat, not a real order, so there's no payment to actually
    // collect and no real customer number to send anything to. Still
    // queues a real kitchen ticket if a printer's paired, so this is
    // also the easiest way to test the printer without spending anything
    // or having to actually call in. Reply keeps saying a payment link
    // was texted so the preview sounds like a real call, even though
    // nothing was actually sent.
    if (ctx.channel === "test") {
      await saveTax;
      await soft("mark order paid", admin.from("orders").update({ payment_status: "paid" }).eq("id", order.id));
      if (business.printer_app_paired_at) {
        const queued = await queuePrintJob(fullOrder, business);
        if (queued.success) {
          await soft("mark order submitted", admin.from("orders").update({ status: "submitted", submitted_at: new Date().toISOString() }).eq("id", order.id));
        } else {
          await soft("record print error", admin.from("orders").update({ submit_error: queued.error }).eq("id", order.id));
        }
      }
      return { success: true, order_id: order.id, total: totalCents / 100, payment_link_sent: true, test_mode: true };
    }

    // A genuinely free order (comped, 100%-off promo, a $0 item used to
    // test the flow) — nothing to collect, so it's placed immediately
    // with no Checkout Session and no payment link. This also covers
    // testing the printer on a real call without Stripe connected or
    // spending anything: price a menu item at $0 and call in.
    if (totalCents === 0) {
      await saveTax;
      await soft("mark order paid", admin.from("orders").update({ payment_status: "paid" }).eq("id", order.id));
      if (business.printer_app_paired_at) {
        const queued = await queuePrintJob(fullOrder, business);
        if (queued.success) {
          await soft("mark order submitted", admin.from("orders").update({ status: "submitted", submitted_at: new Date().toISOString() }).eq("id", order.id));
        } else {
          await soft("record print error", admin.from("orders").update({ submit_error: queued.error }).eq("id", order.id));
        }
      }
      const smsBody = `Order confirmed at ${business.name}! Total: $0.00. We'll have it ready for pickup soon. Msg&data rates may apply. Reply HELP for help, STOP to cancel.`;
      const sent = await smsClient.send(ctx.businessId, textTo, smsBody);
      if (!sent.sent) console.error(`[tools] free-order confirmation text for order ${order.id} not sent: ${sent.reason}`);
      return { success: true, order_id: order.id, total: 0, payment_link_sent: false, free_order: true };
    }

    // Reaching here means channel === "phone" with a real, nonzero total
    // (test and free orders already returned above), where the earlier
    // check already guarantees this is set — this is just satisfying the
    // type checker, not a real runtime path.
    if (!business.stripe_connect_account_id) {
      await saveTax;
      await releaseClaim();
      return { success: false, reason: "This business hasn't finished setting up phone payments yet." };
    }

    // An order never goes to the kitchen on the strength of a phone call
    // alone: it sits at payment_status "awaiting_payment" until the
    // customer actually pays the texted link, and only the Connect
    // webhook (lib/billing/connectPayments.ts) triggers the kitchen print
    // and the "payment received" text.
    // The customer pays on HavnLine's own page (app/pay/[token]): a
    // payment started on the restaurant's Stripe account, behind a long
    // random link. Stable idempotency key: a retry of this same turn must
    // never start a second payment.
    const payment = await createOrderPayment({
      connectedAccountId: business.stripe_connect_account_id,
      orderId: order.id,
      businessId: ctx.businessId,
      businessName: business.name,
      totalCents,
      platformFeeBps: effectivePlatformFeeBps(business),
      idempotencyKey: `order-payment:${order.id}`,
    });

    if (!payment.paymentIntentId) {
      await saveTax;
      await releaseClaim();
      return { success: false, reason: PAYMENT_NOT_STARTED_REASON };
    }

    await saveTax;
    // The payment id and link must be saved before the link goes out: the
    // page finds the order by its token, and the webhook checks the
    // payment against this id. If the save fails, the payment is cancelled
    // and no link is sent, rather than texting a link that can't work.
    const token = newPayToken();
    const url = payUrl(token);
    const { error: saveError } = await admin
      .from("orders")
      .update({
        payment_status: "awaiting_payment",
        stripe_payment_intent_id: payment.paymentIntentId,
        pay_token: token,
        payment_expires_at: payLinkExpiry(),
        payment_link_url: url,
      })
      .eq("id", order.id);
    if (saveError) {
      console.error(`[tools] could not save the payment link for order ${order.id} (run migration 047):`, saveError.message);
      await cancelOrderPayment(business.stripe_connect_account_id, payment.paymentIntentId);
      await releaseClaim();
      return { success: false, reason: PAYMENT_NOT_STARTED_REASON };
    }
    await recordCheckoutAccount("orders", order.id, business.stripe_connect_account_id);
    await soft("record payment method", admin.from("orders").update({ payment_method: "card" }).eq("id", order.id));

    return await textPaymentLink(ctx, { orderId: order.id, url, totalCents, phone: textTo });
  } catch (err) {
    // An unexpected failure (a database or network error): undo the claim
    // so the order can be retried, and tell the AI honestly.
    console.error(`[tools] confirm_and_place_order failed for order ${order.id}:`, err);
    await releaseClaim();
    return { success: false, reason: PAYMENT_NOT_STARTED_REASON };
  }
}

const TEXT_CONSENT_NOT_ASKED_REASON =
  "You haven't asked the caller yet whether you can text them, so nothing was sent and the order isn't placed. Ask them now, plainly, with no apology and no explanation of why you're asking, in these words: \"Your order won't go through until it's paid. Is it okay to text you a payment link at the number you're calling from?\" Wait for a clear yes, then call confirm_and_place_order again with text_consent: true. If they say no, explain that paying by the texted link is the only way to place a phone order here, and offer to have someone from the restaurant call them back (escalate_to_human).";
const TEXT_CONSENT_NO_YES_REASON =
  "The caller hasn't clearly said yes to being texted, so nothing was sent and the order isn't placed. Ask again, plainly, with no apology and no explanation of why you're asking: \"Is it okay to text you a payment link at the number you're calling from?\" Only with a clear yes, call confirm_and_place_order again with text_consent: true. If they said no, explain that paying by the texted link is the only way to place a phone order here, and offer a callback from the restaurant (escalate_to_human).";
const TEXT_CONSENT_REASON =
  "Before placing the order, ask the caller if it's okay to text the payment link to the number they're calling from (or the number they gave), and wait for a clear yes. Then call confirm_and_place_order again with text_consent: true. If they say no, explain that paying by the texted link is the only way to place a phone order here, and offer to have someone from the restaurant call them back (escalate_to_human).";

/** Keeps allergy lines note_allergy already wrote when the order is placed with its own notes. */
function mergeInstructions(existing: string | null | undefined, given: string | null | undefined): string | null {
  const lines = [...(existing || "").split("\n"), ...(given || "").split("\n")].map((l) => l.trim()).filter(Boolean);
  const seen = new Set<string>();
  const out = lines.filter((l) => (seen.has(l.toLowerCase()) ? false : (seen.add(l.toLowerCase()), true)));
  return out.length ? out.join("\n") : null;
}

const CASH_OFF_REASON =
  "This restaurant doesn't take cash for phone orders, so nothing was placed. Tell the caller that phone orders are paid by card through a texted link, and ask if that's okay.";
const CARD_ONLY_REASON =
  "This caller's number can only pay by card (a cash order from it wasn't picked up), so nothing was placed. Tell them plainly and kindly, for example: \"Since your last cash order wasn't picked up, this one needs to be paid by card. I'll text you a secure link, and your order goes to the kitchen once it's paid.\" Ask if that's okay. If they say yes, ask permission to text and place it with payment_method \"card\".";

const ALLERGY_FIRST_REASON =
  "Nothing was placed yet: the allergy question hasn't been asked on this call. Ask it now, in one short line: \"Before I put that in, does anyone have a food allergy the kitchen should know about?\" If they name one, call note_allergy. Then place the order (you don't need to read the whole order back again).";

/** True once the allergy question was asked on this call, or the caller already talked about allergies. */
export async function allergyQuestionDone(ctx: ToolContext): Promise<boolean> {
  if (ctx.callerAllergies?.length) return true;
  if (/allerg/i.test(ctx.recentWords?.lastAssistant || "")) return true;
  if ((ctx.recentWords?.customer || []).some((w) => /allerg|can'?t eat/i.test(w))) return true;
  const { data, error } = await createAdminClient()
    .from("call_messages")
    .select("id")
    .eq("call_id", ctx.callId)
    .in("role", ["ai", "customer"])
    .or("content.ilike.%allerg%,content.ilike.%can't eat%")
    .limit(1);
  if (error) return true; // never block an order on a lookup that failed
  return (data || []).length > 0;
}
function cashLimitReason(maxCents: number, totalCents?: number): string {
  const max = `$${(maxCents / 100).toFixed(2)}`;
  return `Cash at pickup is only for orders up to ${max}${totalCents ? ` and this one comes to $${(totalCents / 100).toFixed(2)}` : ""}, so nothing was placed. Tell the caller, and ask whether they'd like to pay by card through a texted link instead, or take something off the order.`;
}

/**
 * The number on a cash order: no text goes to it, but it's how the
 * restaurant reaches the caller and how a no-show is remembered. The
 * number they're calling from, or one they gave and confirmed.
 */
function resolveCashPhone(input: { phone?: string; number_confirmed?: boolean }, ctx: ToolContext): { ok: true; phone: string } | { ok: false; reason: string } {
  const spoken = (input.phone || "").trim();
  if (ctx.channel === "phone" && usablePhone(ctx.callerPhone)) return { ok: true, phone: ctx.callerPhone as string };
  if (ctx.channel === "test") return { ok: true, phone: spoken || "test" };
  if (usablePhone(spoken) && input.number_confirmed) return { ok: true, phone: spoken };
  return {
    ok: false,
    reason: "The caller's number is hidden. For a cash order the restaurant needs a number to reach them: ask for their phone number, read every digit back, and once they confirm call confirm_and_place_order again with it in phone and number_confirmed: true.",
  };
}

const TEXTING_NOT_READY_REASON =
  "This restaurant can't text payment links yet (its texting registration is still being approved), and every phone order is paid through a texted link, so orders can't be taken over the phone right now. Tell the caller that plainly, and offer to connect them to the restaurant or take a message for a callback.";

const PAYMENT_NOT_STARTED_REASON =
  "The payment link couldn't be created right now, so the order has NOT been placed (it's still open and nothing was charged). Tell the caller that, and offer to try once more (call confirm_and_place_order again) or to connect them to the restaurant.";

function usablePhone(phone: string | null | undefined): boolean {
  return normalizePhoneDigits(phone || "").length >= 10;
}

function samePhone(a: string, b: string): boolean {
  return normalizePhoneDigits(a).slice(-10) === normalizePhoneDigits(b).slice(-10);
}

function resolveTextDestination(
  input: { phone?: string; number_confirmed?: boolean },
  ctx: ToolContext
): { ok: true; phone: string } | { ok: false; reason: string } {
  const spoken = (input.phone || "").trim();
  const callerId = ctx.channel === "phone" && usablePhone(ctx.callerPhone) ? (ctx.callerPhone as string) : null;

  if (!usablePhone(spoken)) {
    if (callerId) return { ok: true, phone: callerId };
    if (ctx.channel === "test") return { ok: true, phone: spoken || "test" };
    return {
      ok: false,
      reason:
        "The caller's number is hidden, so there's no number to text the payment link to. Ask for a mobile number, read every digit back, and once they confirm call confirm_and_place_order again with it in phone and number_confirmed: true.",
    };
  }
  if (callerId && samePhone(spoken, callerId)) return { ok: true, phone: callerId };
  if (ctx.channel === "phone" && !input.number_confirmed) {
    const digits = normalizePhoneDigits(spoken).split("").join(" ");
    return {
      ok: false,
      reason: `That isn't the number they're calling from. Before texting a different number, read it back digit by digit ("that's ${digits}, right?") and get a clear yes, then call confirm_and_place_order again with number_confirmed: true. Or leave phone out to text the number they're calling from.`,
    };
  }
  return { ok: true, phone: spoken };
}

/**
 * Texts the payment link and reports honestly whether it went out. Twilio
 * accepting the message isn't the end: a carrier can still reject it a few
 * seconds later, which the sms-status webhook records on the order, and
 * the next turn's CURRENT ORDER block then tells the AI (orderState.ts).
 */
async function textPaymentLink(ctx: ToolContext, link: { orderId: string; url: string; totalCents: number; phone: string }): Promise<ToolResult> {
  const admin = createAdminClient();
  const business = ctx.context.business;
  const body = `${business.name}: your order total is $${(link.totalCents / 100).toFixed(2)}. Pay here to send it to the kitchen: ${link.url} (link expires in 30 min). Msg&data rates may apply. Reply STOP to opt out.`;
  const statusCallback = withCallKey(`${getSiteUrl()}/api/webhooks/twilio/sms-status?orderId=${link.orderId}`, link.orderId);
  // "sending" first: Twilio's delivery report can arrive before this
  // function finishes, and must not be overwritten by a later "sent".
  await soft("mark the payment text sending", admin.from("orders").update({ payment_link_sms_status: "sending", payment_link_sms_error: null, phone: link.phone }).eq("id", link.orderId));
  const sent = await smsClient.send(ctx.businessId, link.phone, body, { statusCallback });

  if (!sent.sent) {
    await soft(
      "record the failed payment text",
      admin.from("orders").update({ payment_link_sms_status: "failed", payment_link_sms_error: (sent.reason || "not sent").slice(0, 300) }).eq("id", link.orderId)
    );
    return {
      success: false,
      payment_link_sent: false,
      order_id: link.orderId,
      total: link.totalCents / 100,
      reason:
        "The payment link text could NOT be sent, so the caller won't receive it and the order is not going to the kitchen. Tell them that plainly. Offer to text a different mobile number (read the digits back, then call confirm_and_place_order with it in phone and number_confirmed: true), or to connect them to the restaurant.",
    };
  }

  await soft("record the payment text", admin.from("orders").update({ payment_link_sms_status: "sent" }).eq("id", link.orderId).eq("payment_link_sms_status", "sending"));
  return { success: true, order_id: link.orderId, total: link.totalCents / 100, payment_link_sent: true };
}

const BEING_PLACED_NOTE =
  "This order is being placed by a request already in progress, and its payment link is being texted now. Tell the caller the link is on its way and the order goes to the kitchen once it's paid.";

/**
 * confirm_and_place_order found no order being built: it was already
 * placed on this call (a repeated request, or the caller wants the link
 * re-texted). Never a bare "already placed": the AI always gets the
 * payment details, and a link that didn't arrive is re-sent.
 */
async function placedOrderFollowUp(ctx: ToolContext, textTo: string, options: { racing?: boolean } = {}): Promise<ToolResult> {
  const admin = createAdminClient();
  const { data: placed } = await admin
    .from("orders")
    .select("*")
    .eq("call_id", ctx.callId)
    .in("status", ["confirmed", "submitted"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (placed?.payment_status === "paid") return { success: true, already_placed: true, paid: true, order_id: placed.id, total: placed.total_cents / 100 };
  if (placed?.payment_method === "cash") return { success: true, already_placed: true, cash: true, placed: true, order_id: placed.id, total: placed.total_cents / 100 };

  if (placed?.payment_status === "awaiting_payment" && placed.payment_link_url) {
    const lastTextFailed = placed.payment_link_sms_status === "failed" || placed.payment_link_sms_status === "undelivered";
    const differentNumber = !placed.phone || !samePhone(placed.phone, textTo);
    if (lastTextFailed || differentNumber) {
      return textPaymentLink(ctx, { orderId: placed.id, url: placed.payment_link_url, totalCents: placed.total_cents, phone: textTo });
    }
    return { success: true, already_placed: true, payment_link_sent: true, order_id: placed.id, total: placed.total_cents / 100 };
  }

  if (options.racing) return { success: true, already_placed: true, payment_link_sent: true, note: BEING_PLACED_NOTE };
  return { success: false, reason: "No order to confirm — add items first." };
}

async function escalate_to_human(input: { reason: string; summary: string }, ctx: ToolContext): Promise<ToolResult> {
  const admin = createAdminClient();
  await soft("record escalation", admin.from("calls").update({ outcome: "escalated", escalation_reason: input.reason }).eq("id", ctx.callId));

  // During open hours on a real phone call, ring the restaurant's main
  // phone so a person can pick up now. The escalation email is held
  // back in that case: the dial-status webhook sends it only if nobody
  // answers (if someone does, there is nothing to follow up on).
  let alreadyAttempted = false;
  if (ctx.channel === "phone") {
    const { data: prior } = await admin
      .from("call_messages")
      .select("id")
      .eq("call_id", ctx.callId)
      .eq("role", "system")
      .like("content", `${LIVE_TRANSFER_MARKER}%`)
      .limit(1);
    alreadyAttempted = (prior || []).length > 0;
  }
  const live = shouldAttemptLiveTransfer({
    channel: ctx.channel,
    restaurantPhone: escalationTargetPhone(ctx.context.business),
    isOpen: isBusinessOpenNow(ctx.context.business, ctx.context.hours, closedDatesOf(ctx.context)),
    alreadyAttempted,
    callerPhone: ctx.callerPhone,
  });

  if (live) {
    return {
      logged: true,
      live_transfer: true,
      message:
        "Connecting the caller to the restaurant's phone now. Say one short sentence like 'Let me get someone for you.' If nobody picks up, it will be logged for a callback automatically.",
    };
  }

  runAfterResponse("escalation email", sendEscalationEmail(ctx.businessId, ctx.callId));
  return { logged: true, message: "This has been logged for the business to follow up on." };
}

async function transfer_call(_input: unknown, _ctx: ToolContext): Promise<ToolResult> {
  return { transferring: true };
}

// There is deliberately no free-form "send a text" tool. The only texts a
// caller gets are the ones they agreed to on the call: the payment link,
// then the payment receipt (and a refund notice if they're refunded).

/**
 * add_item_to_order, plus the allergy check: when the caller has named an
 * allergy on this call, it goes on the order (ALLERGY: x, once) and the new
 * item's menu text is checked against it. A match comes back as
 * allergy_warning, which the AI must say (and the reply is checked for it
 * in lib/ai/receptionist.ts).
 */
async function add_item_with_allergy_check(input: Parameters<typeof add_item_to_order>[0], ctx: ToolContext): Promise<ToolResult> {
  const result = await add_item_to_order(input, ctx);
  const allergies = ctx.callerAllergies || [];
  const added = result.added as { item?: string; modifiers?: string[] } | undefined;
  if (!allergies.length || result.success !== true || !added?.item) return result;
  const admin = createAdminClient();
  const { data: order } = await admin.from("orders").select("id, special_instructions").eq("call_id", ctx.callId).eq("status", "building").maybeSingle();
  if (order) {
    const current = order.special_instructions || "";
    const missing = allergies.map((a) => `ALLERGY: ${a}`).filter((line) => !current.toLowerCase().includes(line.toLowerCase()));
    if (missing.length) await soft("note the allergy", admin.from("orders").update({ special_instructions: [current, ...missing].filter(Boolean).join("\n") }).eq("id", order.id));
  }
  const menuItem = ctx.context.menu.find((m) => m.name.toLowerCase() === added.item!.toLowerCase());
  const mentions = allergies.flatMap((a) => findAllergyMentions(a, [{ name: added.item!, description: menuItem?.description || null, modifiers: added.modifiers || [] }]));
  if (!mentions.length) return { ...result, allergy_noted_for_kitchen: allergies };
  return {
    ...result,
    allergy_noted_for_kitchen: allergies,
    allergy_warning: mentions.map((m) => `${m.item}: the menu says "${m.menuSays}" (${m.allergen})`),
    allergy_instruction: `Tell the caller now: "${headsUpLine(mentions)}"`,
  };
}

export const TOOL_HANDLERS: Record<string, (input: any, ctx: ToolContext) => Promise<ToolResult>> = {
  get_business_information,
  get_menu,
  lookup_customer,
  create_customer,
  add_item_to_order: add_item_with_allergy_check,
  remove_item_from_order,
  update_item_quantity,
  update_item_modifiers,
  get_current_order,
  note_allergy,
  confirm_and_place_order,
  escalate_to_human,
  transfer_call,
};

export const TOOL_DEFINITIONS = [
  { name: "get_business_information", description: "Get the business's address, phone, and hours.", input_schema: { type: "object" as const, properties: {} } },
  { name: "get_menu", description: "Get the full menu with prices and add-ons/modifiers. Call this before taking an order if you need to check an item, price, or available modifiers.", input_schema: { type: "object" as const, properties: {} } },
  { name: "lookup_customer", description: "Look up an existing customer by phone number.", input_schema: { type: "object" as const, properties: { phone: { type: "string" } }, required: ["phone"] } },
  { name: "create_customer", description: "Create a new customer record.", input_schema: { type: "object" as const, properties: { name: { type: "string" }, phone: { type: "string" } }, required: ["name", "phone"] } },
  {
    name: "add_item_to_order",
    description: "Add one menu item to the order currently being built on this call. Only use items and modifiers that actually exist on the menu — never invent one. Call this once per distinct item the customer orders.",
    input_schema: {
      type: "object" as const,
      properties: {
        item_name: { type: "string", description: "Must match a real menu item name exactly, and be the item the caller actually chose. If their words fit several items (\"fries\", \"a coke\" when there are several), ask which one first." },
        quantity: { type: "number" },
        modifier_names: { type: "array", items: { type: "string" }, description: "Names of any add-ons/modifiers the customer chose, e.g. [\"Large\", \"Extra cheese\"]." },
        notes: { type: "string", description: "Free-text special request for this item, e.g. \"no onions\"." },
      },
      required: ["item_name"],
    },
  },
  { name: "remove_item_from_order", description: "Remove an item the customer changed their mind about ENTIRELY, from the order currently being built. If they just want a different amount of something still on the order, use update_item_quantity instead — don't remove and re-add just to change a number.", input_schema: { type: "object" as const, properties: { item_name: { type: "string" } }, required: ["item_name"] } },
  {
    name: "update_item_quantity",
    description: "Change how many of an item already on the order the customer wants (e.g. they said 2 but meant 1, or want to bump it to 3) — use this instead of remove_item_from_order + add_item_to_order for a quantity-only change. Setting quantity to 0 removes it.",
    input_schema: {
      type: "object" as const,
      properties: {
        item_name: { type: "string", description: "Must match the item's name on the current order exactly." },
        quantity: { type: "number", description: "The new total quantity for this item, not a delta — e.g. 1, not \"-1\"." },
      },
      required: ["item_name", "quantity"],
    },
  },
  {
    name: "update_item_modifiers",
    description: "Change the toppings/add-ons or notes on an item already on the order (e.g. the customer adds \"no onions\" a moment after already ordering the burger) — use this instead of remove_item_from_order + add_item_to_order for a modifiers/notes-only change. This REPLACES the item's full set of modifiers/notes, so pass everything that should apply, not just the new addition. Only use remove_item_from_order + add_item_to_order when the item itself is being swapped for a genuinely different item or size.",
    input_schema: {
      type: "object" as const,
      properties: {
        item_name: { type: "string", description: "Must match the item's name on the current order exactly." },
        modifier_names: { type: "array", items: { type: "string" }, description: "The item's full, final list of add-ons/modifiers — replaces whatever was there before." },
        notes: { type: "string", description: "The item's full, final free-text note, e.g. \"no onions, no pickles\". Omit or leave blank to clear it." },
      },
      required: ["item_name"],
    },
  },
  {
    name: "note_allergy",
    description: "Call this as soon as the caller names an allergy or something they can't eat. It writes the allergy on the order for the kitchen and tells you what the menu says about it for the items they ordered (menu_mentions). Say those mentions to the caller.",
    input_schema: { type: "object" as const, properties: { allergy: { type: "string", description: "What they're allergic to, in their words, e.g. \"tomatoes\" or \"peanuts\"." } }, required: ["allergy"] },
  },
  { name: "get_current_order", description: "Get the full list of items and running subtotal for the order being built on this call. The current order is already provided to you at the start of every turn and in every add/change/remove result, so you normally do NOT need this — call it only if you are unsure the order you have is up to date.", input_schema: { type: "object" as const, properties: {} } },
  {
    name: "confirm_and_place_order",
    description: "Lock in the order. Only call this AFTER reading the full order and total back to the customer out loud and getting their explicit confirmation. With payment_method \"cash\" a success (cash: true) means the order IS placed and sent to the kitchen, to be paid in cash at pickup. With card (the default), a success means a payment link was texted, NOT that the order is placed yet: check payment_link_sent and respond accordingly.",
    input_schema: {
      type: "object" as const,
      properties: {
        customer_name: { type: "string" },
        phone: {
          type: "string",
          description:
            "Leave this out to text the payment link to the number they're calling from (the normal case). Fill it in only when the caller asks for a different number, or their number is hidden.",
        },
        number_confirmed: {
          type: "boolean",
          description: "true only after you read a different number back digit by digit and the caller said it's right.",
        },
        text_consent: {
          type: "boolean",
          description: "true only after you asked if it's okay to text the payment link to that number and the caller clearly said yes.",
        },
        special_instructions: { type: "string", description: "Notes for the kitchen about the whole order. Any allergy the caller mentioned goes here (or in that item's notes) starting with \"ALLERGY:\"." },
        payment_method: {
          type: "string",
          enum: ["card", "cash"],
          description: "How the caller chose to pay: \"card\" (the texted payment link, the default) or \"cash\" at pickup. Only \"cash\" when the caller chose cash and this restaurant takes cash. A cash order needs no text_consent and is placed straight away.",
        },
      },
      required: ["customer_name"],
    },
  },
  { name: "escalate_to_human", description: "Hand this call to the restaurant staff. Use for refunds, complaints, requests to change or cancel an order that was ALREADY placed (it may already be cooking), and anything you can't resolve. While the restaurant is open the system rings its phone live; if closed or nobody answers it is logged for a callback.", input_schema: { type: "object" as const, properties: { reason: { type: "string" }, summary: { type: "string" } }, required: ["reason", "summary"] } },
  { name: "transfer_call", description: "Transfer the caller to a real person live, immediately. ONLY when they explicitly ask to speak to a human.", input_schema: { type: "object" as const, properties: {} } },
];
