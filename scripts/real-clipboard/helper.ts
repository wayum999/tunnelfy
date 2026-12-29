/**
 * The extension that scripts/real-clipboard/driver.js loads into a real VS Code window: Tunnelfy's
 * own activation, copy and shutdown, with what a runner cannot do by hand done here. The driver
 * builds it; it is no part of the product.
 */
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { activate as activateTunnelfy, deactivate as deactivateTunnelfy } from "../../src/extension";
import { TunnelManager } from "../../src/services/cloudflared";
import { TokenAuditService } from "../../src/services/tokenAuditService";
import { copyTokenToClipboard } from "../../src/utils/clipboard";
import { Messages } from "../../src/utils/messages";
import { setUpClearAtClose } from "../../src/utils/systemClipboard";

/** What one run of the window does, as the driver wrote it */
interface Plan {
  token: string;
  /** A token copied before that one, which the closing window must know too */
  earlierToken?: string;
  /** False switches the clear at close off, to see the check fail without it */
  clearAtClose: boolean;
  /** Start a quick tunnel, so that the shutdown has a child process to stop */
  tunnel?: boolean;
  /** Makes PowerShell slow to start its work, as a cold one is */
  powershellDelayMs?: number;
  /** The command that ends the window; without one the driver ends it */
  ending?: string;
}

const folder = process.env.TUNNELFY_CLIPBOARD_RUN as string;

/** Written at once: in deactivate nothing but the file system can be counted on */
const note = (line: string) => fs.appendFileSync(path.join(folder, "helper.log"), `${line}\n`);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function slowPowershell(delayMs: number): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const childProcess = require("child_process");
  const spawn = childProcess.spawn;
  childProcess.spawn = (file: string, args: string[], options: object) => {
    if (args.includes("-STA")) {
      const script = `Start-Sleep -Milliseconds ${delayMs}; ${args[args.length - 1]}`;
      note("powershell delayed");
      return spawn(file, [...args.slice(0, -1), script], options);
    }
    return spawn(file, args, options);
  };
}

/** Ends the window once the driver has looked at the clipboard from outside */
async function endWindow(command: string): Promise<void> {
  while (!fs.existsSync(path.join(folder, "close"))) {
    await pause(100);
  }
  note(`ending the window: ${command}`);
  // A reload cuts the command off, which is no failure; the driver sees whether the window ended
  await vscode.commands.executeCommand(command).then(undefined, () => undefined);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  try {
    const plan: Plan = JSON.parse(fs.readFileSync(path.join(folder, "plan.json"), "utf8"));
    if (fs.existsSync(path.join(folder, "ready.json"))) {
      // Tunnelfy stays off after a reload: its check at the start would hide a failed clear
      if (fs.existsSync(path.join(folder, "again"))) {
        await activateTunnelfy(context);
        note("started again");
      } else {
        note("the window is back");
      }
      return;
    }
    // Nobody can answer the warning dialog on a runner
    Messages.showWarning = async () => "Continue";

    let manager: TunnelManager | undefined;
    const reconcile = TunnelManager.prototype.reconcileOwned;
    TunnelManager.prototype.reconcileOwned = function (this: TunnelManager) {
      manager = this;
      return reconcile.call(this);
    };
    const stopAll = TunnelManager.prototype.stopAllOwned;
    TunnelManager.prototype.stopAllOwned = async function (this: TunnelManager, timeoutMs?: number) {
      const results = await stopAll.call(this, timeoutMs);
      note(`stopped ${JSON.stringify(results.map((result) => result.outcome))}`);
      return results;
    };
    if (plan.powershellDelayMs) {
      slowPowershell(plan.powershellDelayMs);
    }

    await activateTunnelfy(context);
    if (!plan.clearAtClose) {
      setUpClearAtClose({ platform: "linux", remoteName: undefined, desktop: true });
    }

    let childPid: number | undefined;
    if (plan.tunnel) {
      const tunnel = await manager?.createQuickTunnel(8080);
      childPid = manager?.listOwnedTunnels("quick").find((record) => record.tunnelId === tunnel?.tunnelId)?.pid;
    }

    const audit = new TokenAuditService(context);
    // Before the first copy, so that the driver never thinks it is within the 30 seconds when it is not
    const copiedAt = Date.now();
    if (plan.earlierToken) {
      await copyTokenToClipboard(plan.earlierToken, audit);
    }
    await copyTokenToClipboard(plan.token, audit);
    const ready = { pid: process.pid, childPid, copiedAt, message: Messages.TOKEN_COPIED };
    fs.writeFileSync(path.join(folder, "ready.tmp"), JSON.stringify(ready));
    fs.renameSync(path.join(folder, "ready.tmp"), path.join(folder, "ready.json"));

    if (plan.ending) {
      // Not awaited: VS Code calls deactivate only for an extension whose activation has ended
      void endWindow(plan.ending);
    }
  } catch (error) {
    note(`failed: ${error instanceof Error ? error.stack : String(error)}`);
  }
}

export function deactivate(): Promise<void> {
  note("deactivate started");
  return deactivateTunnelfy().then(() => note("deactivate ended"));
}
