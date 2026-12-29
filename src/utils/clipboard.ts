import * as vscode from "vscode";
import { Logger, LogComponent } from "./logger";
import { Messages } from "./messages";
import { UserCancelledError } from "./errors";
import { TokenAuditService } from "../services/tokenAuditService";

/** How long a copied token stays on the clipboard before it is cleared. */
export const CLIPBOARD_TIMEOUT_MS = 30000;

/** The copied tokens that Tunnelfy has not cleared yet, one entry for each copy */
const pendingTokens = new Set<{ readonly token: string }>();
/** How many token copies have begun */
let tokenCopies = 0;

/**
 * True when the clipboard holds a token that Tunnelfy copied and has not cleared yet, which
 * nothing that is copied without being asked may replace. It reads again when a token was copied
 * during the read, whose answer is then out of date.
 */
export async function isTokenOnClipboard(): Promise<boolean> {
  for (;;) {
    if (pendingTokens.size === 0) {
      return false;
    }
    const copies = tokenCopies;
    const clipboard = await vscode.env.clipboard.readText();
    if (copies === tokenCopies) {
      return Array.from(pendingTokens).some(({ token }) => token === clipboard);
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
