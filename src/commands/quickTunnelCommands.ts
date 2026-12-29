import * as vscode from "vscode";
import {
  QuickTunnelTreeDataProvider,
  QuickTunnelTreeItem,
} from "../views/quickTunnelTreeView";
import { Messages } from "../utils/messages";
import { Logger, LogComponent } from "../utils/logger";
import { checkAndPromptCloudflared } from '../utils/cloudflaredUtils';
import { CloudflaredNotFoundError, ExplainedStartError, StopResult } from "../services/cloudflared";
import { rememberUrlPassword } from "../utils/secrets";
import { findListeningPorts } from "../services/listeningPorts";
import { pickAddress } from "./portPicker";
import { announceQuickTunnel, openQuickTunnel, showQuickTunnelQr } from "./quickTunnelShare";
import { QuickTunnelQrPanels } from "../views/quickTunnelQrPanel";

/**
 * Tells the user what a quick-tunnel stop actually did; the "stopped" message
 * appears only for a stopped outcome.
 */
export async function reportQuickTunnelStop(
  result: StopResult,
  name: string | undefined,
  port: number,
): Promise<void> {
  switch (result.outcome) {
    case "stopped":
      await Messages.showInfo(Messages.QUICK_TUNNEL_STOPPED(name, port));
      return;
    case "not-owned":
      await Messages.showWarning(Messages.QUICK_TUNNEL_NOT_OWNED(port));
      return;
    case "failed":
      await Messages.showError(
        Messages.TUNNEL_STOP_FAILED(name ?? `quick tunnel on port ${port}`, result.reason),
      );
      return;
  }
}

/** The listed quick tunnels as a pick list shows them: name, port and public address */
function quickTunnelPicks(tunnels: QuickTunnelTreeItem[]) {
  return tunnels.map((tunnel) => ({
    label: tunnel.name || `Quick Tunnel on port ${tunnel.port}`,
    description: `Port: ${tunnel.port}`,
    detail: tunnel.tunnelUrl || "URL not available",
    port: tunnel.port,
    name: tunnel.name,
    tunnelId: tunnel.tunnelId,
  }));
}

/**
 * The tunnel a command run without a row is about: the only one listed, or the one the user
 * picks. Nothing when none is running, which is said, or when the list is closed.
 */
async function chooseQuickTunnel(
  quickTunnelProvider: QuickTunnelTreeDataProvider,
  placeHolder: string,
): Promise<string | undefined> {
  const tunnels = await quickTunnelProvider.getChildren();
  if (tunnels.length === 0) {
    await Messages.showInfo(Messages.QUICK_TUNNEL_NONE);
    return undefined;
  }
  if (tunnels.length === 1) {
    return tunnels[0].tunnelId;
  }
  const selected = await vscode.window.showQuickPick(quickTunnelPicks(tunnels), {
    placeHolder,
    ignoreFocusOut: true,
  });
  return selected?.tunnelId;
}

