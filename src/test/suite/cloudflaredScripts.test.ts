import * as assert from "assert";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as zlib from "zlib";

const repoRoot = path.resolve(__dirname, "../../../..");
// The maintainer scripts are plain JavaScript and are never shipped, so they are loaded by path
const updater = require(path.join(repoRoot, "scripts", "update-cloudflared.js"));
const ageCheck = require(path.join(repoRoot, "scripts", "check-cloudflared-age.js"));

const sha256 = (data: Buffer): string => crypto.createHash("sha256").update(data).digest("hex");

/** A one-entry ustar archive, gzipped, as Cloudflare ships the macOS builds. */
function tgz(name: string, data: Buffer, type = "0"): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write("0000755\0", 100);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write(type, 156);
  header.write("ustar\u000000", 257);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return zlib.gzipSync(Buffer.concat([header, data, padding, Buffer.alloc(1024)]));
}

/** A release as GitHub describes it, with a few bytes standing in for each build. */
function fakeRelease(version: string, publishedAt: string) {
  const files = new Map<string, Buffer>();
  const programs = new Map<string, Buffer>();
  for (const file of Object.values(updater.BUILDS) as string[]) {
    const program = Buffer.from(`fake program ${file} ${version}`);
    programs.set(file, program);
    files.set(file, file.endsWith(".tgz") ? tgz("cloudflared", program) : program);
  }
  const digests = new Map([...files].map(([file, data]) => [file, sha256(data)]));
  // The notes give the checksum of the program, which on macOS is not that of the archive
  const notes = new Map([...programs].map(([file, data]) => [file, sha256(data)]));
  return { version, publishedAt, files, digests, notes };
}
type FakeRelease = ReturnType<typeof fakeRelease>;

function fakes(release: FakeRelease) {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const folders = new Set<string>();
  return {
    requests,
    folders,
    fetch: async (url: string, options: { headers: Record<string, string> }) => {
      requests.push({ url, headers: options.headers });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: release.version,
          published_at: release.publishedAt,
          body: ["### SHA256 Checksums:", "```", ...[...release.notes].map(([f, s]) => `${f}: ${s}`), "```"].join("\r\n"),
          assets: [...release.files.keys()].map((name) => ({
            name,
            digest: release.digests.has(name) ? `sha256:${release.digests.get(name)}` : null,
          })),
        }),
      };
    },
    download: async (url: string, destination: string) => {
      requests.push({ url, headers: {} });
      folders.add(path.dirname(destination));
      fs.writeFileSync(destination, release.files.get(path.basename(destination))!);
    },
    log: () => {},
  };
}

