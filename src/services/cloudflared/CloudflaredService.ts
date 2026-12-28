/**
 * The only code that decides which cloudflared may be run.
 *
 * The one rule: a path inside the storage folder leaves this service only after the file at that
 * path has just been hashed and matched the built-in list, and never for a withdrawn version.
 */
import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Logger, LogComponent } from "../../utils/logger";
import { errorCode } from "./cloudflaredDownload";
import type { ExecFileFn } from "./processIdentity";
import bundledList from "./cloudflaredReleases.json";

export interface CloudflaredBuild {
  asset: string;
  /** Bytes of the download */
  size: number;
  /** Of the download */
  sha256: string;
  /** Of the file that is run; differs from `sha256` only for an archive */
  programSha256: string;
}

export interface CloudflaredRelease {
  version: string;
  publishedAt: string;
  withdrawn?: boolean;
  builds: Partial<Record<string, CloudflaredBuild>>;
}

export interface PassedOver {
  reason: "unreadable" | "cannot-run";
  version: string;
  code: string;
}

export type FindResult =
  | {
      kind: "found";
      path: string;
      source: "path" | "folder" | "download";
      version: string;
      outdated: boolean;
      discarded: boolean;
      unreadable?: { version: string; code: string };
    }
  | {
      kind: "unusable";
      reason: "cannot-run" | "unreadable";
      version: string;
      code: string;
      discarded: boolean;
    }
  | { kind: "withdrawn"; version: string; discarded: boolean; passedOver?: PassedOver }
  | { kind: "missing"; build?: string; discarded: boolean; passedOver?: PassedOver };

export interface CloudflaredServiceOptions {
  /** Tunnelfy's global storage folder */
  storageDir: string;
  logger: Pick<Logger, "info" | "warn">;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  knownFolders?: string[];
  /** Newest pin first: entry 0 is the version this release downloads */
  releases?: CloudflaredRelease[];
  execFile?: ExecFileFn;
  createReadStream?: (file: string) => NodeJS.ReadableStream;
}

/** How long a user's own cloudflared has to report its version */
const OWN_VERSION_TIMEOUT_MS = 10_000;
/** Longer for a stored copy: security software may scan a new file before it first runs */
const STORED_VERSION_TIMEOUT_MS = 30_000;
/** The folder for downloaded copies inside Tunnelfy's storage */
const COPIES_FOLDER = "cloudflared";

/** What stands at a stored copy's path. A link or a folder there is not a copy. */
type StoredCopy =
  | { state: "absent" }
  | { state: "match" }
  | { state: "mismatch" }
  | { state: "unreadable"; code: string };

/** The folders Cloudflare's packages and the usual package managers install into. */
export function defaultKnownFolders(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  switch (platform) {
    case "linux":
      return [
        "/usr/local/bin",
        "/usr/bin",
        "/opt/cloudflared/bin",
        path.join(env.HOME || os.homedir(), ".local", "bin"),
        "/snap/bin",
      ];
    case "darwin":
      return ["/opt/homebrew/bin", "/usr/local/bin"];
    case "win32": {
      const programFiles = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]];
      return [...new Set(programFiles.filter((folder): folder is string => !!folder))].map((folder) =>
        path.join(folder, "cloudflared"),
      );
    }
    default:
      return [];
  }
}

export class CloudflaredService {
  private readonly storageDir: string;
  private readonly logger: Pick<Logger, "info" | "warn">;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly knownFolders: string[];
  private readonly releases: CloudflaredRelease[];
  private readonly execFile: ExecFileFn;
  private readonly createReadStream: (file: string) => NodeJS.ReadableStream;

  constructor(options: CloudflaredServiceOptions) {
    this.storageDir = options.storageDir;
    this.logger = options.logger;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.env = options.env ?? process.env;
    this.knownFolders = options.knownFolders ?? defaultKnownFolders(this.platform, this.env);
    this.releases = options.releases ?? bundledList.releases;
    this.execFile = options.execFile ?? (cp.execFile as unknown as ExecFileFn);
    this.createReadStream = options.createReadStream ?? fs.createReadStream;
  }

  /** The user's own cloudflared, else a downloaded copy that has just been checked. */
  async find(): Promise<FindResult> {
    return (await this.findOwn()) ?? this.findStored();
  }

