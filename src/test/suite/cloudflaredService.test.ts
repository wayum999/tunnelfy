import * as assert from "assert";
import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";
import {
  CloudflaredRelease,
  CloudflaredService,
  CloudflaredServiceOptions,
  defaultKnownFolders,
  FindResult,
} from "../../services/cloudflared/CloudflaredService";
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

  test("reads Windows' Path and runs cloudflared.exe", async () => {
    write(path.join(folder("a"), "cloudflared"), "1.0.0");
    const exe = write(path.join(folder("b"), "cloudflared.exe"), "2.0.0", 0o644);

    const result = await service({
      platform: "win32",
      env: { Path: `${folder("a")};"${path.dirname(exe)}"` },
    }).find();

    assertFound(result, exe, "path", "2.0.0");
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

function release(version: string, withdrawn?: boolean): CloudflaredRelease {
  const builds: CloudflaredRelease["builds"] = {};
  for (const system of SYSTEMS) {
    const bytes = program(version, system);
    builds[system] = {
      asset: `cloudflared-${system}`,
      size: bytes.length,
      sha256: sha256(bytes),
      programSha256: sha256(bytes),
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
    const [area, version] = path.relative(storage, real).split(path.sep);
    if (area === "cloudflared") {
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
