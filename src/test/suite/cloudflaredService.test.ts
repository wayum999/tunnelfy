import * as assert from "assert";
import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { PassThrough, Writable } from "stream";
import * as zlib from "zlib";
import {
  CloudflaredDownloadError,
  CloudflaredDownloadErrorKind,
  HttpGet,
  HttpResponse,
} from "../../services/cloudflared/cloudflaredDownload";
import {
  CloudflaredRelease,
  CloudflaredService,
  CloudflaredServiceOptions,
  defaultKnownFolders,
  FindResult,
} from "../../services/cloudflared/CloudflaredService";
import bundledList from "../../services/cloudflared/cloudflaredReleases.json";
import type { ExecFileFn } from "../../services/cloudflared/processIdentity";
import { createRecordingLogger, LoggedLine } from "./fakeProcess";

// Nothing here is ever executed: a fake execFile reads each "program" and answers for it. Every
// service gets its own PATH and known folders, so the machine's own cloudflared is never looked at.

const CURRENT = "2026.3.0";

/** A fake program prints what it holds as its version; one that holds `broken` fails. */
function fakeExecFile(calls: string[]): ExecFileFn {
  return (file, args, _options, callback) => {
    assert.deepStrictEqual(args, ["--version"]);
    calls.push(file);
    setImmediate(() => {
      const content = fs.readFileSync(file, "utf8");
      if (content.startsWith("broken")) {
        callback(Object.assign(new Error("failed"), { code: 1 }) as unknown as cp.ExecFileException, "", "");
      } else {
        callback(null, `cloudflared version ${content} (built for a test)\n`, "");
      }
    });
  };
}

let sandbox: string;
let storage: string;
let calls: string[];
let logged: LoggedLine[];

/** A folder inside the sandbox, made on demand. */
function folder(...parts: string[]): string {
  const dir = path.join(sandbox, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function write(file: string, content: string | Buffer, mode = 0o755): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  return file;
}

function link(target: string, at: string): string {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at);
  return at;
}

function service(options: Partial<CloudflaredServiceOptions> = {}): CloudflaredService {
  const recording = createRecordingLogger();
  logged = recording.lines;
  return new CloudflaredService({
    storageDir: storage,
    logger: recording.logger,
    platform: "linux",
    arch: "x64",
    env: { PATH: "" },
    knownFolders: [],
    releases: [
      {
        version: CURRENT,
        publishedAt: "2026-03-01T00:00:00Z",
        builds: {
          "linux-x64": { asset: "cloudflared-linux-amd64", size: 1, sha256: "0", programSha256: "0" },
        },
      },
    ],
    execFile: fakeExecFile(calls),
    ...options,
  });
}

const onPath = (...folders: string[]) => ({ env: { PATH: folders.join(":") } });

function assertFound(result: FindResult, file: string, source: "path" | "folder", version: string): void {
  assert.deepStrictEqual(result, {
    kind: "found",
    path: file,
    source,
    version,
    outdated: false,
    discarded: false,
  });
}

const MISSING: FindResult = { kind: "missing", build: "linux-x64", discarded: false };

/** Links and file modes as POSIX has them */
function needsPosix(context: Mocha.Context): void {
  if (process.platform === "win32") {
    context.skip();
  }
}

function makeSandbox(): void {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-service-")));
  storage = path.join(sandbox, "storage");
  calls = [];
}

function removeSandbox(): void {
  fs.rmSync(sandbox, { recursive: true, force: true });
}

