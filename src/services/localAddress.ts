/**
 * The one rule for a typed port or address (TUNNEL-115). Text that is not wholly one of the forms
 * below is refused: reading only the start of it can make another port public than the one meant.
 */
import { hasUnreadablePassword } from "../utils/secrets";

const DIGITS = /^\d+$/;

const WITH_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** host:port with an optional path; the host is a name, an IPv4 address or an IPv6 one in brackets */
const HOST_AND_PORT = /^(\[[^\]]*\]|[^\s\/\\@?#:\[\]]+):(\d+)(?:\/.*)?$/;

/** The number the digits stand for, if it is a port */
function portNumber(digits: string): number | undefined {
  const port = Number(digits);
  return port >= 1 && port <= 65535 ? port : undefined;
}

function parses(address: string): boolean {
  try {
    new URL(address);
    return true;
  } catch {
    return false;
  }
}

/**
 * @returns a port on this computer, or an address with a scheme, or nothing if the text is not valid
 */
export function readLocalAddress(text: string): number | string | undefined {
  // Also when the "@" is only in a path: a password that was cut apart there cannot be told from one
  if (hasUnreadablePassword(text)) {
    return undefined;
  }
  const typed = text.trim();
  if (DIGITS.test(typed)) {
    return portNumber(typed);
  }
  if (WITH_SCHEME.test(typed)) {
    return parses(typed) ? typed : undefined;
  }
  const [, host, port] = typed.match(HOST_AND_PORT) ?? [];
  // A host of digits only is read as an IPv4 address: "8080:80" would be port 80 of 0.0.31.144
  if (!host || DIGITS.test(host) || portNumber(port) === undefined) {
    return undefined;
  }
  // The port stays in the text, so that the parser is what leaves out the 80 of "localhost:80"
  const address = `http://${typed}`;
  return parses(address) ? address : undefined;
}