export function registerQuickTunnelCommands(
  context: vscode.ExtensionContext,
  quickTunnelProvider: QuickTunnelTreeDataProvider,
): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];
  const logger = Logger.getInstance();
  const qrPanels = new QuickTunnelQrPanels(quickTunnelProvider.tunnelManager);
  disposables.push(qrPanels);

  // Create Quick Tunnel Command
  disposables.push(
    vscode.commands.registerCommand("tunnelfy.createQuickTunnel", async () => {
      try {
        // Check for cloudflared first
        if (!await checkAndPromptCloudflared(logger)) {
          return;
        }

        // Get tunnel name (optional)
        const name = await vscode.window.showInputBox({
          prompt: "Enter a name for the quick tunnel (optional)",
          placeHolder: "my-quick-tunnel",
          ignoreFocusOut: true,
          validateInput: (value) => {
            if (value && value.trim().length === 0) {
              return "Name cannot be empty if provided";
            }
            return null;
          },
        });

        // If user cancelled the name input, exit immediately
        if (name === undefined) {
          return;
        }

        // The port or address: a box that opens at once and lists what the search finds
        const target = await pickAddress(
          findListeningPorts({
            tunnelPids: quickTunnelProvider.tunnelManager.listOwnedTunnels().map((tunnel) => tunnel.pid),
            log: (reason) => logger.warn(LogComponent.COMMAND, reason),
          }),
        );

        // If user closed the box, exit immediately; a failed start is handled below
        if (target === undefined) {
          return;
        }

        // Only pass the name if it's not empty
        const tunnelName = name.trim() || undefined;
        // Before anything can log the address, and in the form cloudflared will print it
        if (typeof target === "string") {
          rememberUrlPassword(target);
        }
        logger.info(
          LogComponent.COMMAND,
          `Creating quick tunnel${tunnelName ? ` "${tunnelName}"` : ""} ${
            typeof target === "number" ? "on port" : "with URL"
          } ${target}`,
        );
        const result = await quickTunnelProvider.addQuickTunnel(target, tunnelName);
        if (result) {
          // Not awaited: the wait for the connection must not hold up another start
          void announceQuickTunnel(quickTunnelProvider.tunnelManager, qrPanels, result).catch(
            (error: unknown) => logger.error(LogComponent.COMMAND, "Failed to announce the quick tunnel", error),
          );
        }
      } catch (error: unknown) {
        // The user has declined, or has already been told why there is no cloudflared
        if (error instanceof CloudflaredNotFoundError) {
          logger.warn(LogComponent.COMMAND, `No quick tunnel was created: ${error.message}`);
          return;
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.error(
          LogComponent.COMMAND,
          `Failed to create quick tunnel: ${errorMessage}`,
          error,
        );
        if (!(error instanceof ExplainedStartError)) {
          Messages.showError(Messages.ERROR_GENERIC(errorMessage));
        }
      }
    }),
  );

  // Stop Quick Tunnel Command
  disposables.push(
    vscode.commands.registerCommand(
      "tunnelfy.stopQuickTunnel",
      async (item?: QuickTunnelTreeItem) => {
        try {
          // If called from tree view, use the selected item
          if (item?.tunnelId) {
            // Show confirmation dialog
            const confirm = await Messages.showModal(
              `Are you sure you want to stop the quick tunnel${item.name ? ` "${item.name}"` : ""} on port ${item.port}?`,
              "Stop",
            );

            if (confirm === "Stop") {
              const result = await quickTunnelProvider.removeQuickTunnel(item.tunnelId);
              await reportQuickTunnelStop(result, item.name, item.port);
            }
            return;
          }

          // If called from command palette, show QuickPick
          const quickTunnels = await quickTunnelProvider.getChildren();
          if (!quickTunnels || quickTunnels.length === 0) {
            await Messages.showInfo("No quick tunnels available to stop.");
            return;
          }

          const selected = await vscode.window.showQuickPick(quickTunnelPicks(quickTunnels), {
            placeHolder: "Select a quick tunnel to stop",
            ignoreFocusOut: true,
          });

          if (selected) {
            // Show confirmation dialog
            const confirm = await Messages.showModal(
              `Are you sure you want to stop the quick tunnel${selected.name ? ` "${selected.name}"` : ""} on port ${selected.port}?`,
              "Stop",
            );

            if (confirm === "Stop") {
              const result = await quickTunnelProvider.removeQuickTunnel(selected.tunnelId);
              await reportQuickTunnelStop(result, selected.name, selected.port);
            }
          }
        } catch (error) {
          logger.error(
            LogComponent.COMMAND,
            "Failed to stop quick tunnel",
            error,
          );
          await Messages.showError(Messages.ERROR_STOP_TUNNEL(error));
        }
      },
    ),
  );

  // Open and Show QR Code act on the row's tunnel, or on the one chosen
  const tunnelAction = (
    command: string,
    placeHolder: string,
    failure: string,
    act: (tunnelId: string) => Promise<void>,
  ) =>
    vscode.commands.registerCommand(command, async (item?: QuickTunnelTreeItem) => {
      try {
        const tunnelId = item?.tunnelId ?? (await chooseQuickTunnel(quickTunnelProvider, placeHolder));
        if (tunnelId) {
          await act(tunnelId);
        }
      } catch (error) {
        logger.error(LogComponent.COMMAND, failure, error);
        await Messages.showError(Messages.ERROR_GENERIC(error));
      }
    });
  disposables.push(
    tunnelAction(
      "tunnelfy.openQuickTunnel",
      Messages.QUICK_TUNNEL_PICK_OPEN,
      "Failed to open the quick tunnel",
      (tunnelId) => openQuickTunnel(quickTunnelProvider.tunnelManager, tunnelId),
    ),
    tunnelAction(
      "tunnelfy.showQuickTunnelQr",
      Messages.QUICK_TUNNEL_PICK_QR,
      "Failed to show the quick tunnel's QR code",
      (tunnelId) => showQuickTunnelQr(quickTunnelProvider.tunnelManager, qrPanels, tunnelId),
    ),
  );

  // Copy Quick Tunnel URL Command
  disposables.push(
    vscode.commands.registerCommand(
      "tunnelfy.copyQuickTunnelUrl",
      async (item: QuickTunnelTreeItem) => {
        if (item.tunnelUrl) {
          try {
            await vscode.env.clipboard.writeText(item.tunnelUrl);
            logger.info(
              LogComponent.COMMAND,
              `Copied tunnel URL: ${item.tunnelUrl}`,
            );
            await Messages.showInfo(Messages.TUNNEL_URL_COPIED);
          } catch (error) {
            logger.error(
              LogComponent.COMMAND,
              "Failed to copy tunnel URL",
              error,
            );
            await Messages.showError(Messages.ERROR_COPY_URL(error));
          }
        } else {
          logger.warn(
            LogComponent.COMMAND,
            "Attempted to copy tunnel URL but none was available",
          );
          await Messages.showError(Messages.NO_TUNNEL_URL);
        }
      },
    ),
  );

  // Refresh Quick Tunnels Command
  disposables.push(
    vscode.commands.registerCommand(
      "tunnelfy.refreshQuickTunnels",
      async () => {
        try {
          quickTunnelProvider.refresh();
          await Messages.showInfo("Quick tunnel list has been refreshed.");
        } catch (error) {
          await Messages.showError(Messages.ERROR_GENERIC(error));
        }
      },
    ),
  );

  // Add all disposables to the extension context
  disposables.forEach((d) => context.subscriptions.push(d));

  return disposables;
}