  /**
   * Looks at the downloaded copies, newest pin first. Each is hashed here, immediately before it
   * is run or handed out; a withdrawn one is neither.
   */
  private async findStored(): Promise<FindResult> {
    let discarded = false;
    let withdrawn: string | undefined;
    let passedOver: PassedOver | undefined;
    let current: PassedOver | undefined;
    let unreadable: { version: string; code: string } | undefined;

    for (const [index, release] of this.releases.entries()) {
      const build = release.builds[this.systemKey()];
      if (!build) {
        continue;
      }
      const file = this.storedFile(release.version);
      const copy = await this.checkStored(file, build.programSha256);
      let problem: PassedOver;
      if (copy.state === "absent") {
        continue;
      } else if (copy.state === "mismatch") {
        await this.discard(file);
        discarded = true;
        continue;
      } else if (copy.state === "unreadable") {
        problem = { reason: "unreadable", version: release.version, code: copy.code };
        unreadable ??= { version: release.version, code: copy.code };
      } else if (release.withdrawn) {
        withdrawn ??= release.version;
        continue;
      } else {
        const run = await this.runVersion(file, STORED_VERSION_TIMEOUT_MS);
        if (run.ok) {
          return {
            kind: "found",
            path: file,
            source: "download",
            version: release.version,
            outdated: index !== 0,
            discarded,
            ...(unreadable && { unreadable }),
          };
        }
        problem = { reason: "cannot-run", version: release.version, code: run.code };
      }
      const what = problem.reason === "unreadable" ? "could not be read" : "would not run";
      this.warn(`The downloaded cloudflared at ${file} ${what} (${problem.code}); it was left in place`);
      passedOver ??= problem;
      if (index === 0) {
        current = problem;
      }
    }

    // A copy of the current version that is there but no use: downloading it again would not help
    if (current) {
      return { kind: "unusable", ...current, discarded };
    }
    if (withdrawn) {
      return { kind: "withdrawn", version: withdrawn, discarded, ...(passedOver && { passedOver }) };
    }
    const build = this.buildKey();
    return { kind: "missing", ...(build && { build }), discarded, ...(passedOver && { passedOver }) };
  }

  /** Where the copy of a listed version belongs. */
  private storedFile(version: string): string {
    return path.join(this.storageDir, COPIES_FOLDER, version, this.fileName());
  }

  /** Hashes the regular file at a stored copy's path and compares it with the list. */
  private async checkStored(file: string, sha256: string): Promise<StoredCopy> {
    try {
      // A linked version folder would let the copy, and its removal, be somewhere else
      if ((await fs.promises.lstat(path.dirname(file))).isSymbolicLink()) {
        return { state: "absent" };
      }
      if (!(await fs.promises.lstat(file)).isFile()) {
        return { state: "absent" };
      }
      return { state: (await this.hashFile(file)) === sha256 ? "match" : "mismatch" };
    } catch (error) {
      const code = errorCode(error);
      return code === "ENOENT" || code === "ENOTDIR" ? { state: "absent" } : { state: "unreadable", code };
    }
  }

  private hashFile(file: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const stream = this.createReadStream(file);
      stream.on("error", reject);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }

  /** Removes a stored copy that no longer matches. One that stays is still never run. */
  private async discard(file: string): Promise<void> {
    try {
      await fs.promises.unlink(file);
      this.warn(`Deleted ${file}: it no longer matched the checked file`);
    } catch (error) {
      this.warn(`${file} no longer matches the checked file and could not be deleted (${errorCode(error)})`);
    }
  }

  private fileName(): string {
    return this.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  }

  private systemKey(): string {
    return `${this.platform}-${this.arch}`;
  }

  /** This system's key in the built-in list, when the current release has a file for it. */
  private buildKey(): string | undefined {
    const key = this.systemKey();
    return this.releases[0]?.builds[key] ? key : undefined;
  }

  /** The absolute folders of `PATH`: an empty or relative entry would mean the current folder. */
  private pathFolders(): string[] {
    const windows = this.platform === "win32";
    // Windows names it `Path`, and only the real process.env ignores letter case
    const value = this.env.PATH ?? (windows ? this.env.Path : undefined) ?? "";
    return value
      .split(windows ? ";" : ":")
      .map((entry) => (windows ? entry.replace(/^"(.*)"$/, "$1") : entry))
      .filter((entry) => path.isAbsolute(entry));
  }

