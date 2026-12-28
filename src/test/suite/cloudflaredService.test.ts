import * as assert from "assert";
import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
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
    const stored = write(path.join(storage, "cloudflared", CURRENT, "cloudflared"), "1.0.0");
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

      assert.strictEqual(result.kind, "missing");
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
