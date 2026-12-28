/**
 * The one rule for text that may hold a secret, for the screen and for the log.
 *
 * Some errors quote a secret in their own text: a Bearer header holds the API key; an env value
 * refused for a null byte is the tunnel token; "eyJ" begins a tunnel token; an API key is a run of
 * 37 or more characters, longer than any id; a URL may carry a password; and a JSON parse error
 * quotes the answer it could not read, which may be the token itself.
 */

const URL_PASSWORD = /\/\/[^\s\/]*@/g;

/** The text without the user name and password of any URL in it */
export function withoutUrlPassword(text: string): string {
  return text.replace(URL_PASSWORD, "//[redacted]@");
}

/** What to replace, where the secret part can be told from the rest */
const SECRET_PARTS: ReadonlyArray<readonly [RegExp, string]> = [
  // The quoted header may hold line breaks and quotes of its own, so all of it goes: up to the
  // words the runtime puts after the closing quote, or else to the end
  [/Bearer (?:[\s\S]*(?=" is an invalid header value)|[\s\S]*)/g, "Bearer [redacted]"],
  [/without null bytes[\s\S]*/g, "without null bytes [redacted]"],
  [/eyJ[A-Za-z0-9+\/_=.-]{8,}/g, "[redacted]"],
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
  let safe = text;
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