  private async findOwn(): Promise<FindResult | undefined> {
    const onPath = this.pathFolders().map((folder) => ({ folder, source: "path" as const }));
    const known = this.knownFolders
      .filter((folder) => path.isAbsolute(folder))
      .map((folder) => ({ folder, source: "folder" as const }));
    const tried = new Set<string>();

    for (const { folder, source } of [...onPath, ...known]) {
      const candidate = path.join(folder, this.fileName());
      if (tried.has(candidate)) {
        continue;
      }
      tried.add(candidate);
      if (!(await this.isProgram(candidate)) || (await this.leadsIntoStorage(candidate))) {
        continue;
      }
      // Run as it was found, never resolved: /snap/bin/cloudflared resolves to another program
      const run = await this.runVersion(candidate, OWN_VERSION_TIMEOUT_MS);
      const version = run.ok ? reportedVersion(run.output) : undefined;
      if (!version) {
        const why = run.ok ? "it printed nothing" : run.code;
        this.warn(`Skipping ${candidate}: it did not report its version (${why})`);
        continue;
      }
      return { kind: "found", path: candidate, source, version, outdated: false, discarded: false };
    }
    return undefined;
  }

  /** A regular file once links are followed, and executable where the system says so. */
  private async isProgram(file: string): Promise<boolean> {
    try {
      if (!(await fs.promises.stat(file)).isFile()) {
        return false;
      }
      if (this.platform !== "win32") {
        await fs.promises.access(file, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * True when the file is really inside Tunnelfy's storage, where nothing may be run unchecked.
   * A file that cannot be resolved is treated the same way.
   */
  private async leadsIntoStorage(candidate: string): Promise<boolean> {
    let file: string;
    let storage: string;
    try {
      file = await fs.promises.realpath(candidate);
    } catch (error) {
      this.warn(`Skipping ${candidate}: it could not be resolved (${errorCode(error)})`);
      return true;
    }
    try {
      storage = await fs.promises.realpath(this.storageDir);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        // There is no storage folder, so nothing is inside it
        return false;
      }
      this.warn(`Skipping ${candidate}: the storage folder could not be resolved (${code})`);
      return true;
    }
    if (this.platform === "darwin" || this.platform === "win32") {
      file = file.toLowerCase();
      storage = storage.toLowerCase();
    }
    return file === storage || file.startsWith(storage.endsWith(path.sep) ? storage : storage + path.sep);
  }

  /** Runs `<file> --version` without a shell. Never throws. */
  private runVersion(
    file: string,
    timeoutMs: number,
  ): Promise<{ ok: true; output: string } | { ok: false; code: string }> {
    return new Promise((resolve) => {
      try {
        this.execFile(
          file,
          ["--version"],
          { timeout: timeoutMs, killSignal: "SIGKILL", shell: false, windowsHide: true },
          (error, stdout) => {
            resolve(
              error
                ? { ok: false, code: versionCheckCode(error) }
                : { ok: true, output: String(stdout ?? "") },
            );
          },
        );
      } catch (error) {
        resolve({ ok: false, code: errorCode(error) });
      }
    });
  }

  private warn(message: string): void {
    this.logger.warn(LogComponent.TUNNEL, message);
  }
}

/** Why a version check failed, in the words a message shows. */
function versionCheckCode(error: cp.ExecFileException): string {
  const code: unknown = error.code;
  // A string code is the system's own (EACCES, ENOEXEC) or Node's
  if (typeof code === "string" && code) {
    return code;
  }
  if (error.killed) {
    return "timed out";
  }
  if (error.signal) {
    return error.signal;
  }
  return typeof code === "number" ? `exit ${code}` : errorCode(error);
}

/** The version in `cloudflared version 2026.1.0 (built …)`, else the first line printed. */
function reportedVersion(output: string): string | undefined {
  const match = output.match(/\bversion\s+(\S+)/i);
  return match?.[1] ?? (output.trim().split("\n")[0].trim() || undefined);
}
