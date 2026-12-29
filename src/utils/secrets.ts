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

/**
 * True for a typed address whose password could not be left out: without a scheme and "//" before
 * it, "user:password@host" is read with the user name as the scheme, and no password is found.
 */
export function hasAtWithoutScheme(address: string): boolean {
  return address.includes("@") && !SCHEME_AND_SLASHES.test(address);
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

/** Matches one character as it is, percent-encoded, or with the backslash of a quoted string */
function anyForm(character: string): string {
  const percent = Array.from(Buffer.from(character, "utf8"), (byte) =>
    `%${byte.toString(16).padStart(2, "0")}`.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`),
  ).join("");
  const quote = character === '"' || character === "\\" ? "\\\\?" : "";
  return `(?:${quote}${escaped(character)}|${percent})`;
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
  const forms = typed ? `${escaped(typed)}|${read}` : read;
  return {
    pattern: new RegExp(`(?<=[\\/\\\\:])(?:${forms})(?=@)`, "g"),
    // Percent-encoded is the longest form of a character, three for each of its bytes
    longest: Math.max(typed?.length ?? 0, 3 * Buffer.byteLength(characters.join("")) + 3),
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
