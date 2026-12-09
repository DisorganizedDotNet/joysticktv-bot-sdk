const MAX_LENGTH = 40;

// Zero-width and joiner characters vanish; other control, line-break and bidi-override characters become spaces.
const ZERO_WIDTH = /[\u00ad\u200b-\u200d\u2060-\u2064\ufe00-\ufe0f\ufeff]/g;
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2065-\u206f]/g;
// The link filter is best-effort against casual evasion: it catches real links and the common disguises below, not
// every way a human could spell a domain out.
// Dots dressed up to dodge link detection: "evil[.]com", "evil(dot)com", "evil d0t com", ideographic/fullwidth and
// middle dots.
const FAKE_DOT = /\s*[\[({]\s*(?:\.|d[o0]t)\s*[\])}]\s*|[\u3002\uff0e\uff61\u00b7\u2027\u2022\u2219\u22c5]/gi;
// TLDs that are never everyday words: a bare "name.tld" with one of these is always a link.
const STRICT_TLDS =
  "com|org|tv|io|ly|xyz|cc|ru|uk|xxx|sex|porn|onlyfans|biz|vip|pw|ws|su|tk|ml|ga|cf|gq|cn|de|fr|nl|es|ca|au|br|pl|jp|kr|eu|mobi|ee|gd|id";
// TLDs that are also everyday words: in viewer chat they're only a link with a lowercase path ("evil.me/x"), so
// "Hello.Me too" or "hey.sexy" stay text. Streamer-entered settings refuse them even bare (hasLink).
const WORD_TLDS =
  "me|co|to|be|us|it|in|live|chat|link|app|info|site|online|club|top|fun|shop|store|click|lol|social|stream|win|ai|dev|page|tech|space|website|pro|net|gg|bet|fans|cam|sexy|gay|gl|carrd";
// Spaced dots: "evil . com" / "evil .com" (a space BEFORE the dot, which ordinary sentences don't have, so "Good
// game. GG everyone" stays text) before a strict TLD; "evil dot com" for endings that aren't phrases ("dot net" is).
const SPACED_DOT = new RegExp(`\\s+\\.\\s*(?=(?:${STRICT_TLDS})\\b)|\\s+d[o0]t\\s+(?=(?:com|org|xxx|onlyfans|io|xyz|tv|ee)\\b)`, "gi");
// With a path after it, a spaced dot is a link when the space is BEFORE the dot (sentences never have that:
// "discord .gg/abc"), after " dot " and a known ending ("t dot me/abc"), or after ". " and a lowercase known ending
// with a path of 5+ characters ("discord. gg/abc12"). So "Hi im new. they/them", "GG. EU/NA" or "Good game. gg/wp"
// stay text.
const SPACED_DOT_PATH = new RegExp(
  `\\s+\\.\\s*(?=[a-z]{2,24}\\/)|\\s+d[o0]t\\s+(?=(?:${STRICT_TLDS}|${WORD_TLDS})\\/)`,
  "gi",
);
// Lowercase only, settled: after ". " a capitalised word is a new sentence ("Question for chat. Top/bottom?"), so
// "discord. GG/abcdefg" in capitals is accepted as a miss rather than eating ordinary sentences.
const SPACED_DOT_PATH_LOWER = new RegExp(`\\.\\s+(?=(?:${STRICT_TLDS}|${WORD_TLDS})\\/[\\w-]{5,})`, "g");
// "onlyfans. com", "evil,com", "onlyfans. Com/jane": "com"/"onlyfans" after ". " or "," — lowercase, or any case
// when a path follows — so "omg. Com on" and "babe. xxx" stay text.
const SPACED_DOT_COM = /(?:\.\s+|,)(?=(?:com|onlyfans)\b|(?:[Cc][Oo][Mm]|[Oo]nly[Ff]ans)\/)/g;
// Anything with a scheme (including "hxxps://"), www., or name.strict-tld (any case).
const LINK = new RegExp(`\\b[a-z][\\w+.-]*:\\/\\/\\S*|www\\.\\S+|\\b[\\w-]+(?:\\.[\\w-]+)*\\.(?:${STRICT_TLDS})\\b(?:\\/\\S*)?`, "gi");
// name.any-ending/path ("linktr.ee/jane", "goo.gl/x", "discord.GG/abc"), in any case: browsers ignore case.
const LINK_PATH = /\b[\w-]+(?:\.[\w-]+)*\.[a-z]{2,24}\/\S*/gi;
// For streamer-entered text: bare word-like endings count too ("mysite.net", "discord.gg").
const LINK_BARE_WORD = new RegExp(`\\b[\\w-]+(?:\\.[\\w-]+)*\\.(?:${WORD_TLDS})\\b`, "i");
/** Undoes the common dot disguises so the link rules can see the domain. */
const undisguise = (s: string) =>
  s.replace(FAKE_DOT, ".").replace(SPACED_DOT, ".").replace(SPACED_DOT_COM, ".").replace(SPACED_DOT_PATH, ".").replace(SPACED_DOT_PATH_LOWER, ".");
