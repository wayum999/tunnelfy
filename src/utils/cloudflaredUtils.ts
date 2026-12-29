/**
 * The dialogs, progress and retries around cloudflared. What may be run, and everything to do with
 * finding, downloading and checking it, is CloudflaredService's.
 */
import * as vscode from "vscode";
import { CloudflaredDownloadError, errorCode, UNKNOWN_CODE } from "../services/cloudflared/cloudflaredDownload";
import type { CloudflaredService, FindResult, PassedOver } from "../services/cloudflared/CloudflaredService";
import { CloudflaredNotFoundError } from "../services/cloudflared/TunnelManager";
import { Logger, LogComponent } from "./logger";
import { Messages } from "./messages";

/** A lookup still running after this long is shown to the user */
const SLOW_LOOKUP_MS = 2000;

const CHECK_COMMAND = "tunnelfy.showCloudflaredInstallInstructions";

/** A cloudflared that may be run now */
interface Usable {
  path: string;
  version: string;
  source: "path" | "folder" | "download";
}

const describe = ({ source, version, path }: Usable): string =>
  source === "download"
    ? Messages.CLOUDFLARED_FOUND_DOWNLOADED(version)
    : Messages.CLOUDFLARED_FOUND_OWN(version, path);

/** One action's way to a cloudflared, from its lookup to the last answer it waits for */
interface Action {
  /** When it last set to work, counted over the window: only the latest one sets the status bar */
  turn: number;
  outcome: Promise<Usable | undefined>;
}

/** One window's dialogs over one service */
class CloudflaredUi {
  /**
   * The action whose lookup, dialog or download is open: whoever asks meanwhile joins it, for one
   * dialog, one download and one outcome. It is empty while an action only waits for the answer to
   * a failure message.
   */
  private working: Action | undefined;
  private turns = 0;
  private unreadableWarned = false;
  /** The one replacement of an older copy that a window tries, however it ends */
  private replacement: Promise<void> | undefined;

  constructor(
    private readonly service: CloudflaredService,
    private readonly statusBarItem: vscode.StatusBarItem,
  ) {}

  /** The cloudflared to use, or undefined once there is none and the user knows why. */
  async obtain(logger: Logger): Promise<Usable | undefined> {
    const usable = await (this.working ?? this.begin(logger)).outcome;
    // The last thing before a path goes out: nothing is handed to a window that is closing
    return this.service.disposed ? undefined : usable;
  }

  private begin(logger: Logger): Action {
    const action: Action = {
      turn: 0,
      // Begun a moment later, so that the action is in its place before anything looks at it
      outcome: Promise.resolve()
        .then(() => this.resolve(logger, action))
        .finally(() => this.stepAside(action)),
    };
    this.setToWork(action);
    return action;
  }

  private setToWork(action: Action): void {
    action.turn = ++this.turns;
    this.working = action;
  }

  private stepAside(action: Action): void {
    if (this.working === action) {
      this.working = undefined;
    }
  }

  private async resolve(logger: Logger, action: Action): Promise<Usable | undefined> {
    try {
      const usable = await this.lookUpAndOffer(logger, action);
      this.showOutcome(action, usable);
      return usable;
    } catch (error) {
      // A disposed service rejects: the window is closing and there is nobody to tell
      if (this.service.disposed) {
        return undefined;
      }
      throw error;
    }
  }

  private async lookUpAndOffer(logger: Logger, action: Action): Promise<Usable | undefined> {
    for (;;) {
      const result = await this.lookUp();
      if (result.kind === "found") {
        return this.useFound(logger, result);
      }
      this.reportDiscarded(result);
      switch (result.kind) {
        case "unusable": {
          const next = await this.afterFailure(action, this.reportUnusable(result));
          if (next === "again") {
            continue;
          }
          return next?.outcome;
        }
        case "withdrawn":
          logger.warn(LogComponent.EXTENSION, `cloudflared ${result.version} has been withdrawn`);
          this.reportPassedOver(result.passedOver);
          return this.replaceWithdrawn(logger, action, result.version);
        case "missing":
          this.reportPassedOver(result.passedOver);
          return this.offerDownload(logger, action);
      }
    }
  }

  /** Takes what a lookup found: says what there is to say about it, and replaces an older copy. */
  private useFound(logger: Logger, result: Extract<FindResult, { kind: "found" }>): Usable {
    this.reportDiscarded(result);
    if (result.unreadable) {
      this.warnUnreadableOnce(result.unreadable.code);
    }
    // Only a downloaded copy can be outdated, and it is used while the current one arrives
    if (result.outdated) {
      this.replaceInBackground(logger, result.version);
    }
    logger.debug(LogComponent.EXTENSION, `Using cloudflared ${result.version} at ${result.path}`);
    return { path: result.path, version: result.version, source: result.source };
  }

