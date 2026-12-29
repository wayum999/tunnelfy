/**
 * Clears a copied token with the system's own clipboard tools, for the moment a window closes:
 * VS Code has disconnected the extension from its API by then, so `vscode.env.clipboard` does
 * nothing there. Nothing here may use the API. A token reaches a tool only through stdin.
 */

import * as cp from "child_process";
import * as path from "path";

/** How long a shutdown waits for the tools; VS Code itself allows 5 seconds */
export const CLOSE_WAIT_MS = 4000;
/**
 * How long one tool may run; longer than the wait, for a slow start that outlives the wait. On
 * Windows the limit ends cmd.exe only, and PowerShell goes on until it is done.
 */
export const TOOL_TIMEOUT_MS = 10000;

const PBPASTE = "/usr/bin/pbpaste";
const PBCOPY = "/usr/bin/pbcopy";

/** Takes the tokens from stdin, one on each line; a clipboard holding something else stays */
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$tokens = @($input)",
  "$held = Get-Clipboard -Raw",
  "if ($held -and ($tokens -ccontains $held)) { Set-Clipboard -Value $null }",
].join("; ");

/** What the window is, as read while the extension is still connected to the API */
export interface ClipboardWindow {
  platform: NodeJS.Platform;
  /** Set when the extension runs on another computer than the clipboard's */
  remoteName: string | undefined;
  /** False in a browser, whose clipboard the tools cannot reach */
  desktop: boolean;
  /** The Windows folder */
  systemRoot?: string;
}

type Clear = (tokens: readonly string[]) => Promise<void>;

/** How this window clears its clipboard at close; undefined where it cannot */
let clear: Clear | undefined;

/** Starts one tool, writes `input` to it and resolves with what it printed */
function run(file: string, args: string[], input: string, name: string = path.basename(file)): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(file, args, {
      stdio: ["pipe", "pipe", "ignore"],
      timeout: TOOL_TIMEOUT_MS,
      windowsHide: true,
      shell: false,
    });
    const output: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
    // A tool that ended early breaks the pipe; its exit says what happened
    child.stdin?.on("error", () => undefined);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(output).toString("utf8"));
      } else {
        reject(new Error(`${name} ended with ${signal ?? `code ${code}`}`));
      }
    });
    child.stdin?.end(input);
  });
}

async function clearOnMac(tokens: readonly string[]): Promise<void> {
  if (tokens.includes(await run(PBPASTE, [], ""))) {
    await run(PBCOPY, [], "");
  }
}

/**
 * PowerShell is started through cmd.exe. A process that Node starts ends with the extension host,
 * however far it has got, but what that process starts goes on: so a PowerShell that is slower
 * than VS Code waits still does its work. `detached` is no way to get that, because PowerShell
 * then exits with code 0 without running anything. The Windows folder holds no space, so cmd.exe
 * takes the path and the script as they are.
 */
function clearOnWindows(systemRoot: string): Clear {
  const cmd = path.win32.join(systemRoot, "System32", "cmd.exe");
  const powershell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = ["/d", "/c", powershell, "-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_SCRIPT];
  return async (tokens) => {
    await run(cmd, args, tokens.join("\n"), "powershell.exe");
  };
}

/** Says what kind of window this is. Only a local desktop window on macOS or Windows can clear. */
export function setUpClearAtClose({ platform, remoteName, desktop, systemRoot }: ClipboardWindow): void {
  clear = undefined;
  if (remoteName || !desktop) {
    return;
  }
  if (platform === "darwin") {
    clear = clearOnMac;
  } else if (platform === "win32" && systemRoot) {
    clear = clearOnWindows(systemRoot);
  }
}

/** True where a copied token is also cleared when the window closes */
export function clearsAtClose(): boolean {
  return clear !== undefined;
}

/**
 * Empties the system clipboard if it holds one of the tokens. With no tokens, or where this window
 * cannot clear, no program is started. Never rejects, and resolves within CLOSE_WAIT_MS.
 */
export function clearSystemClipboard(tokens: readonly string[], warn: (reason: string) => void): Promise<void> {
  if (!clear || tokens.length === 0) {
    return Promise.resolve();
  }
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      warn(`no answer within ${CLOSE_WAIT_MS} ms`);
      resolve();
    }, CLOSE_WAIT_MS);
  });
  const cleared = clear(tokens).catch((error: unknown) => {
    warn(error instanceof Error ? error.message : String(error));
  });
  return Promise.race([cleared, bound]).finally(() => clearTimeout(timer));
}
