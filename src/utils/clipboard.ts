import * as vscode from "vscode";
import { Logger, LogComponent } from "./logger";
import { Messages } from "./messages";
import { UserCancelledError } from "./errors";
import { isTunnelToken } from "./secrets";
import { TokenAuditService } from "../services/tokenAuditService";

/** How long a copied token stays on the clipboard before it is cleared. */
export const CLIPBOARD_TIMEOUT_MS = 30000;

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

async function storeCopyTime(): Promise<void> {
  try {
    await tokenCopyTimes?.update(LAST_COPY_KEY, Date.now());
  } catch (error) {
    Logger.getInstance().warn(LogComponent.TOKEN, `Could not store the time of the token copy: ${reasonOf(error)}`);
  }
}

/**
 * True when any window copied a token within CLIPBOARD_TIMEOUT_MS. The clocks of two windows can
 * differ a little, so a time ahead of this one counts too, by no more than that.
 */
function copiedRecently(): boolean {
  try {
    const copiedAt = tokenCopyTimes?.get<number>(LAST_COPY_KEY);
    return typeof copiedAt === "number" && Math.abs(Date.now() - copiedAt) < CLIPBOARD_TIMEOUT_MS;
  } catch (error) {
    Logger.getInstance().warn(LogComponent.TOKEN, `Could not read the time of the last token copy: ${reasonOf(error)}`);
    return false;
  }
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
    await storeCopyTime();
    // Counted as the write begins: a read made while the time was being stored did not see it
    tokenCopies += 1;
    try {
      await vscode.env.clipboard.writeText(token);
    } catch (error) {
      // The token never reached the clipboard, so there is nothing to protect
      pendingTokens.delete(pending);
      throw error;
    }
    try {
      await auditService.recordEvent({
        action: "copy",
        tunnelId: "unknown",
        success: true,
      });
    } catch (error) {
      // No clearing is set up after this, so the note gets its own end
      setTimeout(() => pendingTokens.delete(pending), CLIPBOARD_TIMEOUT_MS);
      throw error;
    }

    const timeout = setTimeout(async () => {
      try {
        const currentClipboard = await vscode.env.clipboard.readText();
        if (currentClipboard === token) {
          await vscode.env.clipboard.writeText("");
          logger.debug(LogComponent.TOKEN, "Cleared token from clipboard");
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(LogComponent.TOKEN, `Could not clear the token from the clipboard: ${reason}`);
      } finally {
        pendingTokens.delete(pending);
      }
    }, CLIPBOARD_TIMEOUT_MS);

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
