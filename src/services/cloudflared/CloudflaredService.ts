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
import { CloudflaredDownloadError, errorCode, extractEntry, fetchToFile, HttpGet } from "./cloudflaredDownload";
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
  httpGet?: HttpGet;
  createReadStream?: (file: string) => NodeJS.ReadableStream;
  createWriteStream?: (file: string, options: { flags: string; mode: number }) => NodeJS.WritableStream;
  rename?: (from: string, to: string) => Promise<void>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DownloadOptions {
  signal?: AbortSignal;
  /** Bytes received of the bytes expected; once they are equal the file is being checked */
  onProgress?: (received: number, total: number) => void;
}

export interface DownloadedCopy {
  path: string;
  version: string;
}

const RELEASE_DOWNLOADS = "https://github.com/cloudflare/cloudflared/releases/download";

/** How long a user's own cloudflared has to report its version */
const OWN_VERSION_TIMEOUT_MS = 10_000;
/** Longer for a stored copy: security software may scan a new file before it first runs */
const STORED_VERSION_TIMEOUT_MS = 30_000;
/** The folder for downloaded copies inside Tunnelfy's storage */
const COPIES_FOLDER = "cloudflared";
/** Tries at putting a checked file in place, and at reading it back */
const TRIES = 3;
const RETRY_MS = 1000;
/** A temporary file this old was left by a window that closed or crashed */
const STALE_MS = 24 * 60 * 60 * 1000;

/** The temporary files of one download: one random name, with an ending for what each holds */
const TEMPORARY_BYTES = 16;
const TEMPORARY_ENDINGS = ["part", "program"];
const TEMPORARY_NAME = new RegExp(`^[0-9a-f]{${TEMPORARY_BYTES * 2}}\\.(?:${TEMPORARY_ENDINGS.join("|")})$`);

/** More links in one path than any system follows */
const MAX_LINKS = 64;
/** `C:\tools` or `\\server\share`: a folder that does not depend on the current drive or folder */
const WINDOWS_FOLDER = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/i;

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

/**
 * Every place a path leads through on the way to its file, each link and each folder included.
 * Rejects when the path cannot be followed to its end.
 */
async function placesOnTheWay(file: string): Promise<string[]> {
  const split = (part: string) => part.split(path.sep === "\\" ? /[\\/]/ : "/");
  const start = path.resolve(file);
  const places = [await fs.promises.realpath(start)];
  let at = path.parse(start).root;
  const ahead = split(start.slice(at.length));
  let links = 0;
  while (ahead.length > 0) {
    const name = ahead.shift();
    if (!name || name === ".") {
      continue;
    }
    // `at` holds no link, so its parent is the folder the system goes back to
    const place = name === ".." ? path.dirname(at) : path.join(at, name);
    places.push(place);
    if (!(await fs.promises.lstat(place)).isSymbolicLink()) {
      at = place;
      continue;
    }
    if (++links > MAX_LINKS) {
      throw Object.assign(new Error(`Too many links in ${file}`), { code: "ELOOP" });
    }
    // The same place by the system's own name for the folder: Windows has short names too
    places.push(path.join(await fs.promises.realpath(at), name));
    const target = await fs.promises.readlink(place);
    const root = path.isAbsolute(target) ? path.parse(target).root : "";
    if (root) {
      at = path.resolve(at, root);
    }
    ahead.unshift(...split(target.slice(root.length)));
  }
  return places;
}

export class CloudflaredService {
  /** Tunnelfy's global storage folder, for the messages that name it */
  readonly storageDir: string;
  /** The system the builds are chosen for */
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  private readonly logger: Pick<Logger, "info" | "warn">;
  private readonly env: NodeJS.ProcessEnv;
  private readonly knownFolders: string[];
  private readonly releases: CloudflaredRelease[];
  private readonly execFile: ExecFileFn;
  private readonly createReadStream: (file: string) => NodeJS.ReadableStream;
  private readonly createWriteStream: CloudflaredServiceOptions["createWriteStream"];
  private readonly httpGet: HttpGet | undefined;
  private readonly rename: (from: string, to: string) => Promise<void>;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly now: () => number;
  /** Aborted by dispose */
  private readonly lifetime = new AbortController();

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
    this.createWriteStream = options.createWriteStream;
    this.httpGet = options.httpGet;
    this.rename = options.rename ?? fs.promises.rename;
    this.wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  /** What a download would fetch here; undefined when the current release has no build for this system. */
  get offer(): { version: string; bytes: number } | undefined {
    const release = this.releases[0];
    const build = release?.builds[this.systemKey()];
    return build && { version: release.version, bytes: build.size };
  }

