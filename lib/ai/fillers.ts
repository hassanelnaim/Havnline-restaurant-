/**
 * Pure text rules for a live call: which short "one moment" line to play
 * before slow work (and, just as important, when to play none), and
 * whether a caller is just saying goodbye. Kept free of imports so they
 * can be tested directly.
 *
 * WHEN A FILLER PLAYS — and why it is rare now.
 *
 * A filler is not free. The webhook that plays it only answers once the
 * filler is queued; Twilio then plays the whole line, listens for a second
 * in case the caller keeps talking, and only THEN fetches the page that
 * does the real work. The work starts after the filler ends, so a filler
 * never shortens the wait — it adds its own length (plus that one-second
 * listen and a second round trip to the server) on top of it. It was
 * playing before nearly every answer, which is why a simple question took
 * about four seconds of filler plus four seconds of answer.
 *
 * It only earns that cost where the silence would otherwise be long. That
 * is exactly two situations:
 *   1. The turn that places the order (Stripe, the payment text, the
 *      kitchen) — the slowest thing the assistant does.
 *   2. Handing the caller to a person (a database write plus setting up a
 *      live transfer).
 * Everything else — menu questions, hours, adding or changing an item,
 * reading the order back, yes/no answers — gets its real answer straight
 * away with no filler in front of it.
 *
 * Nothing here changes how long the line listens for the caller, so a
 * caller is never cut off mid-sentence because of this.
 */

interface FillerCategory {
  keywords: string[];
  fillers: string[];
}

const NAME_GIVEN: FillerCategory = {
  // The caller is giving their name / number — this is the turn that
  // places the order (lookup/create customer, then
  // confirm_and_place_order). The more reliable signal for the same
  // turn is the assistant's previous question (see
  // asksForCustomerDetails); these phrases catch a caller who volunteers
  // the details on their own.
  keywords: ["my name is", "my number is", "here's my number", "this is my number", "the name is"],
  fillers: ["Got it, thanks.", "Okay, one sec."],
};

const ESCALATION: FillerCategory = {
  // escalate_to_human / transfer_call — a DB write and (for a
  // transfer) a live outbound call setup.
  keywords: [
    "speak to", "talk to", "a real person", "a human", "a manager", "refund",
    // The greeting tells callers they can ask for a person anytime.
    "person", "representative", "operator",
    "complaint", "already placed", "change my order i already", "cancel my order",
  ],
  fillers: ["Okay, let me get that handled.", "Sure, one moment."],
};

// Every fixed filler line, so their audio can be cached (see
// STATIC_TTS_LINES in twimlHelpers.ts).
export const FILLER_CATEGORIES: FillerCategory[] = [NAME_GIVEN, ESCALATION];

// 1. The turn that places the order. Neutral on purpose: the caller may
// have changed their mind in the same breath, so this must not promise that
// the order is going through.
export const PLACING_ORDER_FILLERS: string[] = ["Got it, one moment.", "Okay, give me just a moment."];

// What the assistant says right before the order is placed: it asks for the
// caller's name and/or phone number. Deliberately narrow ("phone number",
// "your name"), so an item called "Number 5 combo" in a read-back can't
// make an ordinary "yes" look like the order-placing turn.
const ASKS_FOR_DETAILS = /\b(your name|name and (a |your |the )?(phone )?number|phone number|best number|callback number|contact number|number to reach|number i can)\b/i;

// The two questions whose answer places the order: permission to text the
// payment link (card), and card-or-cash (a "cash" answer places it at once).
// The launch test showed the caller waiting 3+ seconds in silence after
// saying yes to the text, because only the name question used to count.
const ASKS_TO_PLACE = /\b(okay|ok|alright|all right) to text you\b|\bpay by card now,? or (with )?cash\b|\bcard now,? or cash\b/i;

export function asksForCustomerDetails(assistantReply: string | null | undefined): boolean {
  return Boolean(assistantReply && (ASKS_FOR_DETAILS.test(assistantReply) || ASKS_TO_PLACE.test(assistantReply)));
}

// What an acknowledgement gets when the previous turn did real work. It
// must NOT sound like the start of an answer or a lookup ("let me check
// that") — the caller just said yes or no, there is nothing to look up,
// and a lookup-style line there reads as the assistant misunderstanding.
export const ACK_FILLER = "Got it, one moment.";

function wordsOf(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
}

