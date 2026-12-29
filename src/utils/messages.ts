import * as vscode from "vscode";
import * as path from "path";
import type { CloudflaredDownloadErrorKind } from "../services/cloudflared/cloudflaredDownload";
import { mayHoldSecret } from "./secrets";
import { clearsAtClose } from "./systemClipboard";

/** Dialogs D1 and D2 open with the same line. */
const CLOUDFLARED_NEEDED = "Tunnelfy needs cloudflared, and it was not found.";

/** What failed, and why when the reason is safe to show. */
function failed(what: string, error: unknown): string {
  const reason = (error instanceof Error ? error.message : String(error)).replace(/^(Error: )+/, "");
  return reason && !mayHoldSecret(error) ? `${what}: ${reason}` : what;
}

/**
 * Centralized message management for the extension
 * All user-facing messages should be defined and managed here
 */
export class Messages {
  // Profile Messages
  static readonly PROFILE_CREATED = (name: string) =>
    `Profile "${name}" created successfully`;
  static readonly PROFILE_DELETED = (name: string) =>
    `Profile "${name}" deleted successfully`;
  static readonly PROFILE_API_KEY_UPDATED = (name: string) =>
    `API key updated for profile "${name}"`;
  static readonly PROFILE_SWITCHED = (name: string) =>
    `Switched to profile "${name}"`;
  static readonly PROFILE_ACTIVE_UPDATED =
    "Active profile updated successfully";
  static readonly NO_PROFILES_FOUND =
    "No Cloudflare accounts found for this API key";
  static readonly NO_ACTIVE_PROFILE =
    "No active profile found. Create one with Tunnelfy: Create Profile, or choose one in the Profiles view.";

  // Tunnel Messages
  static readonly TUNNEL_CREATED = (name: string) =>
    `Tunnel "${name}" has been created.`;
  static readonly TUNNEL_DELETED = (name: string) =>
    `Tunnel "${name}" has been deleted.`;
  static readonly TUNNEL_STARTED = (
    name: string,
    hostname: string,
    targetUrlOrPort: string | number,
  ) => {
    // If targetUrlOrPort is a number, it's a port (backward compatibility)
    if (typeof targetUrlOrPort === 'number') {
      return `Tunnel "${name}" is now running at ${hostname} (port ${targetUrlOrPort}).`;
    }
    // Otherwise it's a URL
    return `Tunnel "${name}" is now running at ${hostname} (target: ${targetUrlOrPort}).`;
  };
  static readonly TUNNEL_STOPPED = (name: string) =>
    `Tunnel "${name}" has been stopped.`;
  static readonly TUNNEL_NOT_OWNED = (name: string) =>
    `Tunnelfy did not start tunnel "${name}", so it cannot stop it. Stop it where it was started.`;
  static readonly TUNNEL_STOP_FAILED = (name: string, reason?: string) => ({
    message: `Failed to stop tunnel "${name}"`,
    detail: Messages.describeStopFailure(reason),
  });
  static readonly NO_OWNED_TUNNELS = "No running tunnels started by Tunnelfy to stop.";
  static readonly TUNNEL_URL_COPIED = "Tunnel URL copied to clipboard";
  static readonly NO_TUNNEL_URL = "No tunnel URL available";
  static readonly TUNNELS_REFRESHED = "Tunnel list has been refreshed.";
  static readonly NO_TUNNELS_FOR_SERVICE =
    "No tunnels available. Create one with Tunnelfy: Create Tunnel. If no profile is active, create or choose one first.";
  static readonly TUNNEL_LIST_FAILED = (error: unknown) =>
    failed("Could not load tunnels from Cloudflare", error);
  static readonly ERROR_REFRESH_TUNNELS = (error: unknown) =>
    failed("Failed to refresh tunnel list", error);

