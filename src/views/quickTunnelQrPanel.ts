/** The panels that show a quick tunnel's address as a QR code, one for each tunnel */
import * as vscode from "vscode";
import type { TunnelEvent, TunnelManager } from "../services/cloudflared";
import { qrCodeSvg } from "../services/qrCode";
import { Messages } from "../utils/messages";

/** The tunnel as a panel needs it: no local address, which may hold a password */
export interface QrTunnel {
  tunnelId: string;
  port: number;
  tunnelUrl: string;
  name?: string;
}

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ENTITIES[character]);
}

/** A whole page that runs no script and loads nothing */
function page(body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
body { padding: 16px; }
svg { display: block; width: 360px; max-width: 100%; height: auto; }
.address { user-select: text; overflow-wrap: anywhere; }
</style>
</head>
<body>
${body}
</body>
</html>`;
}

function codePage(address: string): string {
  return page(
    [
      `<p>${escapeHtml(Messages.QUICK_TUNNEL_QR_SCAN)}</p>`,
      qrCodeSvg(address),
      `<p class="address">${escapeHtml(address)}</p>`,
    ].join("\n"),
  );
}

export class QuickTunnelQrPanels implements vscode.Disposable {
  private readonly panels = new Map<string, vscode.WebviewPanel>();
  /** The tunnels known to have stopped, so that none of them is given a code afterwards */
  private readonly stopped = new Set<string>();
  private readonly subscription: vscode.Disposable;

  constructor(tunnels: Pick<TunnelManager, "onTunnelEvent">) {
    this.subscription = tunnels.onTunnelEvent((event: TunnelEvent) => {
      if (event.type === "stop") {
        this.remove(event.tunnelId);
      }
    });
  }

  /**
   * Brings the tunnel's panel forward, or opens one for it
   *
   * @returns false, with no panel opened, when the tunnel is known to have stopped
   */
  show({ tunnelId, port, tunnelUrl, name }: QrTunnel): boolean {
    if (this.stopped.has(tunnelId)) {
      return false;
    }
    const open = this.panels.get(tunnelId);
    if (open) {
      open.reveal();
      return true;
    }
    // Drawn first, so that a failure leaves no empty panel behind
    const html = codePage(tunnelUrl);
    const panel = vscode.window.createWebviewPanel(
      "tunnelfy.quickTunnelQr",
      Messages.QUICK_TUNNEL_QR_TITLE(port, name),
      vscode.ViewColumn.Active,
      { enableScripts: false, localResourceRoots: [] },
    );
    panel.webview.html = html;
    panel.onDidDispose(() => this.panels.delete(tunnelId));
    this.panels.set(tunnelId, panel);
    return true;
  }

  /** Takes the code and the address out of a stopped tunnel's panel */
  private remove(tunnelId: string): void {
    this.stopped.add(tunnelId);
    const panel = this.panels.get(tunnelId);
    if (panel) {
      panel.webview.html = page(`<p>${escapeHtml(Messages.QUICK_TUNNEL_QR_STOPPED)}</p>`);
    }
  }

  dispose(): void {
    this.subscription.dispose();
    // Copied first: closing a panel takes it out of the map
    Array.from(this.panels.values()).forEach((panel) => panel.dispose());
    this.panels.clear();
  }
}