  /** True once `dispose` has been called: the window is closing and nothing may be started. */
  get disposed(): boolean {
    return this.lifetime.signal.aborted;
  }

  /** The user's own cloudflared, else a downloaded copy that has just been checked. */
  async find(): Promise<FindResult> {
    this.stopIfDisposed();
    const result = (await this.findOwn()) ?? (await this.findStored());
    this.stopIfDisposed();
    return result;
  }

  /**
   * Puts a checked copy of the current version in place and returns it. Nothing is unpacked, run
   * or renamed into place before its checksum matches. Rejects with a CloudflaredDownloadError.
   */
  async download({ signal, onProgress }: DownloadOptions = {}): Promise<DownloadedCopy> {
    const attempt = new AbortController();
    const abort = () => attempt.abort();
    const sources = [this.lifetime.signal, ...(signal ? [signal] : [])];
    for (const source of sources) {
      source.addEventListener("abort", abort);
    }
    if (sources.some((source) => source.aborted)) {
      abort();
    }
    try {
      return await this.downloadCurrent(attempt.signal, onProgress);
    } catch (error) {
      if (attempt.signal.aborted) {
        throw new CloudflaredDownloadError("cancelled", { cause: error });
      }
      if (error instanceof CloudflaredDownloadError) {
        throw error;
      }
      throw new CloudflaredDownloadError("other", { code: errorCode(error), cause: error });
    } finally {
      for (const source of sources) {
        source.removeEventListener("abort", abort);
      }
    }
  }

  /** Stops a download in progress; `find` and `download` reject from now on. */
  dispose(): void {
    this.lifetime.abort();
  }

  private async downloadCurrent(
    signal: AbortSignal,
    onProgress: DownloadOptions["onProgress"],
  ): Promise<DownloadedCopy> {
    const release = this.releases[0];
    const build = release?.builds[this.systemKey()];
    if (!build || release.withdrawn) {
      throw new CloudflaredDownloadError("other", { code: build ? "withdrawn version" : "no build" });
    }
    this.stopIfCancelled(signal);
    const file = this.storedFile(release.version);
    const copy = { path: file, version: release.version };

    // From the outside in: past a link, the next path would be somewhere else
    await this.removeLink(this.copiesFolder());
    await this.removeLink(path.dirname(file));
    await this.removeLink(file);
    const stored = await this.checkStored(file, build.programSha256);
    this.stopIfCancelled(signal);
    if (stored.state === "unreadable") {
      throw new CloudflaredDownloadError("unreadable", { code: stored.code });
    }
    if (stored.state === "match") {
      await this.checkRuns(file, signal);
      await this.removeOlder();
      this.stopIfCancelled(signal);
      return copy;
    }
    if (stored.state === "mismatch") {
      await this.discard(file);
    }

    const temporary = path.join(this.copiesFolder(), "tmp");
    await this.makeFolder(temporary);
    await this.removeStale(temporary);
    this.stopIfCancelled(signal);

    // New names for every attempt, so two windows never write one file
    const name = crypto.randomBytes(TEMPORARY_BYTES).toString("hex");
    const [part, unpacked] = TEMPORARY_ENDINGS.map((ending) => path.join(temporary, `${name}.${ending}`));
    try {
      const received = await fetchToFile(
        `${RELEASE_DOWNLOADS}/${release.version}/${build.asset}`,
        part,
        { size: build.size },
        {
          httpGet: this.httpGet,
          createWriteStream: this.createWriteStream,
          signal,
          onProgress: (bytes) => onProgress?.(bytes, build.size),
        },
      );
      this.stopIfCancelled(signal);
      // The archive must have matched before it is unpacked: unpacking sets no size limit
      if (received.size !== build.size || received.sha256 !== build.sha256) {
        throw new CloudflaredDownloadError("mismatch");
      }

      let program = { file: part, sha256: received.sha256 };
      if (build.asset.endsWith(".tgz")) {
        const entry = await extractEntry(part, "cloudflared", unpacked, {
          createReadStream: this.createReadStream,
          createWriteStream: this.createWriteStream,
        });
        program = { file: unpacked, sha256: entry.sha256 };
        this.stopIfCancelled(signal);
      }
      if (program.sha256 !== build.programSha256) {
        throw new CloudflaredDownloadError("mismatch");
      }

      await this.putInPlace(program.file, file, build.programSha256, signal);
      this.stopIfCancelled(signal);
      await this.confirmStored(file, build.programSha256, signal);
      await this.checkRuns(file, signal);
      this.logger.info(LogComponent.TUNNEL, `Downloaded and checked cloudflared ${release.version}`);
      await this.removeOlder();
      this.stopIfCancelled(signal);
      return copy;
    } finally {
      await this.removeQuietly(part);
      await this.removeQuietly(unpacked);
    }
  }