suite("cloudflared update command", () => {
  const OLD = fakeRelease("2026.11.0", "2026-11-03T10:00:00Z");
  const NEW = fakeRelease("2026.12.2", "2026-12-17T17:26:42Z");
  const LINUX = "cloudflared-linux-amd64";
  const MAC = "cloudflared-darwin-arm64.tgz";
  let folder: string;
  let listPath: string;

  const readList = () => JSON.parse(fs.readFileSync(listPath, "utf8"));
  const update = (release: FakeRelease, overrides: object = {}) =>
    updater.updateCloudflared({ version: release.version, listPath, ...fakes(release), ...overrides });

  /** A copy of NEW that one test may damage. */
  const damaged = (): FakeRelease => ({
    ...NEW,
    files: new Map(NEW.files),
    digests: new Map(NEW.digests),
    notes: new Map(NEW.notes),
  });

  /** The command fails, names the file and leaves the list byte for byte as it was. */
  async function assertRefused(release: FakeRelease, message: RegExp, overrides: object = {}): Promise<void> {
    const before = fs.readFileSync(listPath, "utf8");
    await assert.rejects(update(release, overrides), message);
    assert.strictEqual(fs.readFileSync(listPath, "utf8"), before);
  }

  /** GitHub's answer about NEW, with its status or the release it describes changed by a test */
  const answering =
    (answer: { ok?: boolean; status?: number }, described: (release: any) => object = (release) => release) =>
    async (url: string, options: { headers: Record<string, string> }) => {
      const real = await fakes(NEW).fetch(url, options);
      const release = await real.json();
      return { ...real, ...answer, json: async () => described(release) };
    };

  setup(async () => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-scripts-"));
    listPath = path.join(folder, "cloudflaredReleases.json");
    await update(OLD);
  });

  teardown(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test("adds a second version in front and keeps the first", async () => {
    const first = readList().releases[0];

    await update(NEW);

    const { releases } = readList();
    assert.deepStrictEqual(releases.map((entry: any) => entry.version), ["2026.12.2", "2026.11.0"]);
    assert.deepStrictEqual(releases[1], first);
    assert.strictEqual(releases[0].publishedAt, "2026-12-17T17:26:42Z");
    assert.deepStrictEqual(Object.keys(releases[0].builds), Object.keys(updater.BUILDS));
    assert.deepStrictEqual(releases[0].builds["linux-x64"], {
      asset: LINUX,
      size: NEW.files.get(LINUX)!.length,
      sha256: NEW.digests.get(LINUX),
      programSha256: NEW.digests.get(LINUX),
    });
  });

  test("passes a macOS archive whose own hash is not in the notes", async () => {
    assert.ok(![...NEW.notes.values()].includes(NEW.digests.get(MAC)!));

    await update(NEW);

    const build = readList().releases[0].builds["darwin-arm64"];
    assert.strictEqual(build.sha256, NEW.digests.get(MAC));
    assert.strictEqual(build.programSha256, NEW.notes.get(MAC));
    assert.notStrictEqual(build.sha256, build.programSha256);
  });

  test("reads anonymously, from the release page, into a temporary folder it then removes", async () => {
    const seen = fakes(NEW);

    await updater.updateCloudflared({ version: NEW.version, listPath, ...seen });

    assert.deepStrictEqual(seen.requests.map((request) => request.url), [
      "https://api.github.com/repos/cloudflare/cloudflared/releases/tags/2026.12.2",
      ...Object.values(updater.BUILDS).map(
        (file) => `https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/${file}`,
      ),
    ]);
    for (const request of seen.requests) {
      assert.ok(!Object.keys(request.headers).some((name) => name.toLowerCase() === "authorization"));
    }
    assert.strictEqual(seen.folders.size, 1);
    const [used] = seen.folders;
    assert.ok(used.startsWith(os.tmpdir()) && !fs.existsSync(used));
  });

  test("refuses a download that differs from GitHub's digest", async () => {
    const release = damaged();
    release.digests.set(LINUX, sha256(Buffer.from("something else")));

    await assertRefused(release, /cloudflared-linux-amd64: .*digest/);
  });

  test("refuses a download that differs from the release notes", async () => {
    const release = damaged();
    release.notes.set(LINUX, sha256(Buffer.from("something else")));

    await assertRefused(release, /cloudflared-linux-amd64: .*release notes/);
  });

  test("refuses a macOS program that differs from the release notes", async () => {
    const release = damaged();
    release.notes.set(MAC, release.digests.get(MAC)!);

    await assertRefused(release, /cloudflared-darwin-arm64\.tgz: .*release notes/);
  });

  test("refuses a release with a file missing", async () => {
    const release = damaged();
    release.files.delete("cloudflared-windows-386.exe");

    await assertRefused(release, /cloudflared-windows-386\.exe: the release has no such file/);
  });

  test("refuses a file without a digest", async () => {
    const release = damaged();
    release.digests.delete(LINUX);

    await assertRefused(release, /cloudflared-linux-amd64: GitHub gives no SHA-256 digest/);
  });

  test("refuses a file without a checksum in the notes", async () => {
    const release = damaged();
    release.notes.delete(MAC);

    await assertRefused(release, /cloudflared-darwin-arm64\.tgz: the release notes give no checksum/);
  });

  test("refuses a macOS archive that does not hold the program", async () => {
    for (const archive of [tgz("other", Buffer.from("x")), tgz("cloudflared", Buffer.from("x"), "2")]) {
      const release = damaged();
      release.files.set(MAC, archive);
      release.digests.set(MAC, sha256(archive));

      await assertRefused(release, /cloudflared-darwin-arm64\.tgz: the archive/);
    }
  });

  test("refuses release notes that give two checksums for one file", async () => {
    // The right one comes last, so it is the one that would win
    const wrong = `${LINUX}: ${sha256(Buffer.from("something else"))}`;
    const fetch = answering({}, (release) => ({ ...release, body: `${wrong}\r\n${release.body}` }));

    await assertRefused(NEW, /cloudflared-linux-amd64: the release notes give two different checksums/, { fetch });
  });

  test("refuses a macOS archive that holds more than the program", async () => {
    const release = damaged();
    // The program as published, followed by a second entry where only zeros may follow
    const program = zlib.gunzipSync(release.files.get(MAC)!).subarray(0, -1024);
    const archive = zlib.gzipSync(Buffer.concat([program, zlib.gunzipSync(tgz("extra", Buffer.from("x")))]));
    release.files.set(MAC, archive);
    release.digests.set(MAC, sha256(archive));

    await assertRefused(release, /cloudflared-darwin-arm64\.tgz: the archive holds more than the program/);
  });

  test("refuses a release that GitHub does not answer with success", async () => {
    await assertRefused(NEW, /Release 2026\.12\.2: GitHub answered 404/, {
      fetch: answering({ ok: false, status: 404 }),
    });
  });

  test("refuses a release whose tag is not the version asked for", async () => {
    const fetch = answering({}, (release) => ({ ...release, tag_name: "2026.12.1" }));

    await assertRefused(NEW, /Release 2026\.12\.2: GitHub's answer does not describe that release/, { fetch });
  });

  test("refuses a download that was redirected to an address that is not HTTPS", async () => {
    // The command's own downloader, over a fetch that answers as if it had followed the redirect
    const redirected = sinon.stub(globalThis, "fetch").callsFake(async (input) => {
      const file = path.basename(String(input));
      const body = new Response(NEW.files.get(file)).body;
      return { ok: true, status: 200, url: `http://downloads.invalid/${file}`, body } as Response;
    });
    try {
      await assertRefused(
        NEW,
        /cloudflared-linux-amd64: the download failed: redirected to an address that is not HTTPS/,
        { download: undefined },
      );
    } finally {
      redirected.restore();
    }
  });

  test("leaves the list unchanged when a download fails", async () => {
    const before = fs.readFileSync(listPath, "utf8");

    await assert.rejects(
      update(NEW, { download: async () => Promise.reject(new Error("socket hang up")) }),
      /cloudflared-linux-amd64: the download failed: socket hang up/,
    );
    assert.strictEqual(fs.readFileSync(listPath, "utf8"), before);
  });

  test("refuses a bad version string before asking anything", async () => {
    const before = fs.readFileSync(listPath, "utf8");
    for (const version of ["", "latest", "2026.12", "v2026.12.2", "2026.12.2/../x", "2026.12.2\n"]) {
      const seen = fakes(NEW);

      await assert.rejects(
        updater.updateCloudflared({ version, listPath, ...seen }),
        /is not a cloudflared version/,
        JSON.stringify(version),
      );
      assert.strictEqual(seen.requests.length, 0);
    }
    assert.strictEqual(fs.readFileSync(listPath, "utf8"), before);
  });

  suite("withdrawal and re-adding", () => {
    // Added after OLD in an order that differs from the order of their numbers
    const OLDEST = fakeRelease("2026.9.1", "2026-09-02T10:00:00Z");
    const MIDDLE = fakeRelease("2026.10.0", "2026-10-06T10:00:00Z");
    let output: string[];

    const listed = () => readList().releases.map((entry: any) => entry.version);
    const run = (args: string[], overrides: object = {}) =>
      updater.main(args, {
        listPath,
        log: (line: string) => output.push(line),
        fetch: async () => assert.fail("withdrawing asked GitHub"),
        download: async () => assert.fail("withdrawing downloaded a file"),
        ...overrides,
      });

    async function assertCommandRefused(args: string[], message: RegExp): Promise<void> {
      const before = fs.readFileSync(listPath, "utf8");
      await assert.rejects(run(args), message);
      assert.strictEqual(fs.readFileSync(listPath, "utf8"), before);
    }

    setup(async () => {
      output = [];
      await update(OLDEST);
      await update(MIDDLE);
      await update(NEW);
      assert.deepStrictEqual(listed(), ["2026.12.2", "2026.10.0", "2026.9.1", "2026.11.0"]);
    });

    test("marks only the named version and prints the older ones still allowed", async () => {
      const before = readList().releases;

      await run(["--withdraw", "2026.11.0"]);

      const after = readList().releases;
      assert.deepStrictEqual(
        after,
        before.map((entry: any) => (entry.version === "2026.11.0" ? { ...entry, withdrawn: true } : entry)),
      );
      assert.ok(output.includes(
        "Older versions that are still allowed: 2026.10.0, 2026.9.1. Withdraw each one that has the flaw.",
      ), output.join("\n"));
    });

    test("does not name a version that is already withdrawn", async () => {
      await run(["--withdraw", "2026.9.1"]);
      assert.ok(output.includes("No older listed version is still allowed."), output.join("\n"));

      output = [];
      await run(["--withdraw", "2026.11.0"]);

      assert.ok(output.some((line) => line.startsWith("Older versions that are still allowed: 2026.10.0.")));
      assert.deepStrictEqual(
        readList().releases.map((entry: any) => Boolean(entry.withdrawn)),
        [false, false, true, true],
      );
    });

    test("refuses to withdraw the current version", async () => {
      await assertCommandRefused(["--withdraw", "2026.12.2"], /2026\.12\.2 is the current version/);
    });

    test("refuses to withdraw a version that is not listed", async () => {
      await assertCommandRefused(["--withdraw", "2026.8.0"], /2026\.8\.0 is not in the list/);
    });

    test("refuses arguments it does not know", async () => {
      for (const args of [[], ["--withdraw"], ["--help"], ["2026.12.2", "2026.11.0"]]) {
        await assertCommandRefused(args, /Usage/);
      }
    });

    test("keeps one entry, in front, when a listed version is run again", async () => {
      const before = readList().releases;

      await run(["2026.11.0"], fakes(OLD));

      assert.deepStrictEqual(listed(), ["2026.11.0", "2026.12.2", "2026.10.0", "2026.9.1"]);
      assert.deepStrictEqual(readList().releases[0], before[3]);
    });

    test("checks a listed version again before moving it", async () => {
      const release = { ...OLD, digests: new Map(OLD.digests) };
      release.digests.set(LINUX, sha256(Buffer.from("something else")));

      await assertRefused(release, /cloudflared-linux-amd64: .*digest/);
    });

    suite("refuses a listed version that is no longer as listed:", () => {
      /** OLD with one file replaced, and everything published about it in agreement */
      function replaced(file: string, program: Buffer): FakeRelease {
        const data = file.endsWith(".tgz") ? tgz("cloudflared", program) : program;
        return {
          ...OLD,
          files: new Map(OLD.files).set(file, data),
          digests: new Map(OLD.digests).set(file, sha256(data)),
          notes: new Map(OLD.notes).set(file, sha256(program)),
        };
      }
      /** The list with the entry for OLD changed, as if it had been listed that way */
      function listedWith(change: (entry: any) => void): void {
        const list = readList();
        change(list.releases.find((entry: any) => entry.version === OLD.version));
        fs.writeFileSync(listPath, JSON.stringify(list));
      }
      const last = "cloudflared-windows-386.exe";

      test("a checksum", async () => {
        const program = Buffer.from(OLD.files.get(last)!);
        program[0] ^= 1;

        await assertRefused(replaced(last, program), /^Error: cloudflared-windows-386\.exe: sha256 is /);
      });

      test("the checksum of the program in an archive", async () => {
        listedWith((entry) => (entry.builds["darwin-arm64"].programSha256 = sha256(Buffer.from("another"))));

        await assertRefused(OLD, /^Error: cloudflared-darwin-arm64\.tgz: programSha256 is /);
      });

      test("a size", async () => {
        const program = Buffer.concat([OLD.files.get(LINUX)!, Buffer.from("more")]);

        await assertRefused(replaced(LINUX, program), /^Error: cloudflared-linux-amd64: size is /);
      });

      test("a file name", async () => {
        listedWith((entry) => (entry.builds["linux-x64"].asset = "cloudflared-linux-x64"));

        await assertRefused(OLD, /^Error: cloudflared-linux-amd64: asset is /);
      });

      test("the publication date", async () => {
        await assertRefused(
          { ...OLD, publishedAt: "2026-11-04T10:00:00Z" },
          /^Error: 2026\.11\.0: publishedAt is 2026-11-04T10:00:00Z, but 2026-11-03T10:00:00Z in the list/,
        );
      });

      test("the builds", async () => {
        const asListed = fs.readFileSync(listPath, "utf8");
        listedWith((entry) => delete entry.builds["linux-ia32"]);
        await assertRefused(OLD, /^Error: cloudflared-linux-386: 2026\.11\.0 is listed with no build for linux-ia32/);

        fs.writeFileSync(listPath, asListed);
        listedWith((entry) => (entry.builds["linux-mips"] = { asset: "cloudflared-linux-mips" }));
        await assertRefused(OLD, /^Error: cloudflared-linux-mips: 2026\.11\.0 has no build for linux-mips/);
      });
    });

    test("cannot make a withdrawn version current", async () => {
      await run(["--withdraw", "2026.11.0"]);
      const before = fs.readFileSync(listPath, "utf8");
      const seen = fakes(OLD);

      await assert.rejects(run(["2026.11.0"], seen), /2026\.11\.0 is withdrawn/);

      assert.strictEqual(seen.requests.length, 0);
      assert.strictEqual(fs.readFileSync(listPath, "utf8"), before);
    });
  });

  test("has a package script", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    assert.strictEqual(manifest.scripts["cloudflared:update"], "node scripts/update-cloudflared.js");
  });
});