  // Quick Tunnel Messages
  static readonly QUICK_TUNNEL_BOX_TITLE = "Which port or address should the tunnel serve?";
  static readonly QUICK_TUNNEL_BOX_PLACEHOLDER =
    "Type a port or an address (8080, http://127.0.0.1:3000), or pick one";
  static readonly QUICK_TUNNEL_BOX_PICK = "Type a port or address, or pick one below";
  static readonly QUICK_TUNNEL_BOX_PORT = "Use this port";
  static readonly QUICK_TUNNEL_BOX_ADDRESS = "Use this address";
  static readonly QUICK_TUNNEL_STARTING = (
    name?: string,
    portOrUrl?: string | number,
  ) => {
    if (typeof portOrUrl === 'number') {
      return `Starting quick tunnel${name ? ` "${name}"` : ""} on port ${portOrUrl}...`;
    }
    return `Starting quick tunnel${name ? ` "${name}"` : ""} for ${portOrUrl}...`;
  };
  static readonly QUICK_TUNNEL_CREATED = (
    name?: string,
    portOrUrl?: string | number,
  ) => {
    if (typeof portOrUrl === 'number') {
      return `Quick tunnel${name ? ` "${name}"` : ""} created successfully on port ${portOrUrl}`;
    }
    return `Quick tunnel${name ? ` "${name}"` : ""} created successfully for ${portOrUrl}`;
  };
  /** How the messages about a tunnel that has started name it */
  private static readonly QUICK_TUNNEL_SUBJECT = (name?: string) => `Quick tunnel${name ? ` "${name}"` : ""}`;
  // The ready message: one of these two, then one of the three about the clipboard
  static readonly QUICK_TUNNEL_RUNNING = (url: string, name?: string) =>
    `${Messages.QUICK_TUNNEL_SUBJECT(name)} is running at ${url}.`;
  static readonly QUICK_TUNNEL_NOT_CONNECTED = (url: string, name?: string) =>
    `${Messages.QUICK_TUNNEL_SUBJECT(name)} has the address ${url}, ` +
    "but it is not connected to Cloudflare yet, so the address may not work.";
  static readonly QUICK_TUNNEL_ADDRESS_COPIED = "The address is on your clipboard.";
  static readonly QUICK_TUNNEL_COPY_FAILED = "The address could not be copied to your clipboard.";
  static readonly QUICK_TUNNEL_TOKEN_KEPT =
    "The address was not copied, because your clipboard holds a tunnel token. Click the tunnel's row to copy it.";
  static readonly QUICK_TUNNEL_ENDED_EARLY = (name?: string) =>
    `${Messages.QUICK_TUNNEL_SUBJECT(name)} stopped before it connected to Cloudflare. Its address does not work.`;
  // Open and Show QR Code, from the ready message, a row or the Command Palette
  static readonly QUICK_TUNNEL_OPEN_ACTION = "Open";
  static readonly QUICK_TUNNEL_PICK_OPEN = "Select a quick tunnel to open";
  static readonly QUICK_TUNNEL_NONE =
    "No quick tunnel is running. Start one with Tunnelfy: Create Quick Tunnel.";
  static readonly QUICK_TUNNEL_GONE = "That quick tunnel has stopped, so its address no longer works.";
  static readonly QUICK_TUNNEL_NOT_OPENED = (url: string) => `The browser was not opened. The address is ${url}.`;
  static readonly QUICK_TUNNEL_QR_ACTION = "Show QR Code";
  static readonly QUICK_TUNNEL_PICK_QR = "Select a quick tunnel to show as a QR code";
  static readonly QUICK_TUNNEL_QR_TITLE = (port: number, name?: string) => `QR code: ${name || `Port ${port}`}`;
  static readonly QUICK_TUNNEL_QR_SCAN = "Scan this with your phone's camera.";
  static readonly QUICK_TUNNEL_QR_STOPPED = "This quick tunnel has stopped. Its address no longer works.";
  static readonly QUICK_TUNNEL_STOPPED = (
    name?: string,
    port?: string | number,
  ) =>
    `Quick tunnel${name ? ` "${name}"` : ""} on port ${port} stopped successfully`;
  static readonly QUICK_TUNNEL_NOT_OWNED = (port?: string | number) =>
    `Tunnelfy is not running a quick tunnel on port ${port}, so there is nothing to stop.`;
  static readonly QUICK_TUNNEL_RATE_LIMIT = {
    message: "Rate limit exceeded for quick tunnels",
    detail:
      "Please wait a few minutes before trying again. Cloudflare limits the number of quick tunnels you can create in a short time period.",
  };
  static readonly QUICK_TUNNEL_PORT_IN_USE = (port: string | number) => ({
    message: `Port ${port} is already in use`,
    detail:
      "Another application or tunnel might be using this port. Please choose a different port.",
  });
  static readonly QUICK_TUNNEL_CONNECTION_ERROR = {
    message: "Failed to connect to Cloudflare",
    detail: "Please check your internet connection and try again.",
  };

  // Cloudflared Messages
  static readonly CLOUDFLARED_INSTALL_ACTION = "Installation Instructions";
  static readonly CLOUDFLARED_INSTALL_DOCS =
    "https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/installation";

