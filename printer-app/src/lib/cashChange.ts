/**
 * The Paid in cash screen's arithmetic, kept apart from the screen so it
 * can be tested. Everything is in cents.
 */

/** Quick buttons for the cash a customer is likely to hand over: exact, then common bills above what's due. */
export function cashSuggestions(dueCents: number): { label: string; cents: number }[] {
  const up = (step: number) => Math.ceil(dueCents / step) * step;
  // Next dollar, next $5, then the next $10, $20, $50 and $100 bills that cover it.
  let picks = [...new Set([up(100), up(500), up(1000), up(2000), up(5000), up(10000)])].filter((c) => c > dueCents);
  while (picks.length > 4) {
    // Small orders drop the biggest bill; bigger ones drop the $10 step.
    const drop = dueCents < 2000 ? picks[picks.length - 1] : up(1000);
    picks = picks.includes(drop) && drop !== picks[0] ? picks.filter((c) => c !== drop) : picks.slice(0, 4);
  }
  return [{ label: "Exact", cents: dueCents }, ...picks.map((c) => ({ label: `$${c / 100}`, cents: c }))];
}

/** Change to give, or how much is still owed. */
export function cashChange(dueCents: number, givenCents: number): { changeCents: number; shortCents: number } {
  return givenCents >= dueCents ? { changeCents: givenCents - dueCents, shortCents: 0 } : { changeCents: 0, shortCents: dueCents - givenCents };
}

/**
 * Typing on the pad like a till: digits fill in from the right, so 2 0 0 0
 * is $20.00 and 1 7 5 0 is $17.50. "00" adds two zeros, "back" removes one.
 */
export function padPress(currentCents: number, key: string): number {
  if (key === "back") return Math.floor(currentCents / 10);
  if (key === "clear") return 0;
  const digits = key === "00" ? "00" : /^\d$/.test(key) ? key : "";
  if (!digits) return currentCents;
  const next = Number(String(currentCents) + digits);
  return next > 9_999_99 ? currentCents : next; // up to $9,999.99
}

export const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
