/**
 * Telling a real answer from a stray sound.
 *
 * On the phone a cough, a TV or a door can come back from Twilio's speech
 * recognition as "uh", "the" or a random word. Sent to the AI as if the
 * caller said it, one of those can derail an order (launch test, Dec 1:
 * "it often confuses what I said with a random word"). Twilio scores every
 * result (Confidence, 0 to 1), and noise is short and scored low.
 */

const norm = (s: string) => s.toLowerCase().replace(/[’]/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();

/** Short things a caller really says on their own. */
const SHORT_ANSWERS = new Set([
  "yes", "yeah", "yep", "yup", "ya", "yes please", "sure", "ok", "okay", "alright", "right", "correct", "perfect", "great", "good",
  "no", "nope", "nah", "no thanks", "no thank you", "none", "nothing",
  "thanks", "thank you", "bye", "goodbye", "hello", "hi", "hey", "what", "sorry", "pardon", "repeat", "wait", "hold on",
  "cash", "card", "credit", "debit", "pickup", "plain", "regular", "small", "medium", "large", "extra", "both", "all", "everything",
  "that's it", "thats it", "that's all", "thats all", "done", "person", "human", "manager", "agent",
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "a dozen",
]);

/** Below this Twilio wasn't sure; for a one- or two-word scrap that usually means noise. */
export const NOISE_CONFIDENCE = 0.4;
/** Below this, a longer phrase is passed on, with a note that it may be misheard. */
export const UNSURE_CONFIDENCE = 0.6;

export function parseConfidence(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

/** Words from the restaurant's menu: item, add-on and category names. */
export function menuWords(names: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const name of names) for (const w of norm(name).split(" ")) if (w.length > 2) out.add(w);
  return out;
}

/**
 * True when what Twilio heard is most likely a stray sound: one or two
 * words, scored low, and neither a real short answer nor a menu word.
 */
export function isLikelyNoise(speech: string, confidence: number | null, menu: Set<string>): boolean {
  const text = norm(speech);
  if (!text) return true;
  const words = text.split(" ");
  if (words.length > 2) return false;
  if (confidence === null || confidence >= NOISE_CONFIDENCE) return false;
  if (SHORT_ANSWERS.has(text) || words.some((w) => SHORT_ANSWERS.has(w))) return false;
  if (/^\d+$/.test(text.replace(/ /g, ""))) return false;
  if (words.some((w) => menu.has(w) || menu.has(w.replace(/s$/, "")))) return false;
  return true;
}

/** The note the AI gets with a phrase Twilio wasn't sure about. */
export function unsureNote(confidence: number | null): string {
  if (confidence === null || confidence >= UNSURE_CONFIDENCE) return "";
  return `\n\n[The phone's speech recognition wasn't sure it heard this right. If these words would add, remove or change anything on the order, or don't fit what you just asked, check with the caller first ("Sorry, did you say ...?") instead of acting on them.]`;
}