  // The offer to download. `bytes` is the size the built-in list gives.
  static readonly CLOUDFLARED_OFFER = (version: string, bytes: number) => ({
    message: CLOUDFLARED_NEEDED,
    detail:
      "cloudflared is Cloudflare's tunnel program. " +
      `Download gets version ${version} (${Math.round(bytes / 1_000_000)} MB) from Cloudflare's release page on GitHub, ` +
      "checks it, and keeps it in Tunnelfy's own storage on the machine where Tunnelfy runs. " +
      "Your PATH is not changed and no administrator rights are needed.",
  });
  static readonly CLOUDFLARED_NO_BUILD = (system: string) => ({
    message: CLOUDFLARED_NEEDED,
    detail:
      `Cloudflare publishes no cloudflared for ${system}, so Tunnelfy cannot download it. ` +
      "Install cloudflared yourself, then try again.",
  });
  /** How the dialog names a system Cloudflare publishes nothing for. */
  static readonly CLOUDFLARED_SYSTEM_NAME = (platform: string, arch: string): string => {
    if (platform === "win32" && arch === "arm64") {
      return "Windows on ARM";
    }
    const known: Partial<Record<string, string>> = { linux: "Linux", darwin: "macOS" };
    return known[platform] ? `${known[platform]} on ${arch}` : `${platform} ${arch}`;
  };
  static readonly CLOUDFLARED_DOWNLOAD_ACTION = "Download";
  static readonly CLOUDFLARED_RETRY_ACTION = "Try Again";

  // Download progress and result
  static readonly CLOUDFLARED_DOWNLOADING = (version: string, percent: number) =>
    `Downloading cloudflared ${version} — ${percent}%`;
  static readonly CLOUDFLARED_CHECKING_FILE = "Checking the file";
  static readonly CLOUDFLARED_DOWNLOADED = (version: string) =>
    `cloudflared ${version} was downloaded and checked.`;

  // Download failures
  static readonly CLOUDFLARED_ERROR_MISMATCH =
    "The cloudflared download did not match the expected checksum. Tunnelfy deleted it and ran nothing.";
  static readonly CLOUDFLARED_ERROR_CONNECTION = (code: string) =>
    `Could not download cloudflared: the connection failed (${code}). Check your network and VS Code's proxy settings.`;
  static readonly CLOUDFLARED_ERROR_PROXY =
    'Could not download cloudflared: the proxy asked for a sign-in. Check the proxy settings in VS Code (search Settings for "proxy").';
  static readonly CLOUDFLARED_ERROR_STATUS = (status: number) =>
    `Could not download cloudflared: the server answered ${status}.`;
  static readonly CLOUDFLARED_ERROR_REDIRECT =
    "Could not download cloudflared: the server redirected to an address Tunnelfy does not accept.";
  static readonly CLOUDFLARED_ERROR_DISK_FULL =
    "Could not save cloudflared: the disk is full. It needs about 100 MB free.";
  static readonly CLOUDFLARED_ERROR_STORAGE = (folder: string, code: string) =>
    `Could not save cloudflared: Tunnelfy cannot write to its storage folder, ${folder} (${code}).`;
  static readonly CLOUDFLARED_ERROR_CANNOT_RUN = (version: string, code: string) =>
    `cloudflared ${version} was downloaded and checked, but this machine would not run it (${code}). ` +
    "The storage folder may not allow programs to run. Install cloudflared yourself.";
  static readonly CLOUDFLARED_ERROR_OTHER = (code: string) => `Could not download cloudflared (${code}).`;
  static readonly CLOUDFLARED_ERROR_STORE_FAILED = (code: string) =>
    `Could not store the downloaded cloudflared in Tunnelfy's storage folder (${code}). ` +
    "Another program may be holding or changing the file. Nothing was run.";

  // Stored copies, and a lookup that takes a while
  static readonly CLOUDFLARED_STORED_COPY_CHANGED =
    "The cloudflared that Tunnelfy downloaded earlier no longer matches the checked file, so Tunnelfy will not run it.";
  static readonly CLOUDFLARED_COPY_UNREADABLE = (code: string) =>
    `Tunnelfy could not read the cloudflared it downloaded earlier (${code}), so it did not run it. The file was left in place.`;
  static readonly CLOUDFLARED_COPY_WOULD_NOT_RUN = (version: string, code: string) =>
    `cloudflared ${version}, which Tunnelfy downloaded earlier, would not run on this machine (${code}). The file was left in place.`;
  static readonly CLOUDFLARED_LOOKING = "Checking for cloudflared";