  private async putInPlace(program: string, file: string, sha256: string, signal: AbortSignal): Promise<void> {
    try {
      await fs.promises.chmod(program, 0o755);
    } catch (error) {
      throw new CloudflaredDownloadError("storage", { code: errorCode(error), cause: error });
    }
    for (let attempt = 1; ; attempt++) {
      await this.makeFolder(path.dirname(file));
      this.stopIfCancelled(signal);
      try {
        await this.rename(program, file);
        return;
      } catch (error) {
        // Another window may have finished first, and on Windows may be running its copy
        if ((await this.checkStored(file, sha256)).state === "match") {
          return;
        }
        this.warn(`Could not move the checked cloudflared to ${file} (${errorCode(error)}), try ${attempt}`);
        if (attempt === TRIES) {
          throw new CloudflaredDownloadError("store-failed", { code: errorCode(error), cause: error });
        }
      }
      await this.pause(RETRY_MS, signal);
    }
  }

  /** Reads back the file that was put in place. A lasting read error leaves it there. */
  private async confirmStored(file: string, sha256: string, signal: AbortSignal): Promise<void> {
    let unread = 0;
    let changed = 0;
    for (;;) {
      const stored = await this.checkStored(file, sha256);
      this.stopIfCancelled(signal);
      if (stored.state === "match") {
        return;
      }
      if (stored.state === "unreadable") {
        if (++unread === TRIES) {
          throw new CloudflaredDownloadError("unreadable", { code: stored.code });
        }
      } else if (++changed === TRIES) {
        if (stored.state === "mismatch") {
          await this.discard(file);
        }
        throw new CloudflaredDownloadError("store-failed", { code: "CHANGED" });
      }
      await this.pause(RETRY_MS, signal);
    }
  }

  /** The version check of a copy that has just matched. A copy that fails it is kept. */
  private async checkRuns(file: string, signal: AbortSignal): Promise<void> {
    this.stopIfCancelled(signal);
    const run = await this.runVersion(file, STORED_VERSION_TIMEOUT_MS);
    this.stopIfCancelled(signal);
    if (!run.ok) {
      this.warn(`The downloaded cloudflared at ${file} would not run (${run.code}); it was left in place`);
      throw new CloudflaredDownloadError("cannot-run", { code: run.code });
    }
  }

  /**
   * After a download: keeps the current copy and the first other one in the list that still
   * matches and is allowed, and removes the other listed ones. Only the program file and its then
   * empty folder go. What cannot be read or removed is left for a later time.
   */
  private async removeOlder(): Promise<void> {
    let kept = false;
    for (const release of this.releases.slice(1)) {
      const build = release.builds[this.systemKey()];
      if (!build) {
        continue;
      }
      const file = this.storedFile(release.version);
      const { state } = await this.checkStored(file, build.programSha256);
      // An unreadable copy is not known to be a bad one
      if (state === "absent" || state === "unreadable") {
        continue;
      }
      if (state === "match" && !release.withdrawn && !kept) {
        kept = true;
        continue;
      }
      try {
        await fs.promises.unlink(file);
        await fs.promises.rmdir(path.dirname(file));
      } catch (error) {
        // In use, or something else is in the folder
        this.logger.info(LogComponent.TUNNEL, `Left ${path.dirname(file)} for later (${errorCode(error)})`);
      }
    }
  }

  private stopIfDisposed(): void {
    this.stopIfCancelled(this.lifetime.signal);
  }

