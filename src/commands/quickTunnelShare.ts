/** What a quick tunnel is given once it has an address: the ready message and the copy */
import * as vscode from "vscode";
import type { QuickTunnelResult, TunnelManager } from "../services/cloudflared";
import { isTokenOnClipboard } from "../utils/clipboard";
import { Logger, LogComponent } from "../utils/logger";
import { Messages } from "../utils/messages";

/** Why the address is not on the clipboard */
type NotCopied = "failed" | "token";

function clipboardFailed(error: unknown): "failed" {
  const reason = error instanceof Error ? error.message : String(error);
  Logger.getInstance().warn(LogComponent.COMMAND, `The quick tunnel's address was not copied: ${reason}`);
  return "failed";
}

/** What stands in the way of copying an address without being asked */
async function inTheWay(): Promise<NotCopied | undefined> {
  try {
    return (await isTokenOnClipboard()) ? "token" : undefined;
  } catch (error) {
    return clipboardFailed(error);
  }
}

async function copy(address: string): Promise<"copied" | "failed"> {
  try {
    await vscode.env.clipboard.writeText(address);
    return "copied";
  } catch (error) {
    return clipboardFailed(error);
  }
}

const AFTER_COPY: Record<NotCopied | "copied", string> = {
  copied: Messages.QUICK_TUNNEL_ADDRESS_COPIED,
  failed: Messages.QUICK_TUNNEL_COPY_FAILED,
  token: Messages.QUICK_TUNNEL_TOKEN_KEPT,
};

/**
 * Says once how the start of a new quick tunnel ended: waits for the connection, copies the
 * address and shows the ready message, or says that the tunnel ended first. A tunnel that
 * Tunnelfy was asked to stop gets neither, and the clipboard is left alone.
 */
export async function announceQuickTunnel(
  tunnels: Pick<TunnelManager, "quickTunnelState">,
  result: QuickTunnelResult,
): Promise<void> {
  const { tunnelId, tunnelUrl, name } = result;
  const how = await result.connected;
  if (how === "stopped") {
    return;
  }
  // Asked first, so that nothing is awaited between the look at the tunnel and the copy
  const obstacle = how === "exited" ? undefined : await inTheWay();
  const state = tunnels.quickTunnelState(tunnelId);
  if (state === "stopped") {
    return;
  }
  // It can also have ended right after it connected
  if (how === "exited" || state === "exited") {
    await Messages.showError(Messages.QUICK_TUNNEL_ENDED_EARLY(name));
    return;
  }
  const outcome = obstacle ?? (await copy(tunnelUrl));
  const running =
    how === "connected"
      ? Messages.QUICK_TUNNEL_RUNNING(tunnelUrl, name)
      : Messages.QUICK_TUNNEL_NOT_CONNECTED(tunnelUrl, name);
  await Messages.showInfo(`${running} ${AFTER_COPY[outcome]}`);
}