suite("cloudflared release age check", () => {
  let folder: string;
  let listPath: string;

  const write = (list: object) => fs.writeFileSync(listPath, JSON.stringify(list));
  const check = (now: string) => ageCheck.checkCloudflaredAge({ listPath, now: new Date(now) });
  const lines = (file: string) =>
    fs.readFileSync(path.join(repoRoot, file), "utf8").split("\n").map((line) => line.trim());

  setup(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-age-"));
    listPath = path.join(folder, "cloudflaredReleases.json");
    write({
      releases: [
        { version: "2026.12.2", publishedAt: "2026-12-17T17:26:42Z" },
        { version: "2025.1.0", publishedAt: "2025-01-05T00:00:00Z" },
      ],
    });
  });

  teardown(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test("passes just under nine months after publication", () => {
    assert.strictEqual(check("2027-09-17T17:26:41Z"), "2026.12.2");
    assert.strictEqual(check("2027-09-17T17:26:42Z"), "2026.12.2");
  });

  test("fails just over nine months after publication and names the update command", () => {
    assert.throws(
      () => check("2027-09-17T17:26:43Z"),
      /2026\.12\.2 was published on 2026-12-17.*npm run cloudflared:update/,
    );
  });

  test("counts to the end of a shorter month", () => {
    write({ releases: [{ version: "2026.5.0", publishedAt: "2026-05-31T12:00:00Z" }] });

    assert.strictEqual(check("2027-02-28T12:00:00Z"), "2026.5.0");
    assert.throws(() => check("2027-03-01T00:00:00Z"), /more than 9 months ago/);
  });

  test("fails when the age cannot be told", () => {
    for (const list of [{ releases: [] }, { releases: [{ version: "2026.12.2" }] }]) {
      write(list);
      assert.throws(() => check("2027-01-01T00:00:00Z"), /no publication date/);
    }
  });

  test("gives the exit status the release relies on", () => {
    const quiet = { listPath, log: () => {}, error: () => {} };

    assert.strictEqual(ageCheck.main({ ...quiet, now: new Date("2027-01-01T00:00:00Z") }), 0);
    assert.strictEqual(ageCheck.main({ ...quiet, now: new Date("2027-12-01T00:00:00Z") }), 1);
  });

  test("the publish script checks the age before it merges", () => {
    const script = lines("scripts/merge-to-main-publish.sh");
    const tests = script.indexOf("run_tests || exit 1");
    const age = script.indexOf("npm run cloudflared:age || exit 1");
    const merge = script.indexOf('merge_branch "$CURRENT_BRANCH" "main" || exit 1');

    assert.ok(tests >= 0 && merge >= 0, "the publish script no longer has the expected steps");
    assert.ok(age > tests && age < merge, "the age check does not run between the tests and the merge");
  });

  test("CI checks the age only for pull requests to main", () => {
    const workflow = lines(".github/workflows/ci.yml");
    const run = workflow.indexOf("run: npm run cloudflared:age");

    assert.ok(run > 0, "CI does not run the age check");
    assert.strictEqual(
      workflow[run - 1],
      "if: github.event_name == 'pull_request' && github.base_ref == 'main'",
    );
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    assert.strictEqual(manifest.scripts["cloudflared:age"], "node scripts/check-cloudflared-age.js");
  });
});