  // Withdrawn versions
  static readonly CLOUDFLARED_WITHDRAWN_DOWNLOADING = (old: string, version: string, percent: number) =>
    `cloudflared ${old} has been withdrawn, so Tunnelfy will not run it. Downloading ${version} — ${percent}%`;
  static readonly CLOUDFLARED_WITHDRAWN_FAILED = (old: string, version: string, reason: string) =>
    `cloudflared ${old} has been withdrawn, and Tunnelfy could not download ${version}: ${reason}. Nothing was run.`;

  // Replacing the downloaded copy
  static readonly CLOUDFLARED_UPDATING = (version: string, percent: number) =>
    `Updating cloudflared to ${version}. Running tunnels are not affected. — ${percent}%`;
  static readonly CLOUDFLARED_UPDATED = (version: string) =>
    `cloudflared was updated to ${version}. Tunnels started from now on use it.`;
  static readonly CLOUDFLARED_UPDATE_FAILED = (version: string, reason: string, old: string) =>
    `Could not update cloudflared to ${version}: ${reason}. Tunnelfy is still using ${old}.`;

  // What was found: status bar tooltip, and the answer to "Check for cloudflared"
  static readonly CLOUDFLARED_FOUND_OWN = (version: string, file: string) =>
    `Cloudflared ${version} is installed at ${file}`;
  static readonly CLOUDFLARED_FOUND_DOWNLOADED = (version: string) =>
    `Tunnelfy is using its downloaded cloudflared ${version}`;
  static readonly CLOUDFLARED_NOT_INSTALLED = "cloudflared is not installed. Click to set it up.";

  /** Why a download failed, as the withdrawal and update messages put it. */
  static readonly CLOUDFLARED_FAILURE_REASON = (failure: {
    kind: CloudflaredDownloadErrorKind;
    code?: string;
    status?: number;
  }): string => {
    const code = failure.code || "unknown error";
    switch (failure.kind) {
      case "mismatch":
        return "the download did not match the expected checksum";
      case "connection":
        return `the connection failed (${code})`;
      case "proxy":
        return "the proxy asked for a sign-in";
      case "status":
        return `the server answered ${failure.status ?? code}`;
      case "redirect":
        return "the server redirected to an address Tunnelfy does not accept";
      case "disk-full":
        return "the disk is full";
      case "storage":
        return "the storage folder cannot be written";
      case "cannot-run":
        return "this machine would not run the new file";
      case "store-failed":
        return `the new file could not be stored (${code})`;
      case "unreadable":
        return `the copy already there cannot be read (${code})`;
      default:
        return code;
    }
  };

  // Walkthrough Messages
  static readonly WALKTHROUGH_NOT_OPENED = "The Get Started page could not be opened.";

  // Input Messages
  static readonly ADDRESS_INPUT_PROMPT = 
    "Enter EITHER the full address to tunnel OR just the port number if using localhost (e.g., http://localhost:8080 -or- 8080 -or- http://127.0.0.1:3000).";
  static readonly ADDRESS_INPUT_VALIDATION_ERROR = 
    "Please enter a valid URL (e.g., http://localhost:8080) or a valid port number (65535)";

  // Token Messages
  static get TOKEN_COPIED(): string {
    return clearsAtClose()
      ? "Token copied to clipboard. It will be cleared in 30 seconds, or when this window closes."
      : "Token copied to clipboard. It will be cleared in 30 seconds if this window stays open.";
  }
  static get TOKEN_SECURITY_WARNING(): string {
    const cleared = clearsAtClose()
      ? "cleared after 30 seconds, or when this window closes"
      : "cleared after 30 seconds if this window stays open";
    return `The tunnel token will be copied to your clipboard and ${cleared}. Make sure to use it before then.`;
  }
  static readonly TOKEN_COPY_CANCELLED = "Token copy cancelled by user";