  private reportDiscarded(result: FindResult): void {
    if (result.discarded) {
      void vscode.window.showWarningMessage(Messages.CLOUDFLARED_STORED_COPY_CHANGED);
    }
  }

  /** One fresh lookup, with a progress notification once it is slow. */
  private async lookUp(): Promise<FindResult> {
    const finding = this.service.find();
    const settled = finding.then(
      () => undefined,
      () => undefined,
    );
    const slow = setTimeout(() => {
      void vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: Messages.CLOUDFLARED_LOOKING },
        () => settled,
      );
    }, SLOW_LOOKUP_MS);
    try {
      return await finding;
    } finally {
      clearTimeout(slow);
    }
  }

  private warnUnreadableOnce(code: string): void {
    if (!this.unreadableWarned) {
      this.unreadableWarned = true;
      void vscode.window.showWarningMessage(Messages.CLOUDFLARED_COPY_UNREADABLE(code));
    }
  }

  /** Says why an older copy was not used, before a download is offered or started. */
  private reportPassedOver(passedOver: PassedOver | undefined): void {
    if (passedOver?.reason === "unreadable") {
      this.warnUnreadableOnce(passedOver.code);
    } else if (passedOver) {
      void vscode.window.showWarningMessage(
        Messages.CLOUDFLARED_COPY_WOULD_NOT_RUN(passedOver.version, passedOver.code),
      );
    }
  }

  /** The current version's copy is there but no use. Answers with the button pressed. */
  private reportUnusable(
    result: Extract<FindResult, { kind: "unusable" }>,
  ): Thenable<string | undefined> {
    const buttons = [Messages.CLOUDFLARED_RETRY_ACTION, Messages.CLOUDFLARED_INSTALL_ACTION];
    if (result.reason === "unreadable") {
      // It is why the action ends, so it is said every time, and as an error, which stays on screen
      this.unreadableWarned = true;
      return vscode.window.showErrorMessage(
        Messages.CLOUDFLARED_COPY_UNREADABLE(result.code),
        ...buttons,
      );
    }
    return vscode.window.showErrorMessage(
      Messages.CLOUDFLARED_ERROR_CANNOT_RUN(result.version, result.code),
      ...buttons,
    );
  }

  private async offerDownload(logger: Logger, action: Action): Promise<Usable | undefined> {
    const offer = this.service.offer;
    if (!offer) {
      const system = Messages.CLOUDFLARED_SYSTEM_NAME(this.service.platform, this.service.arch);
      const { message, detail } = Messages.CLOUDFLARED_NO_BUILD(system);
      const choice = await vscode.window.showWarningMessage(
        message,
        { modal: true, detail },
        Messages.CLOUDFLARED_INSTALL_ACTION,
      );
      if (choice === Messages.CLOUDFLARED_INSTALL_ACTION) {
        await this.openInstructions();
      }
      return undefined;
    }

    const { message, detail } = Messages.CLOUDFLARED_OFFER(offer.version, offer.bytes);
    const choice = await vscode.window.showWarningMessage(
      message,
      { modal: true, detail },
      Messages.CLOUDFLARED_DOWNLOAD_ACTION,
      Messages.CLOUDFLARED_INSTALL_ACTION,
    );
    if (choice === Messages.CLOUDFLARED_INSTALL_ACTION) {
      await this.openInstructions();
    }
    // Only Download starts a request: Cancel and a closed dialog answer with nothing
    if (choice !== Messages.CLOUDFLARED_DOWNLOAD_ACTION) {
      return undefined;
    }
    return this.download(logger, action, offer.version);
  }

  /**
   * The only copy is one that must not be run. The user chose the download when they got it, so the
   * current version is fetched without asking again, before the action goes on.
   */
  private async replaceWithdrawn(
    logger: Logger,
    action: Action,
    old: string,
  ): Promise<Usable | undefined> {
    const offer = this.service.offer;
    // Without a build for this system there is nothing to fetch, which the offer says
    return offer
      ? this.download(logger, action, offer.version, old)
      : this.offerDownload(logger, action);
  }

  /** Fetches the current version while the older copy stays in use. Never tried twice. */
  private replaceInBackground(logger: Logger, old: string): void {
    const offer = this.service.offer;
    if (!this.replacement && offer) {
      this.replacement = this.replace(logger, offer.version, old);
    }
  }

  private async replace(logger: Logger, version: string, old: string): Promise<void> {
    try {
      const copy = await this.downloadWithProgress((percent) =>
        Messages.CLOUDFLARED_UPDATING(version, percent),
      );
      if (!copy || this.service.disposed) {
        return;
      }
      this.showStatus({ ...copy, source: "download" });
      void vscode.window.showInformationMessage(Messages.CLOUDFLARED_UPDATED(copy.version));
    } catch (error) {
      const failure = asDownloadError(error);
      if (failure.kind === "cancelled") {
        return;
      }
      logFailure(logger, failure);
      const reason = Messages.CLOUDFLARED_FAILURE_REASON(failure);
      void vscode.window.showWarningMessage(Messages.CLOUDFLARED_UPDATE_FAILED(version, reason, old));
    }
  }

  /**
   * Downloads the current version before the action goes on, for as long as the user asks to try
   * again and no cloudflared has turned up meanwhile. `withdrawn` is the version it replaces, when
   * that is why it is fetched.
   */
  private async download(
    logger: Logger,
    action: Action,
    version: string,
    withdrawn?: string,
  ): Promise<Usable | undefined> {
    for (;;) {
      // Never two downloads at once: one that replaces an older copy is waited for first, and
      // what it stored is not fetched again
      await this.replacement;
      try {
        const copy = await this.downloadWithProgress((percent) =>
          withdrawn
            ? Messages.CLOUDFLARED_WITHDRAWN_DOWNLOADING(withdrawn, version, percent)
            : Messages.CLOUDFLARED_DOWNLOADING(version, percent),
        );
        if (!copy) {
          return undefined;
        }
        void vscode.window.showInformationMessage(Messages.CLOUDFLARED_DOWNLOADED(copy.version));
        return { ...copy, source: "download" };
      } catch (error) {
        const failure = asDownloadError(error);
        if (failure.kind === "cancelled") {
          return undefined;
        }
        logFailure(logger, failure);
        const next = await this.afterFailure(
          action,
          withdrawn
            ? this.reportWithdrawnFailure(failure, withdrawn, version)
            : this.reportFailure(failure, version),
        );
        if (next !== "again") {
          return next?.outcome;
        }
      }
      // Reached only after Try Again. cloudflared may have turned up while the message was open,
      // so it is looked for once, outside the try: a failed lookup is not a failed download
      await this.replacement;
      const result = await this.lookUp();
      if (result.kind === "found") {
        return this.useFound(logger, result);
      }
    }
  }

  /** One download behind a notification with Cancel. Undefined when the user cancelled it. */
  private async downloadWithProgress(
    downloading: (percent: number) => string,
  ): Promise<{ path: string; version: string } | undefined> {
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, cancellable: true },
      async (progress, token) => {
        const controller = new AbortController();
        const subscription = token.onCancellationRequested(() => controller.abort());
        let shown: string | undefined;
        const show = (message: string) => {
          if (message !== shown) {
            shown = message;
            progress.report({ message });
          }
        };
        show(downloading(0));
        try {
          const copy = await this.service.download({
            signal: controller.signal,
            onProgress: (received, total) =>
              show(
                received < total
                  ? downloading(Math.floor((received / total) * 100))
                  : Messages.CLOUDFLARED_CHECKING_FILE,
              ),
          });
          // A cancel that came too late for the service still hands nothing out
          return token.isCancellationRequested ? undefined : copy;
        } finally {
          subscription.dispose();
        }
      },
    );
  }

  /** Says why a download failed. Answers with the button pressed. */
  private reportFailure(
    failure: CloudflaredDownloadError,
    version: string,
  ): Thenable<string | undefined> {
    const retry = Messages.CLOUDFLARED_RETRY_ACTION;
    const instructions = Messages.CLOUDFLARED_INSTALL_ACTION;
    const error = (message: string, ...buttons: string[]) =>
      vscode.window.showErrorMessage(message, ...buttons);
    const code = failure.code ?? UNKNOWN_CODE;
    switch (failure.kind) {
      case "mismatch":
        return error(Messages.CLOUDFLARED_ERROR_MISMATCH, retry, instructions);
      case "connection":
        return error(Messages.CLOUDFLARED_ERROR_CONNECTION(code), retry, instructions);
      case "proxy":
        return error(Messages.CLOUDFLARED_ERROR_PROXY, retry, instructions);
      case "status":
        return error(Messages.CLOUDFLARED_ERROR_STATUS(failure.status ?? 0), retry, instructions);
      case "redirect":
        // Trying again would be sent the same way
        return error(Messages.CLOUDFLARED_ERROR_REDIRECT, instructions);
      case "disk-full":
        return error(Messages.CLOUDFLARED_ERROR_DISK_FULL, retry, instructions);
      case "storage":
        return error(
          Messages.CLOUDFLARED_ERROR_STORAGE(this.service.storageDir, code),
          retry,
          instructions,
        );
      case "cannot-run":
        return error(Messages.CLOUDFLARED_ERROR_CANNOT_RUN(version, code), retry, instructions);
      case "store-failed":
        return error(Messages.CLOUDFLARED_ERROR_STORE_FAILED(code), retry, instructions);
      case "unreadable":
        this.unreadableWarned = true;
        return error(Messages.CLOUDFLARED_COPY_UNREADABLE(code), retry, instructions);
      default:
        return error(Messages.CLOUDFLARED_ERROR_OTHER(code), retry, instructions);
    }
  }

  private reportWithdrawnFailure(
    failure: CloudflaredDownloadError,
    old: string,
    version: string,
  ): Thenable<string | undefined> {
    const reason = Messages.CLOUDFLARED_FAILURE_REASON(failure);
    return vscode.window.showErrorMessage(
      Messages.CLOUDFLARED_WITHDRAWN_FAILED(old, version, reason),
      Messages.CLOUDFLARED_RETRY_ACTION,
      Messages.CLOUDFLARED_INSTALL_ACTION,
    );
  }

  /**
   * Waits for the answer to a failure message, which may never come. The status bar says at once
   * that there is no cloudflared to use, and the action steps aside, so that a later one looks for
   * itself. After Try Again it is "again" for this action to try once more, or the action that is
   * at work by then, whose outcome this one shares.
   */
  private async afterFailure(
    action: Action,
    answer: Thenable<string | undefined>,
  ): Promise<Action | "again" | undefined> {
    this.showOutcome(action, undefined);
    this.stepAside(action);
    const choice = await answer;
    if (choice === Messages.CLOUDFLARED_INSTALL_ACTION) {
      await this.openInstructions();
    }
    if (choice !== Messages.CLOUDFLARED_RETRY_ACTION) {
      return undefined;
    }
    if (this.working) {
      return this.working;
    }
    this.setToWork(action);
    return "again";
  }

  private async openInstructions(): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.parse(Messages.CLOUDFLARED_INSTALL_DOCS));
  }

  /** Sets the status bar, unless a later action has set to work: what that one found counts. */
  private showOutcome(action: Action, usable: Usable | undefined): void {
    if (action.turn === this.turns) {
      this.showStatus(usable);
    }
  }

  private showStatus(usable: Usable | undefined): void {
    this.statusBarItem.text = usable ? "$(cloud)" : "$(notebook-state-error)";
    this.statusBarItem.tooltip = usable ? describe(usable) : Messages.CLOUDFLARED_NOT_INSTALLED;
    this.statusBarItem.command = usable ? undefined : CHECK_COMMAND;
  }
}

