// Helpers for text that originates from bookmarks or from the local model.
// Both are untrusted: they are rendered in the review UI and written back into
// Chrome's bookmark tree, so they must not be able to spoof what the user sees.

// C0/C1 controls (except tab/newline, which are collapsed to spaces below),
// bidi embedding/override/isolate controls (Trojan-Source style spoofing) and
// invisible characters that carry no meaning in a title.
// U+200C / U+200D (ZWNJ / ZWJ) are intentionally kept: they are required for
// correct Arabic/Persian/Indic shaping and for emoji sequences.
const UNSAFE_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

export function sanitizeDisplayText(value, maxLength = 180) {
  return String(value ?? "")
    .replace(UNSAFE_CHARACTERS, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function isOpenableUrl(rawUrl) {
  try {
    const { protocol } = new URL(rawUrl);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}
