import * as vscode from "vscode";
import { Logger, LogComponent } from "./logger";
import { Messages } from "./messages";
import { UserCancelledError } from "./errors";
import { isTunnelToken } from "./secrets";
import { clearSystemClipboard } from "./systemClipboard";
import { TokenAuditService } from "../services/tokenAuditService";

/** How long a copied token stays on the clipboard before it is cleared. */
export const CLIPBOARD_TIMEOUT_MS = 30000;
/** How long after a copy a start of Tunnelfy still clears a token left on the clipboard */
export const LEFT_TOKEN_MAX_AGE_MS = 10 * 60 * 1000;

/** The copied tokens that Tunnelfy has not cleared yet, one entry for each copy */
const pendingTokens = new Set<{ readonly token: string }>();
/** How many token writes to the clipboard have begun */
let tokenCopies = 0;

/** Where the windows tell each other when a token was last copied */
export type TokenCopyTimes = Pick<vscode.Memento, "get" | "update">;

/** Only the time is kept there, never the token or anything made from it */
const LAST_COPY_KEY = "tunnelfy.lastTokenCopyAt";
let tokenCopyTimes: TokenCopyTimes | undefined;

/** Shares the time of each token copy through a store that every window sees */
export function shareTokenCopyTimes(store: TokenCopyTimes | undefined): void {
  tokenCopyTimes = store;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Stores the time of a copy and returns it, or nothing if it could not be stored */
async function storeCopyTime(): Promise<number | undefined> {
  const copiedAt = Date.now();
  try {
    await tokenCopyTimes?.update(LAST_COPY_KEY, copiedAt);
    return copiedAt;
  } catch (error) {
    Logger.getInstance().warn(LogComponent.TOKEN, `Could not store the time of the token copy: ${reasonOf(error)}`);
    return undefined;
  }
}

/** The time of the last token copy in any window, if one is stored and can be read */
function lastCopyTime(): number | undefined {
  try {
    const copiedAt = tokenCopyTimes?.get<number>(LAST_COPY_KEY);
    return typeof copiedAt === "number" ? copiedAt : undefined;
  } catch (error) {
    Logger.getInstance().warn(LogComponent.TOKEN, `Could not read the time of the last token copy: ${reasonOf(error)}`);
    return undefined;
  }
}

/** Deletes the stored time of a copy that is dealt with; the time of a later copy stays */
async function forgetCopyTime(copiedAt: number | undefined): Promise<void> {
  if (copiedAt === undefined || lastCopyTime() !== copiedAt) {
    return;
  }
  try {
    await tokenCopyTimes?.update(LAST_COPY_KEY, undefined);
  } catch (error) {
    Logger.getInstance().warn(LogComponent.TOKEN, `Could not delete the time of the token copy: ${reasonOf(error)}`);
  }
}

/**
 * True when any window copied a token within CLIPBOARD_TIMEOUT_MS. The clocks of two windows can
 * differ a little, so a time ahead of this one counts too, by no more than that.
 */
function copiedRecently(): boolean {
  const copiedAt = lastCopyTime();
  return copiedAt !== undefined && Math.abs(Date.now() - copiedAt) < CLIPBOARD_TIMEOUT_MS;
}

/**
 * True when the clipboard holds a token that nothing copied without being asked may replace: one
 * that this window copied and has not cleared yet, or, shortly after a copy in any window, any
 * text with the shape of a tunnel token. Without either reason to look, the clipboard is not read.
 * It reads again when a token was written during the read, whose answer is then out of date.
 */
export async function isTokenOnClipboard(): Promise<boolean> {
  for (;;) {
    if (pendingTokens.size === 0 && !copiedRecently()) {
      return false;
    }
    const copies = tokenCopies;
    const clipboard = await vscode.env.clipboard.readText();
    if (copies === tokenCopies) {
      return (
        Array.from(pendingTokens).some(({ token }) => token === clipboard) ||
        (isTunnelToken(clipboard) && copiedRecently())
      );
    }
  }
}

/**
 * For a window that is closing: clears a token that this window copied and has not cleared yet,
 * with the system's own tools, where there are any. Never rejects.
 */
export function clearTokenAtClose(): Promise<void> {
  const tokens = Array.from(pendingTokens, ({ token }) => token);
  // Handed over once: nothing here clears them after this
  pendingTokens.clear();
  return clearSystemClipboard(tokens, (reason) => {
    Logger.getInstance().warn(LogComponent.TOKEN, `Could not clear the token from the clipboard at close: ${reason}`);
  });
}

/**
 * True when the text is a token as Cloudflare issues them for a tunnel: base64 of a JSON object
 * with the strings `a`, `t` and `s`. Narrower than isTunnelToken, which takes any JWT: this one
 * decides what is deleted without the user asking, so it must not match another program's token.
 */
export function isIssuedTunnelToken(text: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    return false;
  }
  try {
    const value = JSON.parse(Buffer.from(text, "base64").toString("utf8"));
    return ["a", "t", "s"].every((key) => typeof value?.[key] === "string");
  } catch {
    // Not JSON, so not a tunnel token
    return false;
  }
}