function asDownloadError(error: unknown): CloudflaredDownloadError {
  return error instanceof CloudflaredDownloadError
    ? error
    : new CloudflaredDownloadError("other", { code: errorCode(error), cause: error });
}

/** Logs the kind and the code, and what the file system said where that is what failed. */
function logFailure(logger: Logger, failure: CloudflaredDownloadError): void {
  const text =
    failure.kind === "storage" && failure.cause instanceof Error ? `: ${failure.cause.message}` : "";
  logger.warn(LogComponent.EXTENSION, `${failure.message}${text}`);
}

let ui: CloudflaredUi | undefined;

/** Called once at activation. It looks for nothing and downloads nothing. */
export function initCloudflaredUi(
  service: CloudflaredService,
  statusBarItem: vscode.StatusBarItem,
): void {
  ui = new CloudflaredUi(service, statusBarItem);
}

function initialised(): CloudflaredUi {
  if (!ui) {
    throw new Error("The cloudflared dialogs were not initialised");
  }
  return ui;
}

/**
 * The early check of an action, before it asks for a tunnel's details: finds cloudflared, or offers
 * to download it. Never called at activation. With `tunnelfy.checkCloudflared` off it is skipped,
 * and the start itself asks through `requireCloudflared`; `force` is for the check command, which
 * also says which cloudflared was found.
 * @returns true if the action may go on
 */
export async function checkAndPromptCloudflared(
  logger: Logger,
  options: { force?: boolean } = {},
): Promise<boolean> {
  const checkEnabled = vscode.workspace
    .getConfiguration("tunnelfy")
    .get<boolean>("checkCloudflared", true);
  if (!checkEnabled && !options.force) {
    logger.debug(LogComponent.EXTENSION, "Cloudflared check disabled by configuration");
    return true;
  }
  const usable = await initialised().obtain(logger);
  if (usable && options.force) {
    void vscode.window.showInformationMessage(describe(usable));
  }
  return usable !== undefined;
}

/**
 * The path to run for a tunnel start, whatever the setting says.
 * @throws CloudflaredNotFoundError once the user has declined or has been told why there is none
 */
export async function requireCloudflared(logger: Logger): Promise<string> {
  const usable = await initialised().obtain(logger);
  if (!usable) {
    throw new CloudflaredNotFoundError();
  }
  return usable.path;
}