  // Error Messages
  static readonly ERROR_CREATE_PROFILE = (error: unknown) =>
    failed("Failed to create profile", error);
  static readonly ERROR_UPDATE_API_KEY = (error: unknown) =>
    failed("Failed to update API key", error);
  static readonly ERROR_DELETE_PROFILE = (error: unknown) =>
    failed("Failed to delete profile", error);
  static readonly ERROR_SET_ACTIVE_PROFILE = (error: unknown) =>
    failed("Failed to set active profile", error);
  static readonly ERROR_CREATE_TUNNEL = (error: unknown) =>
    failed("Failed to create tunnel", error);
  static readonly ERROR_DELETE_TUNNEL = (error: unknown) =>
    failed("Failed to delete tunnel", error);
  static readonly ERROR_START_TUNNEL = (error: unknown) =>
    failed("Failed to start tunnel", error);
  static readonly ERROR_STOP_TUNNEL = (error: unknown) =>
    failed("Failed to stop tunnel", error);
  static readonly ERROR_COPY_TOKEN = (error: unknown) =>
    failed("Failed to copy token", error);
  static readonly ERROR_COPY_URL = (error: unknown) =>
    failed("Failed to copy tunnel URL", error);
  static readonly ERROR_GENERATE_DOCKER_COMPOSE = (error: unknown) =>
    failed("Failed to generate Docker Compose file", error);
  static readonly ERROR_GENERATE_SYSTEM_SERVICE = (error: unknown) =>
    failed("Failed to generate system service file", error);
  static readonly ERROR_GENERATE_SERVICE = (error: unknown) =>
    failed("Failed to generate service file", error);
  static readonly ERROR_GENERIC = (error: unknown) =>
    failed("An error occurred", error);

  static readonly DOCKER_COMPOSE_GENERATED = (filePath: string) =>
    filePath === "New untitled files"
      ? "Docker Compose and environment files generated in new editors"
      : `Docker Compose and environment files generated at ${path.dirname(filePath)}`;

  static readonly SYSTEM_SERVICE_GENERATED = (result: {
    type: "workspace" | "untitled";
    servicePath?: string;
    envPath?: string;
  }) =>
    result.type === "untitled"
      ? "System service files have been created as untitled files in the editor."
      : `System service files have been created at:\n- ${result.servicePath}\n- ${result.envPath}`;

  static readonly SERVICE_GENERATED = (result: {
    type: "workspace" | "untitled";
    serviceType: "docker" | "system";
    servicePath?: string;
    envPath?: string;
  }) => {
    const serviceTypeLabel = result.serviceType === "docker" ? "Docker Compose" : "System service";
    return result.type === "untitled"
      ? `${serviceTypeLabel} files have been created as untitled files in the editor.`
      : `${serviceTypeLabel} files have been created at:\n- ${result.servicePath}\n- ${result.envPath}`;
  };

  // Helper methods for showing messages
  static async showInfo(message: string, ...items: string[]): Promise<string | undefined> {
    return await vscode.window.showInformationMessage(message, ...items);
  }

  static async showWarning(
    message: string,
    ...items: string[]
  ): Promise<string | undefined> {
    return await vscode.window.showWarningMessage(message, ...items);
  }

  /**
   * Never modal, and VS Code shows `detail` only in a modal dialog, so the advice goes into the
   * message itself.
   */
  static async showError(
    messageObj: { message: string; detail?: string } | string,
    ...items: string[]
  ): Promise<string | undefined> {
    const text =
      typeof messageObj === "string"
        ? messageObj
        : [messageObj.message, messageObj.detail].filter(Boolean).join(". ");
    return await vscode.window.showErrorMessage(text, ...items);
  }

  static async showModal(
    messageObj: { message: string; detail?: string } | string,
    ...items: string[]
  ): Promise<string | undefined> {
    if (typeof messageObj === "string") {
      return await vscode.window.showWarningMessage(
        messageObj,
        { modal: true },
        ...items,
      );
    }
    return await vscode.window.showWarningMessage(
      messageObj.message,
      { modal: true, detail: messageObj.detail },
      ...items,
    );
  }

  /** Explains a StopResult failure reason in user terms */
  static describeStopFailure(reason?: string): string {
    switch (reason) {
      case "identity-mismatch":
        return "The recorded process is no longer the tunnel Tunnelfy started, so it was not signalled.";
      case "identity-unverified":
        return "Tunnelfy could not confirm that the recorded process is still its tunnel, so it was not signalled.";
      case "still-running-after-kill":
        return "The tunnel process is still running after it was told to stop.";
      case "timeout":
        return "The tunnel did not stop in time.";
      default:
        return reason ? `Reason: ${reason}` : "Unknown reason.";
    }
  }

  // Helper to extract message string from message object or string
  private static getMessageString(
    messageObj: { message: string; detail?: string } | string,
  ): string {
    return typeof messageObj === "string" ? messageObj : messageObj.message;
  }
}