/**
 * For a window that starts: clears a tunnel token left on the clipboard by a window that closed
 * or crashed before its 30 seconds were over. It looks only when a token was copied at most
 * LEFT_TOKEN_MAX_AGE_MS ago, and only once the 30 seconds are over. Returns at once.
 *
 * @returns a disposable that cancels the pending check
 */
export function clearLeftTokenAtStart(): vscode.Disposable {
  const copiedAt = lastCopyTime();
  const age = copiedAt === undefined ? NaN : Date.now() - copiedAt;
  // The time may be a little ahead of this window's clock, as in copiedRecently
  if (!(age <= LEFT_TOKEN_MAX_AGE_MS && age > -CLIPBOARD_TIMEOUT_MS)) {
    return new vscode.Disposable(() => undefined);
  }

  const timeout = setTimeout(async () => {
    try {
      // Gone or changed: another window has dealt with that copy, or will
      if (lastCopyTime() !== copiedAt) {
        return;
      }
      const clipboard = await vscode.env.clipboard.readText();
      // Asked again: a token copied during the read has 30 seconds of its own
      if (lastCopyTime() === copiedAt && isIssuedTunnelToken(clipboard)) {
        await vscode.env.clipboard.writeText("");
        Logger.getInstance().debug(LogComponent.TOKEN, "Cleared a token left on the clipboard");
      }
    } catch (error) {
      Logger.getInstance().warn(LogComponent.TOKEN, `Could not clear a token left on the clipboard: ${reasonOf(error)}`);
    }
  }, Math.min(Math.max(CLIPBOARD_TIMEOUT_MS - age, 0), CLIPBOARD_TIMEOUT_MS));

  return new vscode.Disposable(() => {
    clearTimeout(timeout);
  });
}

/**
 * Copies a tunnel token to the clipboard after a security warning, and clears
 * it again after CLIPBOARD_TIMEOUT_MS if the clipboard still holds it.
 *
 * @returns a disposable that cancels the pending clear
 * @throws UserCancelledError if the user cancels the warning
 */
export async function copyTokenToClipboard(
  token: string,
  auditService: TokenAuditService,
): Promise<vscode.Disposable> {
  const logger = Logger.getInstance();
  try {
    const response = await Messages.showWarning(
      Messages.TOKEN_SECURITY_WARNING,
      "Continue",
      "Cancel",
    );
    if (response !== "Continue") {
      throw new UserCancelledError(Messages.TOKEN_COPY_CANCELLED);
    }

    // Noted first, so that the token is never on the clipboard without being known here
    const pending = { token };
    pendingTokens.add(pending);
    // Stored before the write, so that another window does not find the token without its time
    const copiedAt = await storeCopyTime();
    // Counted as the write begins: a read made while the time was being stored did not see it
    tokenCopies += 1;
    try {
      await vscode.env.clipboard.writeText(token);
    } catch (error) {
      // The token never reached the clipboard, so there is nothing to protect
      pendingTokens.delete(pending);
      throw error;
    }

    // Set up directly after the copy, so that nothing failing from here on leaves the token there
    const timeout = setTimeout(async () => {
      try {
        const currentClipboard = await vscode.env.clipboard.readText();
        if (currentClipboard === token) {
          await vscode.env.clipboard.writeText("");
          logger.debug(LogComponent.TOKEN, "Cleared token from clipboard");
        }
        await forgetCopyTime(copiedAt);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(LogComponent.TOKEN, `Could not clear the token from the clipboard: ${reason}`);
      } finally {
        pendingTokens.delete(pending);
      }
    }, CLIPBOARD_TIMEOUT_MS);

    await auditService.recordEvent({
      action: "copy",
      tunnelId: "unknown",
      success: true,
    });

    return new vscode.Disposable(() => {
      clearTimeout(timeout);
    });
  } catch (error: any) {
    // Nothing was tried, so there is nothing to record as a failure
    if (error instanceof UserCancelledError) {
      throw error;
    }
    await auditService.recordEvent({
      action: "copy",
      tunnelId: "unknown",
      success: false,
      error: error?.message || "Unknown error occurred",
    });
    throw error;
  }
}