suite("real download job", () => {
  /** The workflow without its comments and empty lines, indentation kept */
  const workflow = fs
    .readFileSync(path.join(repoRoot, ".github", "workflows", "real-download.yml"), "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith("#"));

  /** What stands under a top-level key */
  function under(key: string): string[] {
    const start = workflow.indexOf(`${key}:`);
    assert.ok(start >= 0, `the workflow has no ${key}`);
    const rest = workflow.slice(start + 1);
    const end = rest.findIndex((line) => !line.startsWith(" "));
    return end < 0 ? rest : rest.slice(0, end);
  }

  /** How the compiled suite registers itself when the variable has this value */
  function registration(asked: string | undefined): string[] {
    const file = require.resolve("./realDownload.test");
    const globals = globalThis as unknown as { suite: unknown };
    const { suite: realSuite } = globals;
    const loaded = require.cache[file];
    const before = process.env.TUNNELFY_REAL_DOWNLOAD;
    const calls: string[] = [];
    const record = (how: string) => (title: string) => {
      calls.push(`${how} ${title}`);
    };
    const setVariable = (value: string | undefined) => {
      if (value === undefined) {
        delete process.env.TUNNELFY_REAL_DOWNLOAD;
      } else {
        process.env.TUNNELFY_REAL_DOWNLOAD = value;
      }
    };
    try {
      setVariable(asked);
      globals.suite = Object.assign(record("run"), { skip: record("skip") });
      delete require.cache[file];
      require(file);
    } finally {
      globals.suite = realSuite;
      setVariable(before);
      delete require.cache[file];
      if (loaded) {
        require.cache[file] = loaded;
      }
    }
    return calls;
  }

  test("starts only on a push to a real-download/ branch", () => {
    assert.strictEqual(workflow.filter((line) => /^["']?on["']?\s*:/.test(line)).length, 1);
    assert.deepStrictEqual(under("on"), ["  push:", '    branches: ["real-download/**"]']);
  });

  test("can only read the repository and is given no secret", () => {
    assert.deepStrictEqual(under("permissions"), ["  contents: read"]);
    assert.strictEqual(workflow.filter((line) => /^\s*permissions\s*:/.test(line)).length, 1);
    assert.deepStrictEqual(
      workflow.filter((line) => /secrets|github\.token/i.test(line)),
      [],
    );
  });

  test("runs the real suite on Windows and macOS, within a time limit, and demands its result", () => {
    const text = workflow.map((line) => line.trim());
    for (const line of [
      "os: [windows-latest, macos-latest]",
      'TUNNELFY_REAL_DOWNLOAD: "1"',
      'TUNNELFY_NETWORK_TESTS: "1"',
      "npx vscode-test --run out/test/test/suite/realDownload.test.js 2>&1 | tee real-download.log",
      'grep -q "real-download: PASSED" real-download.log',
    ]) {
      assert.ok(text.includes(line), line);
    }
    assert.ok(text.some((line) => /^timeout-minutes: \d+$/.test(line)), "no time limit");
  });

  test("the default run skips the suite, which runs only when asked for", () => {
    assert.deepStrictEqual(registration(undefined), ["skip Real download"]);
    assert.deepStrictEqual(registration("0"), ["skip Real download"]);
    assert.deepStrictEqual(registration("1"), ["run Real download"]);
  });
});
