/**
 * The one rule for text that may hold a secret, for the screen and for the log.
 *
 * Some errors quote a secret in their own text: a Bearer header holds the API key; an env value
 * refused for a null byte is the tunnel token; "eyJ" begins a tunnel token; an API key is a run of
 * 37 or more characters, longer than any id; a URL may carry a password; and a JSON parse error
 * quotes the answer it could not read, which may be the token itself.
 */

const URL_PASSWORD = /\/\/[^\s\/]*@/g;

const SCHEME_AND_SLASHES = /^ *[a-z][a-z0-9+.-]*:\/\//i;

/** The same with the slashes and backslashes that may follow them, which a stored address can have */
const SCHEME_AND_ALL_SLASHES = /^ *[a-z][a-z0-9+.-]*:[\/\\]{2,}/i;

/** The host part of what follows "//": up to the first character that ends it */
const HOST_PART = /^[^\/\\?#]*/;

const AT_NOT_BEHIND_SLASH = /(?<!\/)@/;

/**
 * True when what follows the host part shows that the host part is not one: it holds an "@" that
 * is not directly behind a "/", as in "/@vite/client". A "/", "?", "#" or "\" in a password ends
 * the host part too soon, and the "@" after the password is then left behind it.
 */
function isCutApart(afterScheme: string): boolean {
  return AT_NOT_BEHIND_SLASH.test(afterScheme.slice(HOST_PART.exec(afterScheme)![0].length));
}

/**
 * True for a typed address whose password could not be left out. Without a scheme and "//" before
 * it, "user:password@host" is read with the user name as the scheme, and no password is found. Nor
 * is one found when the host part is cut apart.
 */
export function hasUnreadablePassword(address: string): boolean {
  const start = SCHEME_AND_SLASHES.exec(address)?.[0];
  return start === undefined ? address.includes("@") : isCutApart(address.slice(start.length));
}

/**
 * The address as it may be shown and stored, with "[redacted]" for its user name and password.
 * Earlier versions stored addresses that are refused now; of one that is cut apart only the scheme
 * stays: what is left behind the last "@" can look like a target, and is not the one.
 */
export function addressWithoutPassword(address: string): string {
  const start = SCHEME_AND_ALL_SLASHES.exec(address)?.[0] ?? "";
  const rest = address.slice(start.length);
  if (isCutApart(rest)) {
    return `${start}[redacted]`;
  }
  const at = HOST_PART.exec(rest)![0].lastIndexOf("@");
  return at < 0 ? address : `${start}[redacted]${rest.slice(at)}`;
}

/** What removes the user name and password of one address, and the longest text it can remove */
export interface AddressSecret {
  readonly pattern: RegExp;
  readonly longest: number;
}

/**
 * The addresses of this session's tunnels that carry a user name or password. The pattern above
 * stops at a space, and one that did not would take the text after an address for a password; the
 * address itself says exactly what to remove.
 */
const rememberedAddresses = new Map<string, AddressSecret>();

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Undoes percent-encoding, leaving what is not valid as it stands */
const percentDecoded = (text: string): string =>
  text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

/** The characters Go writes as a backslash and a letter, and their letters in the same order */
const GO_SHORT_ESCAPED = "\x07\b\t\n\v\f\r";
const GO_SHORT_ESCAPES = "abtnvfr";

/**
 * As Go quotes what is not printable, which is how cloudflared writes some lines: "\t", "\x01",
 * "\u00a0" or "\U000e0001"
 */
function goEscapes(character: string): string[] {
  const code = character.codePointAt(0)!;
  const short = GO_SHORT_ESCAPED.indexOf(character);
  const hex = ([["x", 2], ["u", 4], ["U", 8]] as const).map(
    ([letter, digits]) => `\\\\${letter}${code.toString(16).padStart(digits, "0")}`,
  );
  return short < 0 ? hex : [`\\\\${GO_SHORT_ESCAPES[short]}`, ...hex];
}

/**
 * Matches one character as it is, percent-encoded, with the backslash of a quoted string or as an
 * escape
 */
function anyForm(character: string): string {
  const percent = Array.from(Buffer.from(character, "utf8"), (byte) =>
    `%${byte.toString(16).padStart(2, "0")}`.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`),
  ).join("");
  const quote = character === '"' || character === "\\" ? "\\\\?" : "";
  return `(?:${[`${quote}${escaped(character)}`, percent, ...goEscapes(character)].join("|")})`;
}

function addressSecret(address: string): AddressSecret | undefined {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return undefined;
  }
  if (!url.username && !url.password) {
    return undefined;
  }
  // As typed, which is how cloudflared prints it
  const typed = address.match(/^[^:]*:[\/\\]*([^\/\\?#]*)@/)?.[1];
  // And as the parser read it, however it is encoded when printed
  const user = percentDecoded(url.username);
  const characters = Array.from(url.password ? `${user}:${percentDecoded(url.password)}` : user);
  const read = characters.map(anyForm).join("") + (url.password ? "" : "(?::|%3[aA])?");
  const forms = typed ? `${Array.from(typed, anyForm).join("")}|${read}` : read;
  return {
    pattern: new RegExp(`(?<=[\\/\\\\:])(?:${forms})(?=@)`, "g"),
    // Go writes no character longer than four for each of its bytes, as "\x01" is. The pattern also
    // takes longer escapes, such as "\u0001", which Go does not write for that character
    longest: 4 * Math.max(Buffer.byteLength(typed ?? ""), Buffer.byteLength(characters.join(""))) + 3,
  };
}

/**
 * Keeps the user name and password of an address out of the Output panel and the log from now on.
 * @returns what removes them, or nothing if the address has none
 */
export function rememberUrlPassword(address: string): AddressSecret | undefined {
  const secret = addressSecret(address);
  if (secret) {
    rememberedAddresses.set(address, secret);
  }
  return secret;
}

/** Longest first, so that one that is part of another does not leave the rest of it behind */
function withoutRememberedPasswords(text: string): string {
  return Array.from(rememberedAddresses.values())
    .sort((a, b) => b.longest - a.longest)
    .reduce((result, { pattern }) => result.replace(pattern, "[redacted]"), text);
}

/** The text without the user name and password of any URL in it */
export function withoutUrlPassword(text: string): string {
  return withoutRememberedPasswords(text).replace(URL_PASSWORD, "//[redacted]@");
}

/** A tunnel token, wherever it stands in a text */
const TUNNEL_TOKEN = /eyJ[A-Za-z0-9+\/_=.-]{8,}/g;
const ONLY_A_TUNNEL_TOKEN = new RegExp(`^(?:${TUNNEL_TOKEN.source})$`);

/** True when the whole text has the shape of a tunnel token */
export function isTunnelToken(text: string): boolean {
  return ONLY_A_TUNNEL_TOKEN.test(text);
}

/** What to replace, where the secret part can be told from the rest */
const SECRET_PARTS: ReadonlyArray<readonly [RegExp, string]> = [
  // The quoted header may hold line breaks and quotes of its own, so all of it goes: up to the
  // words the runtime puts after the closing quote, or else to the end
  [/Bearer (?:[\s\S]*(?=" is an invalid header value)|[\s\S]*)/g, "Bearer [redacted]"],
  [/without null bytes[\s\S]*/g, "without null bytes [redacted]"],
  [TUNNEL_TOKEN, "[redacted]"],
  // A quick tunnel's address is a run of words that can be this long, and it is public
  [/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{37,}(?![A-Za-z0-9_-]|\.trycloudflare\.com)/g, "[redacted]"],
];

/** V8 ends every JSON parse error that quotes its input with these words */
const QUOTES_JSON = /is not valid JSON/;

/** How many causes of an error are followed */
const MAX_CAUSES = 8;

/** Cuts a text where a JSON parse error begins to quote its input */
export function withoutQuotation(text: string): string {
  const start = text.search(/Unexpected |"/);
  return start < 0 ? text : `${text.slice(0, start)}[reason withheld]`;
}

/** The text with every part that may hold a secret replaced */
export function redact(text: string): string {
  // First, while each is still whole: the parts below could take a piece out of one
  let safe = withoutRememberedPasswords(text);
  if (QUOTES_JSON.test(safe)) {
    const cut = withoutQuotation(safe);
    safe = cut === safe ? "[reason withheld]" : cut;
  }
  return withoutUrlPassword(
    SECRET_PARTS.reduce((result, [part, replacement]) => result.replace(part, replacement), safe),
  );
}

/** An error and what caused it, outermost first */
export function causeChain(error: unknown): unknown[] {
  const chain = [error];
  let current = error;
  while (chain.length <= MAX_CAUSES && typeof current === "object" && current !== null) {
    current = (current as { cause?: unknown }).cause;
    if (current === undefined || current === null || chain.includes(current)) {
      break;
    }
    chain.push(current);
  }
  return chain;
}

/** A JSON parse error, by its name: its message may quote the input */
export function isParseError(error: unknown): boolean {
  return error instanceof Error && error.name === "SyntaxError";
}

/** True when the error, or anything that caused it, may hold a secret */
export function mayHoldSecret(error: unknown): boolean {
  return causeChain(error).some((link) => {
    const text = link instanceof Error ? link.message : String(link);
    return isParseError(link) || redact(text) !== text;
  });
}