const stripLinks = (s: string) => s.replace(LINK, " ").replace(LINK_PATH, " ");
/** True if the text contains a link, disguised or not (for refusing streamer-entered text, so stricter). */
export const hasLink = (text: string) => {
  const s = undisguise(text.normalize("NFKC"));
  return new RegExp(LINK.source, "i").test(s) || new RegExp(LINK_PATH.source, "i").test(s) || LINK_BARE_WORD.test(s);
};
const MENTION = /@[\w.-]+/g;
// Single characters split up by separators ("e v i l . c o m"), checked for a spelled-out link.
const SPACED_LETTERS = /(?<![\p{L}\p{N}])[\p{L}\p{N}](?:[\s._*+~|\/\\,'"`:;-]{1,6}[\p{L}\p{N}](?![\p{L}\p{N}])){2,}/gu;

/**
 * Text the streamer or a mod typed (a moment title, their own dare): like safeText, but bare word-like domains
 * ("jane.live", "discord.gg") count as links too.
 */
export function streamerText(input: string, max = MAX_LENGTH): string {
  let s = input.normalize("NFKC").replace(ZERO_WIDTH, "").replace(INVISIBLE, " ");
  s = undisguise(s);
  s = s.replace(SPACED_LETTERS, (run) => (hasLink(run.replace(/[^\p{L}\p{N}.]/gu, "")) ? " " : run));
  // The streamer's own text gets the stricter link check too: bare "jane.live" or "discord.gg" go.
  s = stripLinks(s).replace(new RegExp(LINK_BARE_WORD.source, "gi"), " ").replace(MENTION, " ").replace(/\s+/g, " ").trim();
  if ([...s].length > max) s = [...s].slice(0, max - 1).join("").trimEnd() + "…";
  return s;
}

/**
 * Makes viewer-typed text safe for the bot to repeat: removes invisible characters, links and @mentions, collapses
 * whitespace and caps the length. Words aren't filtered here: viewer text has already passed Joystick's chat filter
 * (its core list plus the streamer's own words) before a bot sees it.
 */
export function safeText(input: string, max = MAX_LENGTH): string {
  let s = input.normalize("NFKC").replace(ZERO_WIDTH, "").replace(INVISIBLE, " ");
  s = undisguise(s);
  // A link spelled out letter by letter ("e v i l . c o m"): drop the whole run.
  s = s.replace(SPACED_LETTERS, (run) => (hasLink(run.replace(/[^\p{L}\p{N}.]/gu, "")) ? " " : run));
  s = stripLinks(s).replace(MENTION, " ");
  s = s.replace(/\s+/g, " ").trim();
  if ([...s].length > max) s = [...s].slice(0, max - 1).join("").trimEnd() + "…";
  return s;
}

const USERNAME = /^@?([A-Za-z0-9_]{2,30})$/;

/** The username typed (with or without @) if it's username-shaped. */
export function usernameShaped(input: string): string | null {
  return input.trim().match(USERNAME)?.[1] ?? null;
}

/** The username a viewer typed (with or without @), or null if it isn't username-shaped. */
export function asUsername(input: string): string | null {
  return usernameShaped(input);
}

/**
 * A word a viewer typed after a command. Turning it into a string (e.g. in a template literal) gives the
 * safe version, so bots can't accidentally repeat raw viewer input.
 */
export class ViewerInput {
  constructor(readonly raw: string) {}
  safe(max?: number) {
    return safeText(this.raw, max);
  }
  /** The username typed, if it's username-shaped. */
  username() {
    return asUsername(this.raw);
  }
  /** The username typed, if it's username-shaped, for looking someone up. */
  lookupName() {
    return usernameShaped(this.raw);
  }
  toString() {
    return this.safe();
  }
}

/**
 * Joystick's chat drops anything that looks like an HTML tag, so "!tip <amount> dare1" shows as "!tip dare1". Every
 * outgoing bot message goes through this: "<amount>" becomes "amount". Only placeholder-like words are changed; "<3" or "2 > 1" are left alone.
 */
export function chatSafe(text: string): string {
  return text.replace(/<([a-z][a-z0-9 _#-]{0,39})>/gi, "$1");
}