suite("cloudflared service: the user's own cloudflared", () => {
  setup(function () {
    needsPosix(this);
    makeSandbox();
  });

  teardown(removeSandbox);

  test("takes the first on PATH, in order, and only then a known folder", async () => {
    const first = write(path.join(folder("a"), "cloudflared"), "1.0.0");
    const second = write(path.join(folder("b"), "cloudflared"), "2.0.0");
    const known = write(path.join(folder("known"), "cloudflared"), "3.0.0");
    const knownFolders = [path.dirname(known)];

    assertFound(
      await service({ ...onPath(path.dirname(first), path.dirname(second)), knownFolders }).find(),
      first,
      "path",
      "1.0.0",
    );
    assertFound(
      await service({ ...onPath(path.dirname(second), path.dirname(first)), knownFolders }).find(),
      second,
      "path",
      "2.0.0",
    );
    assertFound(await service({ knownFolders }).find(), known, "folder", "3.0.0");
    assert.deepStrictEqual(calls, [first, second, known]);
  });

  // The other tests give their own PATH and folders; the next two leave both to the service
  test("searches the process's PATH when none is given", async () => {
    const own = write(path.join(folder("a"), "cloudflared"), "1.0.0");
    const before = process.env.PATH;
    process.env.PATH = path.dirname(own);
    try {
      const result = await service({ env: undefined, knownFolders: undefined }).find();

      assertFound(result, own, "path", "1.0.0");
    } finally {
      process.env.PATH = before;
    }
  });

  test("searches the system's install folders when none are given", async () => {
    // As Windows, whose install folders come from the environment and so can be in the sandbox
    const own = write(path.join(folder("programs", "cloudflared"), "cloudflared.exe"), "3.0.0");
    const before = process.env.ProgramFiles;
    process.env.ProgramFiles = folder("programs");
    try {
      const result = await service({ platform: "win32", env: undefined, knownFolders: undefined }).find();

      assertFound(result, own, "folder", "3.0.0");
    } finally {
      if (before === undefined) {
        delete process.env.ProgramFiles;
      } else {
        process.env.ProgramFiles = before;
      }
    }
  });

  test("ignores empty and relative PATH entries", async () => {
    const dir = folder("here");
    write(path.join(dir, "cloudflared"), "1.0.0");
    write(path.join(dir, "below", "cloudflared"), "1.0.0");
    const before = process.cwd();
    process.chdir(dir);
    try {
      const result = await service({ env: { PATH: ":.:below:" }, knownFolders: ["below"] }).find();

      assert.deepStrictEqual(result, MISSING);
      assert.deepStrictEqual(calls, []);
    } finally {
      process.chdir(before);
    }
  });

  test("skips a copy that cannot report its version, and logs where it is", async () => {
    const broken = write(path.join(folder("a"), "cloudflared"), "broken");
    const good = write(path.join(folder("b"), "cloudflared"), "2.0.0");

    const result = await service(onPath(path.dirname(broken), path.dirname(good))).find();

    assertFound(result, good, "path", "2.0.0");
    assert.ok(
      logged.some((line) => line.level === "warn" && line.message.includes(broken)),
      "no warning names the broken copy",
    );
  });

  test("passes over a folder or a file that cannot be run", async () => {
    folder("a", "cloudflared");
    const plain = write(path.join(folder("b"), "cloudflared"), "1.0.0", 0o644);

    assert.deepStrictEqual(await service(onPath(folder("a"), path.dirname(plain))).find(), MISSING);
    assert.deepStrictEqual(calls, []);
  });

  test("never looks in the storage folder's bin", async () => {
    write(path.join(storage, "bin", "cloudflared"), "1.0.0");

    assert.deepStrictEqual(await service().find(), MISSING);
    assert.deepStrictEqual(calls, []);
  });

  test("follows a Homebrew-style link and runs it by the name found", async () => {
    const real = write(path.join(sandbox, "Cellar", "cloudflared", "2026.1.0", "bin", "cloudflared"), "2026.1.0");
    const found = link(path.relative(folder("bin"), real), path.join(folder("bin"), "cloudflared"));

    assertFound(await service(onPath(path.dirname(found))).find(), found, "path", "2026.1.0");
    assert.deepStrictEqual(calls, [found]);
  });

  test("runs a snap-style link by its own name, not its target", async () => {
    const snap = write(path.join(folder("usr", "bin"), "snap"), "2026.1.0");
    const found = link(snap, path.join(folder("snap", "bin"), "cloudflared"));

    assertFound(await service({ knownFolders: [path.dirname(found)] }).find(), found, "folder", "2026.1.0");
    assert.deepStrictEqual(calls, [found]);
  });

  test("skips a link or a PATH entry that leads into the storage folder", async () => {
    const stored = write(path.join(storage, "elsewhere", "cloudflared"), "1.0.0");
    write(path.join(storage, "bin", "cloudflared"), "1.0.0");
    const linked = link(stored, path.join(folder("a"), "cloudflared"));
    link(path.join(storage, "bin"), path.join(sandbox, "b"));
    const own = write(path.join(folder("c"), "cloudflared"), "3.0.0");
    const entries = [path.dirname(linked), path.join(storage, "bin"), path.join(sandbox, "b")];

    assert.deepStrictEqual(await service(onPath(...entries)).find(), MISSING);
    assert.deepStrictEqual(calls, []);
    assertFound(await service(onPath(...entries, path.dirname(own))).find(), own, "path", "3.0.0");
    assert.deepStrictEqual(calls, [own]);
  });

  test("sees through a storage folder that is itself a link", async () => {
    const real = folder("elsewhere");
    link(real, storage);
    write(path.join(real, "bin", "cloudflared"), "1.0.0");

    assert.deepStrictEqual(await service(onPath(path.join(real, "bin"))).find(), MISSING);
    assert.deepStrictEqual(calls, []);
  });

  test("compares with the storage folder ignoring letter case on macOS and Windows only", async () => {
    folder("Storage");
    const found = write(path.join(storage, "bin", "cloudflared"), "1.0.0");
    const options = { ...onPath(path.dirname(found)), storageDir: path.join(sandbox, "Storage") };

    const mac = await service({ ...options, platform: "darwin" }).find();
    assert.strictEqual(mac.kind, "missing");
    assert.deepStrictEqual(calls, []);
    assertFound(await service(options).find(), found, "path", "1.0.0");
  });

  test("skips a copy it cannot place inside or outside the storage folder", async function () {
    if (process.getuid?.() === 0) {
      this.skip();
    }
    const own = write(path.join(folder("a"), "cloudflared"), "1.0.0");
    const locked = folder("locked");
    fs.chmodSync(locked, 0o000);
    try {
      const result = await service({
        ...onPath(path.dirname(own)),
        storageDir: path.join(locked, "storage"),
      }).find();

      // Nothing can be said about the stored copy either: it is not taken for absent
      assert.deepStrictEqual(result, {
        kind: "unusable",
        reason: "unreadable",
        version: CURRENT,
        code: "EACCES",
        discarded: false,
      });
      assert.deepStrictEqual(calls, []);
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  test("skips a link that passes through the storage folder on its way out of it", async () => {
    const outside = write(path.join(folder("outside"), "cloudflared"), "1.0.0");
    const loose = link(outside, path.join(storage, "link"));
    const inPlace = link(outside, path.join(storage, "cloudflared", CURRENT, "cloudflared"));
    // Through a linked folder in storage, first by the file's link and then by the PATH entry
    const linkedFolder = link(path.dirname(outside), path.join(storage, "linked"));
    link(linkedFolder, path.join(sandbox, "d"));
    // By relative links, two of them, and in and out again
    link(path.relative(folder("e"), loose), path.join(folder("e"), "next"));
    const targets: Record<string, string> = {
      a: loose,
      b: inPlace,
      c: path.join(linkedFolder, "cloudflared"),
      e: "next",
      f: "../outside/cloudflared",
      g: `${folder("storage", "real")}/../../outside/cloudflared`,
    };
    for (const [name, target] of Object.entries(targets)) {
      link(target, path.join(folder(name), "cloudflared"));
    }

    for (const name of ["a", "b", "c", "d", "e", "g"]) {
      assert.ok(fs.statSync(path.join(sandbox, name, "cloudflared")).isFile(), `${name} leads nowhere`);
      assert.deepStrictEqual(await service(onPath(path.join(sandbox, name))).find(), MISSING, name);
      assert.deepStrictEqual(calls, [], name);
    }
    // The same file by a way that never touches storage
    const direct = path.join(sandbox, "f", "cloudflared");
    assertFound(await service(onPath(path.dirname(direct))).find(), direct, "path", "1.0.0");
  });

  test("skips a way through storage in other letter case on macOS and Windows only", async () => {
    const outside = write(path.join(folder("outside"), "cloudflared"), "1.0.0");
    const found = link(link(outside, path.join(storage, "link")), path.join(folder("a"), "cloudflared"));
    const options = { ...onPath(path.dirname(found)), storageDir: folder("Storage") };

    assert.strictEqual((await service({ ...options, platform: "darwin" }).find()).kind, "missing");
    assert.deepStrictEqual(calls, []);
    assertFound(await service(options).find(), found, "path", "1.0.0");
  });

  test("sees a way through a storage folder that is itself a link, by either name", async () => {
    const real = folder("elsewhere");
    link(real, storage);
    const outside = write(path.join(folder("outside"), "cloudflared"), "1.0.0");
    link(outside, path.join(real, "link"));
    link(path.join(real, "link"), path.join(folder("a"), "cloudflared"));
    link(path.join(storage, "link"), path.join(folder("b"), "cloudflared"));

    assert.deepStrictEqual(await service(onPath(folder("a"), folder("b"))).find(), MISSING);
    assert.deepStrictEqual(calls, []);
  });

  test("skips links that only lead to each other", async () => {
    const one = path.join(folder("a"), "cloudflared");
    const two = path.join(folder("b"), "cloudflared");
    link(two, one);
    link(one, two);
    const own = write(path.join(folder("c"), "cloudflared"), "3.0.0");

    assertFound(await service(onPath(folder("a"), folder("b"), folder("c"))).find(), own, "path", "3.0.0");
    assert.deepStrictEqual(calls, [own]);
  });

  test("runs a file behind several links, one of them a folder, by the name found", async () => {
    write(path.join(folder("opt", "2026.1.0"), "cloudflared"), "2026.1.0");
    link("2026.1.0", path.join(sandbox, "opt", "current"));
    link("../opt/current/cloudflared", path.join(folder("shims"), "cloudflared"));
    const found = link("../shims/cloudflared", path.join(folder("bin"), "cloudflared"));
    folder("storage");

    assertFound(await service(onPath(path.dirname(found))).find(), found, "path", "2026.1.0");
  });

  /** Runs with a new folder as the current one: a Windows folder name is a relative one here. */
  async function inFolder(run: () => Promise<void>): Promise<void> {
    const before = process.cwd();
    process.chdir(folder("current"));
    try {
      await run();
    } finally {
      process.chdir(before);
    }
  }

  test("reads Windows' Path and runs cloudflared.exe", async () => {
    await inFolder(async () => {
      write(path.join("C:\\a", "cloudflared"), "1.0.0");
      const exe = write(path.join("C:\\b", "cloudflared.exe"), "2.0.0", 0o644);

      const result = await service({ platform: "win32", env: { Path: 'C:\\a;"C:\\b"' } }).find();

      assertFound(result, exe, "path", "2.0.0");
    });
  });

  test("takes only Windows folders with a drive or a share from PATH", async () => {
    await inFolder(async () => {
      const kept = ["C:\\tools", "d:/tools", "\\\\server\\share", "\\\\server\\share\\tools"];
      const skipped = ["\\tools", "/tools", "C:tools", "C:", ".", "", "tools", "..\\tools", "\\\\server"];
      for (const entry of [...kept, ...skipped.filter((name) => name && !name.startsWith("/"))]) {
        write(path.join(entry, "cloudflared.exe"), "1.0.0");
      }

      for (const entry of skipped) {
        const result = await service({ platform: "win32", arch: "x64", env: { PATH: entry } }).find();
        assert.strictEqual(result.kind, "missing", JSON.stringify(entry));
      }
      assert.deepStrictEqual(calls, []);
      for (const entry of kept) {
        const result = await service({ platform: "win32", env: { PATH: `\\tools;;${entry}` } }).find();
        assertFound(result, path.join(entry, "cloudflared.exe"), "path", "1.0.0");
      }
    });
  });

  test("knows each system's install folders, in order", () => {
    assert.deepStrictEqual(defaultKnownFolders("linux", { HOME: "/home/someone" }), [
      "/usr/local/bin",
      "/usr/bin",
      "/opt/cloudflared/bin",
      "/home/someone/.local/bin",
      "/snap/bin",
    ]);
    assert.deepStrictEqual(defaultKnownFolders("darwin", {}), ["/opt/homebrew/bin", "/usr/local/bin"]);
    assert.deepStrictEqual(
      defaultKnownFolders("win32", {
        ProgramFiles: "/programs",
        ProgramW6432: "/programs",
        "ProgramFiles(x86)": "/programs86",
      }),
      [path.join("/programs", "cloudflared"), path.join("/programs86", "cloudflared")],
    );
    assert.deepStrictEqual(defaultKnownFolders("freebsd", {}), []);
  });
});

// The downloaded copies. The list is made here, with the checksums of a few bytes of fake program.

const OLDER = "2026.2.0";
const OLDEST = "2026.1.0";
const WITHDRAWN = "2025.12.0";
const SYSTEMS = [
  "linux-x64",
  "linux-ia32",
  "linux-arm",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
  "win32-x64",
  "win32-ia32",
];

const sha256 = (data: Buffer): string => crypto.createHash("sha256").update(data).digest("hex");

/** The bytes that stand for one version's program on one system. */
const program = (version: string, system = "linux-x64"): Buffer =>
  Buffer.from(`fake cloudflared ${version} for ${system}`);

/** A gzipped tar holding one file called cloudflared, as the macOS builds are. */
function tgz(content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write("cloudflared", 0);
  header.write("0000755\0", 100);
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("0", 156);
  header.write("ustar\0" + "00", 257);
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  content.copy(padded);
  return zlib.gzipSync(Buffer.concat([header, padded, Buffer.alloc(1024)]));
}

/** What the release page serves for one version and system. */
const asset = (version: string, system = "linux-x64"): Buffer =>
  system.startsWith("darwin") ? tgz(program(version, system)) : program(version, system);

function release(version: string, withdrawn?: boolean): CloudflaredRelease {
  const builds: CloudflaredRelease["builds"] = {};
  for (const system of SYSTEMS) {
    const download = asset(version, system);
    builds[system] = {
      asset: `cloudflared-${system}${system.startsWith("darwin") ? ".tgz" : ""}`,
      size: download.length,
      sha256: sha256(download),
      programSha256: sha256(program(version, system)),
    };
  }
  return { version, publishedAt: "2026-03-01T00:00:00Z", ...(withdrawn && { withdrawn }), builds };
}

const LIST = [release(CURRENT), release(OLDER), release(OLDEST), release(WITHDRAWN, true)];

type Failure = { code?: number | string; killed?: boolean; signal?: NodeJS.Signals } | "throws";

/** How each version's check goes wrong, where it does */
let failures: Map<string, Failure>;
/** Paths that cannot be read */
let unreadable: Set<string>;
/** Stored files that were run although they should not have been */
let unchecked: string[];
let checkOptions: cp.ExecFileOptions[];
/** Called while a version check is running */
let duringCheck: () => void;

const storedFile = (version: string, name = "cloudflared"): string =>
  path.join(storage, "cloudflared", version, name);

const store = (version: string, content: Buffer = program(version)): string =>
  write(storedFile(version), content);

/**
 * Stands in for running a file, and hashes it at the moment it is called: a storage path that does
 * not match the list, or is withdrawn, or is reached through a link, is written down as a failure.
 */
function hashingExecFile(releases: CloudflaredRelease[], system: () => string): ExecFileFn {
  return (file, _args, options, callback) => {
    calls.push(file);
    checkOptions.push(options);
    const real = fs.realpathSync(file);
    const inStorage = [file, real].find((at) => at.startsWith(storage + path.sep));
    const version = inStorage ? path.relative(storage, inStorage).split(path.sep)[1] : "";
    if (inStorage) {
      const listed = releases.find((entry) => entry.version === version);
      const matches = listed?.builds[system()]?.programSha256 === sha256(fs.readFileSync(real));
      if (!listed || listed.withdrawn || !matches || real !== file) {
        unchecked.push(file);
      }
    }
    const failure = failures.get(version);
    if (failure === "throws") {
      throw Object.assign(new Error("spawn failed"), { code: "ENOEXEC" });
    }
    setImmediate(() => {
      duringCheck();
      if (failure) {
        callback(Object.assign(new Error("failed"), failure) as unknown as cp.ExecFileException, "", "");
      } else {
        callback(null, "cloudflared version of a test\n", "");
      }
    });
  };
}

function readOrFail(file: string): NodeJS.ReadableStream {
  if (unreadable.has(file)) {
    const stream = new PassThrough();
    setImmediate(() => stream.destroy(Object.assign(new Error("denied"), { code: "EACCES" })));
    return stream;
  }
  return fs.createReadStream(file);
}

/** A service over the test's list, on the given system. */
function checking(options: Partial<CloudflaredServiceOptions> = {}): CloudflaredService {
  const releases = options.releases ?? LIST;
  const platform = options.platform ?? "linux";
  const arch = options.arch ?? "x64";
  return service({
    releases,
    execFile: hashingExecFile(releases, () => `${platform}-${arch}`),
    createReadStream: readOrFail,
    ...options,
  });
}

function makeStoredSandbox(): void {
  makeSandbox();
  failures = new Map();
  unreadable = new Set();
  unchecked = [];
  checkOptions = [];
  duringCheck = () => {};
  urls = [];
  served = asset(CURRENT);
  waits = [];
}

const DOWNLOADS = "https://github.com/cloudflare/cloudflared/releases/download/";
/** Every address asked for, what the next request is answered with, and every wait */
let urls: string[];
let served: Buffer;
let waits: number[];

/** A getter that records the address and streams the bytes to be served. Nothing is sent. */
const fakeGet: HttpGet = (url, onResponse) => {
  urls.push(url);
  setImmediate(() => {
    const response = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
    onResponse(response as HttpResponse);
    response.end(served);
  });
  return { on: () => undefined, destroy: () => undefined };
};

/** A service that can download: the current version's file is served, and waits take no time. */
function downloading(options: Partial<CloudflaredServiceOptions> = {}): CloudflaredService {
  return checking({
    httpGet: fakeGet,
    wait: async (ms) => {
      waits.push(ms);
    },
    ...options,
  });
}

const copiesFolder = (): string => path.join(storage, "cloudflared");
const temporaryFiles = (): string[] => {
  const tmp = path.join(copiesFolder(), "tmp");
  return fs.existsSync(tmp) ? fs.readdirSync(tmp) : [];
};
const copied = (): object => ({ path: storedFile(CURRENT), version: CURRENT });

/** Only the current version's own file is ever asked for, from Cloudflare's release page. */
function assertOnlyTheReleaseWasAsked(system = "linux-x64"): void {
  const expected = `${DOWNLOADS}${CURRENT}/cloudflared-${system}${system.startsWith("darwin") ? ".tgz" : ""}`;
  for (const url of urls) {
    assert.strictEqual(url, expected);
  }
}

/** Rejects with the given kind and code, leaving no temporary file. */
async function failsAs(
  download: Promise<unknown>,
  kind: CloudflaredDownloadErrorKind,
  code?: string,
): Promise<void> {
  await assert.rejects(download, (error: unknown) => {
    assert.ok(error instanceof CloudflaredDownloadError, String(error));
    assert.strictEqual(error.kind, kind, error.message);
    if (code !== undefined) {
      assert.strictEqual(error.code, code);
    }
    return true;
  });
  assert.deepStrictEqual(temporaryFiles(), [], "a temporary file was left");
}

const found = (version: string, more: object = {}): object => ({
  kind: "found",
  path: storedFile(version),
  source: "download",
  version,
  outdated: version !== CURRENT,
  discarded: false,
  ...more,
});

suite("an unchecked file is never run", () => {
  setup(function () {
    needsPosix(this);
    makeStoredSandbox();
  });

  teardown(removeSandbox);

  /** What `find` returned, and that nothing unchecked was run on the way. */
  async function assertFinds(expected: object, options: Partial<CloudflaredServiceOptions> = {}): Promise<void> {
    const result = await checking(options).find();
    assert.deepStrictEqual(unchecked, [], "an unchecked stored file was run");
    assert.deepStrictEqual(result, expected);
  }

  /** A failed download: nothing was run, and `find` still has nothing to give. */
  async function assertNothingCameOf(
    download: Promise<unknown>,
    kind: CloudflaredDownloadErrorKind,
    system = "linux-x64",
  ): Promise<void> {
    await failsAs(download, kind);
    assert.deepStrictEqual(calls, [], "something was executed");
    const [platform, arch] = system.split("-") as [NodeJS.Platform, string];
    await assertFinds({ kind: "missing", build: system, discarded: false }, { platform, arch });
    assert.deepStrictEqual(calls, []);
    assert.ok(!fs.existsSync(storedFile(CURRENT)), "a copy was left in place");
    assertOnlyTheReleaseWasAsked(system);
  }

  const MAC = { platform: "darwin" as NodeJS.Platform, arch: "arm64" };

  test("a download with the wrong checksum is deleted and nothing is executed", async () => {
    served = Buffer.alloc(asset(CURRENT).length, "x");

    await assertNothingCameOf(downloading().download(), "mismatch");
  });

  test("a download larger than listed is stopped and nothing is executed", async () => {
    served = Buffer.concat([asset(CURRENT), Buffer.from("more")]);

    await assertNothingCameOf(downloading().download(), "mismatch");
  });

  test("a macOS archive that matches but whose program does not is never executed", async () => {
    const releases = [release(CURRENT)];
    served = tgz(Buffer.from("not the listed program"));
    releases[0].builds["darwin-arm64"] = {
      ...releases[0].builds["darwin-arm64"]!,
      size: served.length,
      sha256: sha256(served),
    };

    await assertNothingCameOf(downloading({ ...MAC, releases }).download(), "mismatch", "darwin-arm64");
  });

  test("a macOS archive that does not match is neither stored nor run, although the program inside does", async () => {
    const releases = [release(CURRENT)];
    served = asset(CURRENT, "darwin-arm64");
    releases[0].builds["darwin-arm64"]!.sha256 = sha256(Buffer.from("another archive"));
    const read: string[] = [];

    await assertNothingCameOf(
      downloading({
        ...MAC,
        releases,
        createReadStream: (file) => {
          read.push(file);
          return fs.createReadStream(file);
        },
      }).download(),
      "mismatch",
      "darwin-arm64",
    );
    assert.deepStrictEqual(read, [], "the archive was opened to be unpacked");
  });

  test("a download cancelled before it is in place leaves nothing that find returns", async () => {
    const whileReceiving = new AbortController();
    await assertNothingCameOf(
      downloading().download({ signal: whileReceiving.signal, onProgress: () => whileReceiving.abort() }),
      "cancelled",
    );

    const whileUnpacking = new AbortController();
    served = asset(CURRENT, "darwin-arm64");
    urls = [];
    await assertNothingCameOf(
      downloading({
        ...MAC,
        createReadStream: (file) => {
          whileUnpacking.abort();
          return fs.createReadStream(file);
        },
      }).download({ signal: whileUnpacking.signal }),
      "cancelled",
      "darwin-arm64",
    );
  });

  test("a download over a link to a matching file replaces the link and leaves its target alone", async () => {
    const outside = write(path.join(folder("outside"), "cloudflared"), program(CURRENT), 0o700);
    link(outside, storedFile(CURRENT));
    const before = fs.statSync(outside);

    assert.deepStrictEqual(await downloading().download(), copied());

    assert.strictEqual(urls.length, 1, "no request was made");
    assert.ok(fs.lstatSync(storedFile(CURRENT)).isFile(), "the copy is not a regular file");
    assert.deepStrictEqual(fs.readFileSync(outside), program(CURRENT));
    assert.strictEqual(fs.statSync(outside).mode, before.mode);
    assert.strictEqual(fs.statSync(outside).ino, before.ino);
    await assertFinds(found(CURRENT));
    assertOnlyTheReleaseWasAsked();
  });

  test("an altered stored copy is never executed", async () => {
    const file = store(CURRENT, Buffer.from("something else"));

    await assertFinds({ kind: "missing", build: "linux-x64", discarded: true });

    assert.deepStrictEqual(calls, []);
    assert.ok(!fs.existsSync(file), "the altered copy was not deleted");
  });

  test("a stored copy of a version that is not listed is never executed", async () => {
    const file = store("2030.1.0", program(CURRENT));

    await assertFinds({ kind: "missing", build: "linux-x64", discarded: false });

    assert.deepStrictEqual(calls, []);
    assert.ok(fs.existsSync(file), "an unlisted copy was deleted");
  });

  test("a temporary or partly downloaded file is never returned by find", async () => {
    write(path.join(storage, "cloudflared", "tmp", "0123.part"), program(CURRENT));
    write(path.join(storage, "cloudflared", "tmp", "0123.program"), program(CURRENT));
    write(storedFile(CURRENT, "cloudflared.part"), program(CURRENT));

    await assertFinds({ kind: "missing", build: "linux-x64", discarded: false });

    assert.deepStrictEqual(calls, []);
  });

  test("a stored copy of a withdrawn version is never executed", async () => {
    const file = store(WITHDRAWN);

    await assertFinds({ kind: "withdrawn", version: WITHDRAWN, discarded: false });

    assert.deepStrictEqual(calls, []);
    assert.ok(fs.existsSync(file));
  });

  test("a link or PATH entry into the storage folder is never run unchecked", async () => {
    const altered = store(CURRENT, Buffer.from("something else"));
    const withdrawn = store(WITHDRAWN);
    const toAltered = link(altered, path.join(folder("a"), "cloudflared"));
    const toWithdrawn = link(withdrawn, path.join(folder("b"), "cloudflared"));
    const entries = [path.dirname(toAltered), path.dirname(toWithdrawn), path.dirname(altered)];

    await assertFinds(
      { kind: "withdrawn", version: WITHDRAWN, discarded: true },
      { ...onPath(...entries), knownFolders: [path.dirname(withdrawn)] },
    );

    assert.deepStrictEqual(calls, []);
  });

  test("a link standing inside the storage folder is never run as the user's own", async () => {
    const outside = write(path.join(folder("outside"), "cloudflared"), "not from the list");
    const inPlace = link(outside, storedFile(CURRENT));
    // Reached through the folder itself, through a link to it, and through a linked folder in storage
    link(path.dirname(inPlace), path.join(sandbox, "alias"));
    link(path.dirname(outside), path.join(storage, "linked"));
    const entries = [path.dirname(inPlace), path.join(sandbox, "alias"), path.join(storage, "linked")];

    await assertFinds({ kind: "missing", build: "linux-x64", discarded: false }, onPath(...entries));

    assert.deepStrictEqual(calls, []);
  });

  test("a link in place of a stored copy is never executed", async () => {
    const outside = write(path.join(folder("outside"), "cloudflared"), program(CURRENT));
    const inPlace = link(outside, storedFile(CURRENT));

    await assertFinds({ kind: "missing", build: "linux-x64", discarded: false });

    assert.deepStrictEqual(calls, []);
    assert.ok(fs.lstatSync(inPlace).isSymbolicLink());
    assert.deepStrictEqual(fs.readFileSync(outside), program(CURRENT));
  });

  test("a copy behind a linked version folder is neither executed nor deleted", async () => {
    const matching = write(path.join(folder("outside"), "cloudflared"), program(CURRENT));
    const other = write(path.join(folder("theirs"), "cloudflared"), "someone's own file");
    link(path.dirname(matching), path.dirname(storedFile(CURRENT)));
    link(path.dirname(other), path.dirname(storedFile(OLDER)));

    await assertFinds({ kind: "missing", build: "linux-x64", discarded: false });

    assert.deepStrictEqual(calls, []);
    assert.strictEqual(fs.readFileSync(other, "utf8"), "someone's own file");
  });

  test("copies behind a link in place of the folder for copies are neither executed nor deleted", async () => {
    const matching = write(path.join(folder("outside", CURRENT), "cloudflared"), program(CURRENT));
    const other = write(path.join(folder("outside", OLDER), "cloudflared"), "someone's own file");
    folder("storage");
    link(path.join(sandbox, "outside"), copiesFolder());

    await assertFinds({ kind: "missing", build: "linux-x64", discarded: false });

    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(fs.readFileSync(matching), program(CURRENT));
    assert.strictEqual(fs.readFileSync(other, "utf8"), "someone's own file");
  });

  test("copies in a storage folder that is itself a link are checked and used", async () => {
    link(folder("elsewhere"), storage);
    store(OLDER, Buffer.from("something else"));
    const file = store(CURRENT);

    const result = await service({ releases: LIST, execFile: fakeExecFile(calls) }).find();

    assert.deepStrictEqual(result, found(CURRENT));
    assert.deepStrictEqual(calls, [file]);
  });
});

suite("cloudflared service: the downloaded copy", () => {
  setup(function () {
    needsPosix(this);
    makeStoredSandbox();
  });

  teardown(() => {
    removeSandbox();
    assert.deepStrictEqual(unchecked, [], "an unchecked stored file was run");
  });

  test("is returned after a version check of 30 seconds, without a shell", async () => {
    store(CURRENT);

    assert.deepStrictEqual(await checking().find(), found(CURRENT));

    assert.deepStrictEqual(calls, [storedFile(CURRENT)]);
    assert.strictEqual(checkOptions[0].timeout, 30_000);
    assert.strictEqual(checkOptions[0].shell, false);
  });

  test("ends a version check that hangs with SIGKILL, for a stored copy and the user's own", async () => {
    store(CURRENT);
    await checking().find();
    const own = write(path.join(folder("a"), "cloudflared"), "2.0.0");
    await checking(onPath(path.dirname(own))).find();

    // A program that ignores SIGTERM would hold up the lookup for as long as it runs
    assert.deepStrictEqual(calls, [storedFile(CURRENT), own]);
    assert.deepStrictEqual(
      checkOptions.map((options) => [options.timeout, options.killSignal]),
      [[30_000, "SIGKILL"], [10_000, "SIGKILL"]],
    );
  });

  test("comes after the user's own", async () => {
    store(CURRENT);
    const own = write(path.join(folder("a"), "cloudflared"), "2.0.0");

    const result = await checking(onPath(path.dirname(own))).find();

    assert.strictEqual(result.kind === "found" && result.path, own);
    assert.deepStrictEqual(calls, [own]);
  });

  test("that cannot be read is kept and not run", async () => {
    const file = store(CURRENT);
    unreadable.add(file);

    assert.deepStrictEqual(await checking().find(), {
      kind: "unusable",
      reason: "unreadable",
      version: CURRENT,
      code: "EACCES",
      discarded: false,
    });

    assert.deepStrictEqual(calls, []);
    assert.ok(fs.existsSync(file));
  });

  test("that cannot be read is named when an older one is used instead", async () => {
    unreadable.add(store(CURRENT));
    store(OLDER);

    assert.deepStrictEqual(
      await checking().find(),
      found(OLDER, { unreadable: { version: CURRENT, code: "EACCES" } }),
    );
  });

  test("that will not run is kept and an older one used", async () => {
    const file = store(CURRENT);
    store(OLDER);
    failures.set(CURRENT, { code: 1 });

    assert.deepStrictEqual(await checking().find(), found(OLDER));

    assert.ok(fs.existsSync(file));
  });

  test("of the current version is unusable when nothing else runs, with why as its code", async () => {
    store(CURRENT);
    store(WITHDRAWN);
    const cases: [Failure, string][] = [
      [{ code: 3 }, "exit 3"],
      [{ killed: true, signal: "SIGKILL" }, "timed out"],
      [{ signal: "SIGSEGV" }, "SIGSEGV"],
      [{ code: "EACCES" }, "EACCES"],
      ["throws", "ENOEXEC"],
    ];
    for (const [failure, code] of cases) {
      failures.set(CURRENT, failure);

      assert.deepStrictEqual(
        await checking().find(),
        { kind: "unusable", reason: "cannot-run", version: CURRENT, code, discarded: false },
        code,
      );
    }
  });

  test("that is altered is deleted, and an older one used", async () => {
    store(CURRENT, Buffer.from("something else"));
    store(OLDER);

    assert.deepStrictEqual(await checking().find(), found(OLDER, { discarded: true }));
  });

  test("of a withdrawn version gives way to one that is allowed", async () => {
    store(WITHDRAWN);
    store(OLDEST);

    assert.deepStrictEqual(await checking().find(), found(OLDEST));
  });

  test("says which older copy was passed over when nothing is left", async () => {
    const older = store(OLDER);
    store(OLDEST);
    failures.set(OLDEST, { code: 1 });
    unreadable.add(older);
    const passedOver = { reason: "unreadable", version: OLDER, code: "EACCES" };

    assert.deepStrictEqual(await checking().find(), {
      kind: "missing",
      build: "linux-x64",
      discarded: false,
      passedOver,
    });
    store(WITHDRAWN);
    assert.deepStrictEqual(await checking().find(), {
      kind: "withdrawn",
      version: WITHDRAWN,
      discarded: false,
      passedOver,
    });

    unreadable.clear();
    failures.set(OLDER, { code: 2 });
    assert.deepStrictEqual(await checking().find(), {
      kind: "withdrawn",
      version: WITHDRAWN,
      discarded: false,
      passedOver: { reason: "cannot-run", version: OLDER, code: "exit 2" },
    });
  });

  test("is the file for this system and processor", async () => {
    for (const system of SYSTEMS) {
      const [platform, arch] = system.split("-") as [NodeJS.Platform, string];
      const name = platform === "win32" ? "cloudflared.exe" : "cloudflared";
      const file = write(storedFile(CURRENT, name), program(CURRENT, system));

      const result = await checking({ platform, arch }).find();

      assert.deepStrictEqual(result, found(CURRENT, { path: file }), system);
      fs.rmSync(path.dirname(file), { recursive: true });
    }
  });

  test("is reported missing without a build where Cloudflare publishes none", async () => {
    for (const [platform, arch] of [["win32", "arm64"], ["freebsd", "x64"]] as [NodeJS.Platform, string][]) {
      assert.deepStrictEqual(
        await checking({ platform, arch }).find(),
        { kind: "missing", discarded: false },
        `${platform}-${arch}`,
      );
    }
  });
});

suite("cloudflared service: download", () => {
  setup(function () {
    needsPosix(this);
    makeStoredSandbox();
  });

  teardown(() => {
    removeSandbox();
    assert.deepStrictEqual(unchecked, [], "an unchecked stored file was run");
  });

  const isStored = (): boolean => fs.existsSync(storedFile(CURRENT));

  test("puts a checked copy in place, runs its version check once and reports its progress", async () => {
    const progress: [number, number][] = [];
    const service = downloading();

    assert.deepStrictEqual(
      await service.download({ onProgress: (received, total) => progress.push([received, total]) }),
      copied(),
    );

    const size = asset(CURRENT).length;
    assert.deepStrictEqual(progress, [[size, size]]);
    assert.deepStrictEqual(fs.readFileSync(storedFile(CURRENT)), program(CURRENT));
    assert.strictEqual(fs.statSync(storedFile(CURRENT)).mode & 0o777, 0o755);
    for (const dir of [copiesFolder(), path.join(copiesFolder(), "tmp"), path.dirname(storedFile(CURRENT))]) {
      assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700, dir);
    }
    assert.deepStrictEqual(temporaryFiles(), []);
    assert.deepStrictEqual(calls, [storedFile(CURRENT)]);
    assert.strictEqual(checkOptions[0].timeout, 30_000);
    assert.deepStrictEqual(await service.find(), found(CURRENT));
    assert.strictEqual(urls.length, 1);
    assertOnlyTheReleaseWasAsked();
  });

  test("unpacks the program out of a macOS archive", async () => {
    served = asset(CURRENT, "darwin-arm64");

    await downloading({ platform: "darwin", arch: "arm64" }).download();

    assert.deepStrictEqual(fs.readFileSync(storedFile(CURRENT)), program(CURRENT, "darwin-arm64"));
    assert.deepStrictEqual(temporaryFiles(), []);
    assertOnlyTheReleaseWasAsked("darwin-arm64");
  });

  test("makes no request for a copy that is already there", async () => {
    store(CURRENT);

    assert.deepStrictEqual(await downloading().download(), copied());

    assert.deepStrictEqual(urls, []);
    assert.deepStrictEqual(calls, [storedFile(CURRENT)]);
  });

  test("replaces a copy that no longer matches", async () => {
    store(CURRENT, Buffer.from("something else"));

    await downloading().download();

    assert.deepStrictEqual(fs.readFileSync(storedFile(CURRENT)), program(CURRENT));
    assert.strictEqual(urls.length, 1);
  });

  test("fails as unreadable, with no request, over a copy it cannot read", async () => {
    unreadable.add(store(CURRENT));

    await failsAs(downloading().download(), "unreadable", "EACCES");

    assert.deepStrictEqual(urls, []);
    assert.deepStrictEqual(calls, []);
    assert.ok(isStored());
  });

  test("asks for nothing without a build, or for a withdrawn version", async () => {
    await failsAs(downloading({ platform: "win32", arch: "arm64" }).download(), "other", "no build");
    store(WITHDRAWN);
    await failsAs(downloading({ releases: [release(WITHDRAWN, true)] }).download(), "other", "withdrawn version");

    assert.deepStrictEqual(urls, []);
    assert.deepStrictEqual(calls, []);
  });

  test("says the disk is full", async () => {
    const full = () =>
      new Writable({
        write: (_chunk, _encoding, done) => done(Object.assign(new Error("full"), { code: "ENOSPC" })),
      });

    await failsAs(downloading({ createWriteStream: full }).download(), "disk-full");

    assert.ok(!isStored());
  });

  test("says the disk is full when it cannot make a folder for the copy", async () => {
    const full = Object.assign(new Error("full"), { code: "ENOSPC" });
    const mkdir = sinon.stub(fs.promises, "mkdir").rejects(full);
    try {
      await failsAs(downloading().download(), "disk-full", "ENOSPC");
    } finally {
      mkdir.restore();
    }

    assert.deepStrictEqual(urls, []);
  });

  test("says it cannot write to a storage path that is a file", async () => {
    write(storage, "in the way");

    await failsAs(downloading().download(), "storage", "ENOTDIR");

    assert.deepStrictEqual(urls, []);
    assert.strictEqual(fs.readFileSync(storage, "utf8"), "in the way");
  });

  test("says it cannot write when a link in place of the copy cannot be removed", async function () {
    if (process.getuid?.() === 0) {
      this.skip();
    }
    const outside = write(path.join(folder("outside"), "cloudflared"), program(CURRENT));
    link(outside, storedFile(CURRENT));
    fs.chmodSync(path.dirname(storedFile(CURRENT)), 0o500);
    try {
      await failsAs(downloading().download(), "storage", "EACCES");

      assert.deepStrictEqual(urls, []);
      assert.deepStrictEqual(calls, []);
      assert.ok(fs.lstatSync(storedFile(CURRENT)).isSymbolicLink());
    } finally {
      fs.chmodSync(path.dirname(storedFile(CURRENT)), 0o700);
    }
  });

  test("removes a linked folder of its own, and nothing inside where it led", async () => {
    const theirs = write(path.join(folder("theirs"), "cloudflared"), "someone's own file");
    const old = write(path.join(folder("files"), "old.txt"), "keep me");
    const longAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(old, longAgo, longAgo);
    link(path.dirname(theirs), path.dirname(storedFile(CURRENT)));
    link(path.dirname(old), path.join(copiesFolder(), "tmp"));

    await downloading().download();

    assert.strictEqual(fs.readFileSync(theirs, "utf8"), "someone's own file");
    assert.deepStrictEqual(fs.readdirSync(path.dirname(old)), ["old.txt"]);
    assert.ok(fs.lstatSync(path.dirname(storedFile(CURRENT))).isDirectory());
    assert.ok(fs.lstatSync(path.join(copiesFolder(), "tmp")).isDirectory());
  });

  /** Files of the user's own, as old as a stale temporary file, in a folder laid out like ours */
  function theirFolder(): { theirs: string; files: () => string[] } {
    const theirs = folder("theirs");
    const longAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    for (const [name, content] of [
      [path.join("tmp", "notes.txt"), "keep me"],
      [path.join("tmp", `${"0a".repeat(16)}.part`), "keep me too"],
      [path.join("mine", "cloudflared"), "someone's own file"],
      [path.join(OLDER, "cloudflared"), program(OLDER)],
      [path.join(OLDEST, "cloudflared"), program(OLDEST)],
      [path.join(WITHDRAWN, "cloudflared"), program(WITHDRAWN)],
    ] as const) {
      fs.utimesSync(write(path.join(theirs, name), content), longAgo, longAgo);
    }
    link(path.join(theirs, "mine", "cloudflared"), path.join(theirs, CURRENT, "cloudflared"));
    const files = () =>
      (fs.readdirSync(theirs, { recursive: true } as object) as unknown as string[])
        .map((name) => path.join(theirs, name))
        .filter((file) => fs.statSync(file).isFile())
        .map((file) => `${file} ${fs.readFileSync(file, "utf8")}`)
        .sort();
    return { theirs, files };
  }

  test("replaces a link for the folder for copies by a folder, and touches nothing where it led", async () => {
    const { theirs, files } = theirFolder();
    folder("storage");
    link(theirs, copiesFolder());
    const before = files();
    assert.strictEqual(before.length, 7);

    assert.deepStrictEqual(await downloading().download(), copied());

    assert.deepStrictEqual(files(), before);
    assert.ok(fs.lstatSync(copiesFolder()).isDirectory());
    assert.deepStrictEqual(fs.readdirSync(copiesFolder()).sort(), [CURRENT, "tmp"]);
    assert.deepStrictEqual(await downloading().find(), found(CURRENT));
  });

  test("puts nothing behind a link that takes the folder's place during a download", async () => {
    const { theirs, files } = theirFolder();
    const before = files();
    let tries = 0;
    const rename = async (from: string, to: string) => {
      if (++tries === 1) {
        fs.renameSync(copiesFolder(), path.join(sandbox, "moved"));
        link(theirs, copiesFolder());
        throw Object.assign(new Error("busy"), { code: "EPERM" });
      }
      await fs.promises.rename(from, to);
    };

    await failsAs(downloading({ rename }).download(), "store-failed", "ENOENT");

    assert.deepStrictEqual(files(), before);
    assert.ok(fs.lstatSync(copiesFolder()).isDirectory());
  });

  test("lets two windows download at once", async () => {
    const results = await Promise.all([downloading().download(), downloading().download()]);

    assert.deepStrictEqual(results, [copied(), copied()]);
    assert.strictEqual(urls.length, 2);
    assert.deepStrictEqual(temporaryFiles(), []);
    assert.deepStrictEqual(await downloading().find(), found(CURRENT));
  });

  const busy = () => Object.assign(new Error("busy"), { code: "EPERM" });

  test("tries again when the checked file cannot be put in place", async () => {
    let tries = 0;
    const rename = async (from: string, to: string) => {
      if (++tries === 1) {
        throw busy();
      }
      await fs.promises.rename(from, to);
    };

    assert.deepStrictEqual(await downloading({ rename }).download(), copied());

    assert.strictEqual(tries, 2);
    assert.deepStrictEqual(waits, [1000]);
  });

  test("gives up after three tries at putting it in place", async () => {
    let tries = 0;
    const rename = async () => {
      tries++;
      throw busy();
    };

    await failsAs(downloading({ rename }).download(), "store-failed", "EPERM");

    assert.strictEqual(tries, 3);
    assert.deepStrictEqual(waits, [1000, 1000]);
    assert.deepStrictEqual(calls, []);
    assert.ok(!isStored());
  });

  test("uses a matching copy that another window put there first", async () => {
    const rename = async () => {
      store(CURRENT);
      throw busy();
    };

    assert.deepStrictEqual(await downloading({ rename }).download(), copied());

    assert.deepStrictEqual(waits, []);
    assert.deepStrictEqual(temporaryFiles(), []);
  });

  test("runs nothing when the file in place is not the one that was checked", async () => {
    const rename = async (from: string, to: string) => {
      await fs.promises.rename(from, to);
      fs.writeFileSync(to, "changed underneath");
    };

    await failsAs(downloading({ rename }).download(), "store-failed", "CHANGED");

    assert.deepStrictEqual(waits, [1000, 1000]);
    assert.deepStrictEqual(calls, []);
    assert.ok(!isStored());
  });

  /** A reader that fails for the copy in place as long as `failing` says so. */
  function failingReader(failing: (read: number) => boolean) {
    let read = 0;
    return (file: string): NodeJS.ReadableStream => {
      if (file !== storedFile(CURRENT) || !failing(++read)) {
        return fs.createReadStream(file);
      }
      const stream = new PassThrough();
      setImmediate(() => stream.destroy(Object.assign(new Error("locked"), { code: "EBUSY" })));
      return stream;
    };
  }

  test("reads the copy again after a read error that clears", async () => {
    const createReadStream = failingReader((read) => read < 3);

    assert.deepStrictEqual(await downloading({ createReadStream }).download(), copied());

    assert.deepStrictEqual(waits, [1000, 1000]);
    assert.deepStrictEqual(calls, [storedFile(CURRENT)]);
  });

  test("fails as unreadable after three read errors, and leaves the file", async () => {
    await failsAs(downloading({ createReadStream: failingReader(() => true) }).download(), "unreadable", "EBUSY");

    assert.deepStrictEqual(waits, [1000, 1000]);
    assert.deepStrictEqual(calls, []);
    assert.ok(isStored());
  });

  test("keeps a copy that fails or outlasts its version check, and does not fetch it again", async () => {
    const cases: [Failure, string][] = [
      [{ code: 1 }, "exit 1"],
      [{ killed: true, signal: "SIGKILL" }, "timed out"],
      [{ signal: "SIGSEGV" }, "SIGSEGV"],
      [{ code: "EACCES" }, "EACCES"],
    ];
    for (const [failure, code] of cases) {
      failures.set(CURRENT, failure);

      await failsAs(downloading().download(), "cannot-run", code);

      assert.ok(isStored(), code);
    }
    failures.clear();
    assert.deepStrictEqual(await downloading().download(), copied());
    assert.strictEqual(urls.length, 1);
  });

  test("stops as cancelled after the rename, and leaves the copy for later", async () => {
    const cancel = new AbortController();
    const rename = async (from: string, to: string) => {
      await fs.promises.rename(from, to);
      cancel.abort();
    };

    await failsAs(downloading({ rename }).download({ signal: cancel.signal }), "cancelled");

    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(await downloading().find(), found(CURRENT));
  });

  test("hands out no path when cancelled during the version check", async () => {
    const cancel = new AbortController();
    duringCheck = () => cancel.abort();

    await failsAs(downloading().download({ signal: cancel.signal }), "cancelled");

    assert.ok(isStored());
  });

  test("does not wait out the pause between tries once cancelled", async () => {
    const cancel = new AbortController();
    const service = downloading({
      rename: async () => {
        throw busy();
      },
      wait: () => {
        setImmediate(() => cancel.abort());
        return new Promise<void>(() => {});
      },
    });

    await failsAs(service.download({ signal: cancel.signal }), "cancelled");
  });

  test("asks for nothing when already cancelled", async () => {
    await failsAs(downloading().download({ signal: AbortSignal.abort() }), "cancelled");

    assert.deepStrictEqual(urls, []);
  });

  test("is stopped by dispose, and cannot be started again", async () => {
    const service = downloading();

    await failsAs(service.download({ onProgress: () => service.dispose() }), "cancelled");
    urls = [];
    await failsAs(service.download(), "cancelled");

    assert.deepStrictEqual(urls, []);
    assert.ok(!isStored());
  });

  test("removes temporary files older than a day, and no newer ones", async () => {
    const now = Date.parse("2026-06-10T12:00:00Z");
    const hoursAgo = (name: string, hours: number) => {
      const file = write(path.join(copiesFolder(), "tmp", name), "left behind");
      const then = new Date(now - hours * 60 * 60 * 1000);
      fs.utimesSync(file, then, then);
    };
    const [old, young] = ["0f".repeat(16), "1e".repeat(16)];
    hoursAgo(`${old}.part`, 25);
    hoursAgo(`${old}.program`, 25);
    hoursAgo(`${young}.part`, 23);

    await downloading({ now: () => now }).download();

    assert.deepStrictEqual(temporaryFiles(), [`${young}.part`]);
  });

  test("leaves files in its temporary folder that it did not make, however old", async () => {
    const name = "0f".repeat(16);
    const others = [
      "notes.txt",
      "old.part",
      name,
      `${name}.txt`,
      `${name}.part.bak`,
      `${name}xpart`,
      `${name}0.part`,
      `my-${name}.part`,
      `${name.toUpperCase()}.part`,
    ].sort();
    const longAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    for (const other of others) {
      fs.utimesSync(write(path.join(copiesFolder(), "tmp", other), "keep me"), longAgo, longAgo);
    }

    await downloading().download();

    assert.deepStrictEqual(temporaryFiles().sort(), others);
  });

  test("recognises the names it makes itself", async () => {
    const made: string[] = [];
    const now = Date.now() + 25 * 60 * 60 * 1000;
    served = asset(CURRENT, "darwin-arm64");
    const mac = { platform: "darwin" as NodeJS.Platform, arch: "arm64" };
    await downloading({
      ...mac,
      createWriteStream: (file, options) => {
        made.push(path.basename(file));
        return fs.createWriteStream(file, options);
      },
    }).download();
    assert.strictEqual(made.length, 2);
    made.forEach((name) => write(path.join(copiesFolder(), "tmp", name), "left behind"));
    fs.rmSync(storedFile(CURRENT));

    await downloading({ ...mac, now: () => now }).download();

    assert.deepStrictEqual(temporaryFiles(), []);
  });
});

suite("cloudflared service: old copies and dispose", () => {
  setup(function () {
    needsPosix(this);
    makeStoredSandbox();
  });

  teardown(() => {
    removeSandbox();
    assert.deepStrictEqual(unchecked, [], "an unchecked stored file was run");
  });

  /** The version folders that are left, temporary files aside. */
  const versions = (): string[] => fs.readdirSync(copiesFolder()).filter((name) => name !== "tmp").sort();

  test("keeps the current copy and the newest other one, and leaves unlisted versions alone", async () => {
    [OLDER, OLDEST, WITHDRAWN].forEach((version) => store(version));
    const unlisted = store("2030.1.0", Buffer.from("a newer window's copy"));

    await downloading().download();

    assert.deepStrictEqual(versions(), [OLDER, CURRENT, "2030.1.0"]);
    assert.strictEqual(fs.readFileSync(unlisted, "utf8"), "a newer window's copy");
  });

  test("removes old copies when the current one was already there", async () => {
    [CURRENT, OLDER, OLDEST].forEach((version) => store(version));

    await downloading().download();

    assert.deepStrictEqual(versions(), [OLDER, CURRENT]);
  });

  test("does not keep a withdrawn or an altered copy in place of a good one", async () => {
    store(OLDER);
    store(OLDEST);
    await downloading({ releases: [release(CURRENT), release(OLDER, true), release(OLDEST)] }).download();
    assert.deepStrictEqual(versions(), [OLDEST, CURRENT]);

    store(OLDER, Buffer.from("something else"));
    await downloading().download();
    assert.deepStrictEqual(versions(), [OLDEST, CURRENT]);
  });

  test("keeps the good older copy when an altered newer one cannot be removed", async function () {
    if (process.getuid?.() === 0) {
      this.skip();
    }
    const altered = store(OLDER, Buffer.from("something else"));
    store(OLDEST);
    fs.chmodSync(path.dirname(altered), 0o500);
    try {
      assert.deepStrictEqual(await downloading().download(), copied());

      assert.deepStrictEqual(versions(), [OLDEST, OLDER, CURRENT]);
    } finally {
      fs.chmodSync(path.dirname(altered), 0o700);
    }
  });

  test("leaves a copy it cannot read, and keeps another beside it", async () => {
    unreadable.add(store(OLDER));
    store(OLDEST);
    store(WITHDRAWN);

    await downloading().download();

    assert.deepStrictEqual(versions(), [OLDEST, OLDER, CURRENT]);
  });

  test("removes only the program, not what else is in an old folder", async () => {
    store(OLDER);
    store(OLDEST);
    const note = write(path.join(path.dirname(storedFile(OLDEST)), "note.txt"), "not ours to remove");

    await downloading().download();

    assert.ok(!fs.existsSync(storedFile(OLDEST)));
    assert.ok(fs.existsSync(note));
  });

  test("removes nothing when the download fails", async () => {
    [OLDER, OLDEST, WITHDRAWN].forEach((version) => store(version));
    served = Buffer.alloc(asset(CURRENT).length, "x");

    await failsAs(downloading().download(), "mismatch");

    assert.deepStrictEqual(versions(), [WITHDRAWN, OLDEST, OLDER]);
  });

  test("goes by the list's order on a rollback, not by version number", async () => {
    // This release went back to the oldest version
    const releases = [release(OLDEST), release(CURRENT), release(OLDER)];
    store(CURRENT);
    const outdated = await downloading({ releases }).find();
    assert.strictEqual(outdated.kind === "found" && outdated.version, CURRENT);
    assert.strictEqual(outdated.kind === "found" && outdated.outdated, true);
    store(OLDER);
    served = asset(OLDEST);

    await downloading({ releases }).download();

    assert.deepStrictEqual(versions(), [OLDEST, CURRENT]);
  });

  test("offers the current version's build, and says once it is disposed", () => {
    const copies = checking();
    assert.deepStrictEqual(copies.offer, { version: CURRENT, bytes: asset(CURRENT).length });
    assert.strictEqual(checking({ arch: "mips" }).offer, undefined);
    assert.strictEqual(copies.disposed, false);

    copies.dispose();

    assert.strictEqual(copies.disposed, true);
  });

  test("rejects find and download after dispose, and runs nothing", async () => {
    store(CURRENT);
    const service = downloading();

    service.dispose();

    await failsAs(service.find(), "cancelled");
    await failsAs(service.download(), "cancelled");
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(urls, []);
  });

  test("runs and returns nothing when disposed during a lookup", async () => {
    store(CURRENT);
    const whileHashing: CloudflaredService = downloading({
      createReadStream: (file) => {
        whileHashing.dispose();
        return fs.createReadStream(file);
      },
    });
    await failsAs(whileHashing.find(), "cancelled");
    assert.deepStrictEqual(calls, []);

    const whileChecking = downloading();
    duringCheck = () => whileChecking.dispose();
    await failsAs(whileChecking.find(), "cancelled");

    // The same for the user's own
    const own = write(path.join(folder("a"), "cloudflared"), "2.0.0");
    const ownWhileChecking = downloading(onPath(path.dirname(own)));
    duringCheck = () => ownWhileChecking.dispose();
    await failsAs(ownWhileChecking.find(), "cancelled");
  });

  /** Everything under the sandbox but the storage folder: what each entry is and holds. */
  function outsideStorage(dir = sandbox): string[] {
    return fs.readdirSync(dir).sort().flatMap((name) => {
      const file = path.join(dir, name);
      if (file === storage) {
        return [];
      }
      const stats = fs.lstatSync(file);
      const holds = stats.isSymbolicLink()
        ? fs.readlinkSync(file)
        : stats.isFile()
          ? fs.readFileSync(file, "utf8")
          : "";
      const entry = `${file} ${stats.mode} ${stats.isDirectory() ? "" : stats.mtimeMs} ${holds}`;
      return stats.isDirectory() ? [entry, ...outsideStorage(file)] : [entry];
    });
  }

  test("writes and removes nothing outside its storage folder, succeeding or failing", async () => {
    const own = write(path.join(folder("home", "bin"), "cloudflared"), "broken");
    const theirs = write(path.join(folder("home", "other"), "cloudflared"), program(CURRENT));
    link(theirs, storedFile(CURRENT));
    store(OLDER, Buffer.from("something else"));
    [OLDEST, WITHDRAWN].forEach((version) => store(version));
    const env = { PATH: path.dirname(own), HOME: path.join(sandbox, "home") };
    const given = { ...env };
    const before = outsideStorage();
    const service = downloading({ env });

    await service.find();
    served = Buffer.from("not it");
    await failsAs(service.download(), "connection", "INCOMPLETE");
    served = asset(CURRENT);
    await service.download();
    await service.find();
    fs.writeFileSync(storedFile(CURRENT), "altered");
    await service.find();
    service.dispose();

    assert.deepStrictEqual(outsideStorage(), before);
    assert.deepStrictEqual(env, given);
  });
});

suite("the list Tunnelfy ships", () => {
  test("offers a version that is not withdrawn, with a complete build for each system", () => {
    const [current] = bundledList.releases as CloudflaredRelease[];

    assert.ok(!current.withdrawn, `${current.version} is offered but withdrawn`);
    assert.deepStrictEqual(
      Object.fromEntries(Object.entries(current.builds).map(([system, build]) => [system, build?.asset])),
      {
        "linux-x64": "cloudflared-linux-amd64",
        "linux-ia32": "cloudflared-linux-386",
        "linux-arm": "cloudflared-linux-armhf",
        "linux-arm64": "cloudflared-linux-arm64",
        "darwin-x64": "cloudflared-darwin-amd64.tgz",
        "darwin-arm64": "cloudflared-darwin-arm64.tgz",
        "win32-x64": "cloudflared-windows-amd64.exe",
        "win32-ia32": "cloudflared-windows-386.exe",
      },
    );
    for (const [system, build] of Object.entries(current.builds)) {
      assert.ok(build && build.size > 0, `${system}: no size`);
      assert.match(build.sha256, /^[0-9a-f]{64}$/, `${system}: sha256`);
      assert.match(build.programSha256, /^[0-9a-f]{64}$/, `${system}: programSha256`);
    }
  });
});