// Keywords are matched as whole words (so "talk to" doesn't fire inside
// some longer word).
const keywordPatternCache = new Map<string, RegExp>();
function keywordMatches(lowerText: string, keyword: string): boolean {
  let re = keywordPatternCache.get(keyword);
  if (!re) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`);
    keywordPatternCache.set(keyword, re);
  }
  return re.test(lowerText);
}

function pick(lines: string[]): string {
  return lines[Math.floor(Math.random() * lines.length)];
}

/**
 * Returns a filler line to say before slow work happens, or null when
 * nothing should be said first — which is almost always. See the comment
 * at the top of this file for the two cases that qualify.
 *
 * `previousReply` is what the assistant said last turn. When that was a
 * request for the caller's name / number, this turn is the one that places
 * the order, whatever words the caller uses to answer.
 *
 * (`_previousTurnUsedTool` is accepted for compatibility with older callers
 * and no longer changes the result.)
 */
export function getContextualFiller(
  text: string,
  _previousTurnUsedTool: boolean = false,
  previousReply: string | null = null
): string | null {
  const lower = text.toLowerCase();

  // A request to reach a person always gets its lead-in, even if the
  // assistant had just asked for a name.
  if (ESCALATION.keywords.some((kw) => keywordMatches(lower, kw))) return pick(ESCALATION.fillers);

  if (asksForCustomerDetails(previousReply)) return pick(PLACING_ORDER_FILLERS);

  if (NAME_GIVEN.keywords.some((kw) => keywordMatches(lower, kw))) return pick(NAME_GIVEN.fillers);

  return null;
}

// After an order is placed, a caller who only says thanks / goodbye is
// ending the call. Matching is deliberately strict — EVERY word must be
// part of a closing vocabulary — so "thanks, and add a drink" is never
// mistaken for a goodbye.
const FAREWELL_WORDS: ReadonlySet<string> = new Set([
  "thanks", "thank", "you", "bye", "goodbye", "okay", "ok", "alright", "great", "perfect", "awesome", "cool",
  "appreciate", "it", "so", "much", "very", "a", "lot", "have", "good", "great", "night", "day", "evening",
  "one", "take", "care", "see", "later", "too", "same", "yes", "yeah", "yep", "no", "nope", "that's", "all",
  "thats", "is", "everything", "nothing", "else", "i'm", "im", "done", "set", "we're", "were", "bye-bye",
  "nice", "wonderful", "appreciated", "sounds", "and", "you're", "youre", "the", "best", "again", "now",
]);
const FAREWELL_TRIGGERS: ReadonlySet<string> = new Set(["thanks", "thank", "bye", "goodbye", "appreciate", "care", "later"]);
const MAX_FAREWELL_WORDS = 10;

// What the caller hears when an order has just been placed and they
// have nothing more to say, and how long the line stays open for one
// last word first (the normal wait is 15s, which on a finished order
// is just dead air before a hang-up).
export const POST_ORDER_GOODBYE = "Thanks for ordering. Goodbye!";
export const POST_ORDER_LISTEN_SECONDS = 4;

/**
 * True when the AI's reply ends the call: its last sentence says goodbye
 * ("Thanks for calling, goodbye!", "Have a great night!") and asks nothing.
 * The call is hung up right after it's said, instead of waiting out the
 * silence and asking "Are you still there?".
 */
export function isClosingReply(reply: string): boolean {
  const sentences = reply.trim().match(/(?:[^.!?]|\.(?=\d))+[.!?]*/g) || [];
  const last = (sentences[sentences.length - 1] || "").trim();
  if (!last || last.endsWith("?")) return false;
  if (/\b(if you|anything else|let me know|still there|hold on|one moment|just a moment)\b/i.test(last)) return false;
  return /\b(good ?bye|bye(?:[- ]bye)?|have a (?:great|good|nice|wonderful|lovely) (?:day|night|evening|one|weekend)|take care|thanks? (?:you )?for (?:calling|your order|ordering)|enjoy your (?:meal|food|order)|see you (?:soon|shortly|then|in a (?:bit|few)))\b/i.test(last);
}

/**
 * After an order is placed: any reply with "bye" in it ends the call
 * ("alright thanks man, appreciate it, bye"), unless it also asks for
 * something or names something on the menu ("wait, actually add a coke,
 * bye"). The short word list in isFarewell missed goodbyes like that.
 */
export function saysGoodbye(text: string, menu: Set<string> = new Set()): boolean {
  const t = text.toLowerCase().replace(/[’]/g, "'");
  if (!/\b(bye|goodbye|bye-bye|byebye|bye bye)\b/.test(t)) return false;
  if (t.includes("?")) return false;
  if (/\b(wait|actually|but|also|add|change|cancel|remove|instead|one more|another|hold on|question)\b/.test(t)) return false;
  const words = t.replace(/[^a-z' ]+/g, " ").split(/\s+/).filter(Boolean);
  return !words.some((w) => w.length > 2 && (menu.has(w) || menu.has(w.replace(/s$/, ""))));
}

export function isFarewell(text: string): boolean {
  const words = wordsOf(text);
  if (words.length === 0 || words.length > MAX_FAREWELL_WORDS) return false;
  return words.every((w) => FAREWELL_WORDS.has(w)) && words.some((w) => FAREWELL_TRIGGERS.has(w));
}


// Fixed lines for the limits added in the audit (batch 3). Kept here with
// the other fixed lines so their audio is cached (twimlHelpers.ts).
export const CALL_CAP_LINE = "We've been on the line for a while, so I'm going to wrap up here. If you still need anything, please call us back. Goodbye.";
/** After 15 seconds of silence: one check before saying goodbye. */
export const STILL_THERE_LINE = "Are you still there?";

/**
 * What to say when nothing was heard. After a question, ask that question
 * again ("Sorry, I didn't catch that. Is it okay to text you a payment
 * link?"): a quiet "yeah" the line missed is then simply said again, and
 * the answer goes to the question that was really asked. "Are you still
 * there?" is only for silence after a line that asked nothing. (On Dec 5 a
 * missed yes to the texting question became "Yes, I'm still here", which
 * isn't a yes to being texted, so the caller had to be asked twice.)
 */
export function silenceLine(lastAiLine: string | null | undefined): string {
  const text = (lastAiLine || "").trim();
  const sentences = text.match(/(?:[^.!?]|\.(?=\d))+[.!?]*/g) || [];
  const question = [...sentences].reverse().map((s) => s.trim()).find((s) => s.endsWith("?"));
  if (!question || question.length > 220 || question === STILL_THERE_LINE || /didn'?t catch that/i.test(question)) return STILL_THERE_LINE;
  return `Sorry, I didn't catch that. ${question}`;
}
export const ALREADY_ON_LINE_LINE = "It looks like you're already on another call with us. Please finish that one first. Goodbye.";
export const TURN_RETRY_LINE = "Sorry, could you say that one more time?";