  private stopIfCancelled(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new CloudflaredDownloadError("cancelled");
    }
  }

  /** Waits, but not past a cancel. */
  private async pause(ms: number, signal: AbortSignal): Promise<void> {
    this.stopIfCancelled(signal);
    let abort = () => {};
    await Promise.race([
      this.wait(ms),
      new Promise<void>((resolve) => {
        abort = resolve;
        signal.addEventListener("abort", abort);
      }),
    ]);
    signal.removeEventListener("abort", abort);
    this.stopIfCancelled(signal);
  }

  /** Removes a link at a path of ours, never what it points to. */
  private async removeLink(file: string): Promise<void> {
    let isLink: boolean;
    try {
      isLink = (await fs.promises.lstat(file)).isSymbolicLink();
    } catch {
      // Nothing there, or nothing that can be seen: what is done next reports that
      return;
    }
    if (!isLink) {
      return;
    }
    try {
      await fs.promises.unlink(file);
      this.warn(`Removed a link found at ${file}`);
    } catch (error) {
      throw new CloudflaredDownloadError("storage", { code: errorCode(error), cause: error });
    }
  }

  /** Makes a folder in the one for copies that only its owner can read, in place of any link there. */
  private async makeFolder(folder: string): Promise<void> {
    await this.removeLink(this.copiesFolder());
    await this.removeLink(folder);
    try {
      await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new CloudflaredDownloadError("storage", { code: errorCode(error), cause: error });
    }
  }

  /** Removes temporary files that an earlier download left behind, and nothing else in the folder. */
  private async removeStale(temporary: string): Promise<void> {
    let names: string[];
    try {
      names = await fs.promises.readdir(temporary);
    } catch (error) {
      this.warn(`Could not look for old temporary files in ${temporary} (${errorCode(error)})`);
      return;
    }
    for (const name of names.filter((entry) => TEMPORARY_NAME.test(entry))) {
      const file = path.join(temporary, name);
      try {
        if (this.now() - (await fs.promises.lstat(file)).mtimeMs > STALE_MS) {
          await fs.promises.unlink(file);
        }
      } catch (error) {
        // Another window may have removed it first
        this.warn(`Could not remove the old temporary file ${file} (${errorCode(error)})`);
      }
    }
  }

  /** Removes a temporary file of this attempt, if it is still there. */
  private async removeQuietly(file: string): Promise<void> {
    try {
      await fs.promises.unlink(file);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        this.warn(`Could not remove ${file} (${errorCode(error)}); a later download will`);
      }
    }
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
        this.stopIfDisposed();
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

  private copiesFolder(): string {
    return path.join(this.storageDir, COPIES_FOLDER);
  }

  /** Where the copy of a listed version belongs. */
  private storedFile(version: string): string {
    return path.join(this.copiesFolder(), version, this.fileName());
  }

  /** Hashes the regular file at a stored copy's path and compares it with the list. */
  private async checkStored(file: string, sha256: string): Promise<StoredCopy> {
    try {
      // A link for either folder would let the copy, and its removal, be somewhere else
      for (const folder of [this.copiesFolder(), path.dirname(file)]) {
        if ((await fs.promises.lstat(folder)).isSymbolicLink()) {
          return { state: "absent" };
        }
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

  /** The absolute folders of `PATH`: any other entry depends on the current folder or drive. */
  private pathFolders(): string[] {
    const windows = this.platform === "win32";
    // Windows names it `Path`, and only the real process.env ignores letter case
    const value = this.env.PATH ?? (windows ? this.env.Path : undefined) ?? "";
    return value
      .split(windows ? ";" : ":")
      .map((entry) => (windows ? entry.replace(/^"(.*)"$/, "$1") : entry))
      .filter((entry) => (windows ? WINDOWS_FOLDER.test(entry) : path.isAbsolute(entry)));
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
      this.stopIfDisposed();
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
   * True when nothing may be run from here unchecked: the file, or any link or folder on the way to
   * it, is inside Tunnelfy's storage. A file that cannot be resolved is treated the same way.
   */
  private async leadsIntoStorage(candidate: string): Promise<boolean> {
    let places: string[];
    let storage: string[];
    try {
      places = await placesOnTheWay(candidate);
    } catch (error) {
      this.warn(`Skipping ${candidate}: it could not be resolved (${errorCode(error)})`);
      return true;
    }
    try {
      storage = [path.resolve(this.storageDir), await fs.promises.realpath(this.storageDir)];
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
      places = places.map((place) => place.toLowerCase());
      storage = storage.map((place) => place.toLowerCase());
    }
    return places.some((place) =>
      storage.some(
        (root) => place === root || place.startsWith(root.endsWith(path.sep) ? root : root + path.sep),
      ),
    );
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
