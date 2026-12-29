import * as assert from "assert";
import * as crypto from "crypto";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import { PassThrough, Writable } from "stream";
import * as zlib from "zlib";
// The raw module object, to see what the default getter passes to it
import https = require("https");
import {
  CloudflaredDownloadError,
  CloudflaredDownloadErrorKind,
  errorCode,
  extractEntry,
  fetchToFile,
  HttpGet,
  HttpResponse,
  httpsGet,
  KINDS_WITH_CODE,
} from "../../services/cloudflared/cloudflaredDownload";

// Never asked for real: every request below goes to a fake getter
const URL_OF_FILE = "https://downloads.invalid/cloudflared";
const BODY = Buffer.from("a few bytes that stand in for cloudflared");

const sha256 = (data: Buffer): string => crypto.createHash("sha256").update(data).digest("hex");

/** A response as a getter hands it over: a stream with a status and headers. */
function response(
  status: number,
  body?: (stream: PassThrough) => void,
  headers: Record<string, string> = {},
): () => HttpResponse {
  return () => {
    const stream = Object.assign(new PassThrough(), { statusCode: status, headers });
    if (body) {
      body(stream);
    } else {
      stream.end();
    }
    return stream;
  };
}
const ok = (data = BODY) => response(200, (stream) => stream.end(data));
const redirect = (location: string, status = 302) => response(status, undefined, { location });

/** A getter that answers each request in turn: a response, a request error, or silence. */
function fakeGet(...replies: (ReturnType<typeof response> | Error | "silent")[]) {
  const urls: string[] = [];
  const destroyed: boolean[] = [];
  const get: HttpGet = (url, onResponse) => {
    const index = urls.push(url) - 1;
    destroyed.push(false);
    const request = Object.assign(new EventEmitter(), {
      destroy: () => {
        destroyed[index] = true;
      },
    });
    const reply = replies[Math.min(index, replies.length - 1)];
    if (reply instanceof Error) {
      setImmediate(() => request.emit("error", reply));
    } else if (reply !== "silent") {
      setImmediate(() => onResponse(reply()));
    }
    return request;
  };
  return { get, urls, destroyed };
}

/** Rejects with the given kind, and with a code or status wherever a message would show one. */
async function rejectsWith(
  promise: Promise<unknown>,
  kind: CloudflaredDownloadErrorKind,
  expected: { code?: string; status?: number } = {},
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CloudflaredDownloadError, String(error));
    assert.strictEqual(error.kind, kind, error.message);
    if (KINDS_WITH_CODE.includes(kind)) {
      assert.ok(error.code, `${kind} has no code`);
    }
    if (kind === "status") {
      assert.ok(error.status, "status has no status");
    }
    if (expected.code !== undefined) {
      assert.strictEqual(error.code, expected.code);
    }
    if (expected.status !== undefined) {
      assert.strictEqual(error.status, expected.status);
    }
    return true;
  });
}

suite("cloudflared download", () => {
  let folder: string;
  let target: string;

  const fetch = (get: HttpGet, overrides: object = {}, limits: object = {}) =>
    fetchToFile(URL_OF_FILE, target, { size: BODY.length, ...limits }, { httpGet: get, ...overrides });

  setup(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-download-"));
    target = path.join(folder, "download.part");
  });

  teardown(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test("writes the file and returns its size and checksum", async () => {
    const seen: number[] = [];
    const { get, urls } = fakeGet(
      response(200, (stream) => {
        stream.write(BODY.subarray(0, 10));
        stream.end(BODY.subarray(10));
      }),
    );

    const result = await fetch(get, { onProgress: (received: number) => seen.push(received) });

    assert.deepStrictEqual(result, { size: BODY.length, sha256: sha256(BODY) });
    assert.deepStrictEqual(fs.readFileSync(target), BODY);
    assert.deepStrictEqual(seen, [10, BODY.length]);
    assert.deepStrictEqual(urls, [URL_OF_FILE]);
    if (process.platform !== "win32") {
      assert.strictEqual(fs.statSync(target).mode & 0o777, 0o600);
    }
  });

  test("follows five redirects, absolute or relative", async () => {
    const { get, urls } = fakeGet(
      redirect("https://objects.invalid/a", 301),
      redirect("/b"),
      redirect("c", 303),
      redirect("https://other.invalid/d", 307),
      redirect("https://other.invalid/e", 308),
      ok(),
    );

    await fetch(get);

    assert.deepStrictEqual(urls.slice(1), [
      "https://objects.invalid/a",
      "https://objects.invalid/b",
      "https://objects.invalid/c",
      "https://other.invalid/d",
      "https://other.invalid/e",
    ]);
  });

  test("refuses a sixth redirect", async () => {
    const { get, urls } = fakeGet(redirect("/again"));

    await rejectsWith(fetch(get), "redirect");

    assert.strictEqual(urls.length, 6);
    assert.ok(!fs.existsSync(target));
  });

  test("refuses a redirect to http and never asks that address", async () => {
    const { get, urls } = fakeGet(redirect("http://objects.invalid/a"), ok());

    await rejectsWith(fetch(get), "redirect");

    assert.deepStrictEqual(urls, [URL_OF_FILE]);
  });

  test("refuses an address that is not HTTPS to begin with", async () => {
    const { get, urls } = fakeGet(ok());

    await rejectsWith(
      fetchToFile("http://downloads.invalid/x", target, { size: 1 }, { httpGet: get }),
      "redirect",
    );

    assert.strictEqual(urls.length, 0);
  });

  test("stops when more bytes arrive than the file has", async () => {
    const { get } = fakeGet(
      response(200, (stream) => {
        stream.write(BODY);
        // Never ends: only the size limit can finish this
        stream.write("one more");
      }),
    );

    await rejectsWith(fetch(get), "mismatch");

    assert.ok(fs.statSync(target).size <= BODY.length);
  });

  test("calls a short response incomplete, not a mismatch", async () => {
    const { get } = fakeGet(ok(BODY.subarray(0, 5)));

    await rejectsWith(fetch(get), "connection", { code: "INCOMPLETE" });
  });

  test("calls a response that is cut off incomplete", async () => {
    const { get } = fakeGet(
      response(200, (stream) => {
        stream.write(BODY.subarray(0, 5));
        setImmediate(() => stream.destroy());
      }),
    );

    await rejectsWith(fetch(get), "connection", { code: "INCOMPLETE" });
  });

  test("keeps the code of an error that ends a response", async () => {
    const { get } = fakeGet(
      response(200, (stream) => {
        stream.write(BODY.subarray(0, 5));
        setImmediate(() => stream.destroy(Object.assign(new Error("aborted"), { code: "ECONNRESET" })));
      }),
    );

    await rejectsWith(fetch(get), "connection", { code: "ECONNRESET" });
  });

  test("gives up when no response arrives within the idle limit", async () => {
    const { get, destroyed } = fakeGet("silent");

    await rejectsWith(fetch(get, {}, { idleMs: 50 }), "connection", { code: "ETIMEDOUT" });

    assert.deepStrictEqual(destroyed, [true]);
  });

  test("gives up when the data stops for longer than the idle limit", async () => {
    const { get } = fakeGet(response(200, (stream) => stream.write(BODY.subarray(0, 5))));

    await rejectsWith(fetch(get, {}, { idleMs: 50 }), "connection", { code: "ETIMEDOUT" });
  });

  test("keeps a slow download whose data never pauses for the idle limit", async () => {
    // Only the download's timers are faked: the streams and the file are real
    const clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let body: PassThrough;
    let sent = 0;
    const send = () => {
      body.write(BODY.subarray(sent, sent + 5));
      sent += 5;
      if (sent >= BODY.length) {
        body.end();
      }
    };
    const { get } = fakeGet(
      response(200, (stream) => {
        body = stream;
        send();
      }),
    );
    // Nine pieces, each 400 ms after the one before: 3.2 s in all, against a limit of 500 ms
    const onProgress = () => {
      if (sent < BODY.length) {
        setImmediate(() => {
          clock.tick(400);
          send();
        });
      }
    };
    try {
      const result = await fetch(get, { onProgress }, { idleMs: 500 });

      assert.strictEqual(result.size, BODY.length);
    } finally {
      clock.restore();
    }
  });

  test("uses an idle limit of 30 seconds when none is given", async () => {
    const delays: number[] = [];
    const original = global.setTimeout;
    (global as any).setTimeout = (handler: () => void, delay: number) => {
      delays.push(delay);
      return original(handler, delay);
    };
    try {
      await fetch(fakeGet(ok()).get);
    } finally {
      global.setTimeout = original;
    }
    assert.ok(delays.filter((delay) => delay === 30_000).length >= 2, delays.join(","));
  });

  test("makes no request when already cancelled", async () => {
    const { get, urls } = fakeGet(ok());

    await rejectsWith(fetch(get, { signal: AbortSignal.abort() }), "cancelled");

    assert.strictEqual(urls.length, 0);
  });

  test("aborts the request when cancelled before the response", async () => {
    const controller = new AbortController();
    const { get, destroyed } = fakeGet("silent");

    const pending = fetch(get, { signal: controller.signal });
    controller.abort();

    await rejectsWith(pending, "cancelled");
    assert.deepStrictEqual(destroyed, [true]);
  });

  test("aborts the response when cancelled while the file arrives", async () => {
    const controller = new AbortController();
    let stream: PassThrough | undefined;
    const { get } = fakeGet(
      response(200, (opened) => {
        stream = opened;
        opened.write(BODY.subarray(0, 5));
      }),
    );

    const pending = fetch(get, { signal: controller.signal, onProgress: () => controller.abort() });

    await rejectsWith(pending, "cancelled");
    assert.ok(stream?.destroyed);
  });

  test("has closed the file by the time it fails, so the caller can remove it", async () => {
    // The 50 ms start with their own attempt: begun here, they can be over before its file is opened
    const attempts: [() => object, (stream: PassThrough) => void][] = [
      [() => ({}), (stream) => stream.end(Buffer.concat([BODY, BODY]))],
      [() => ({}), (stream) => stream.end(BODY.subarray(0, 5))],
      [() => ({ signal: AbortSignal.timeout(50) }), (stream) => stream.write(BODY.subarray(0, 5))],
    ];
    for (const [deps, body] of attempts) {
      let file: fs.WriteStream | undefined;
      const createWriteStream = (name: string, options: { flags: string; mode: number }) =>
        (file = fs.createWriteStream(name, options));
      fs.rmSync(target, { force: true });

      await assert.rejects(fetch(fakeGet(response(200, body)).get, { ...deps(), createWriteStream }));

      assert.strictEqual(file?.closed, true);
    }
  });

  test("reports a 407 response as the proxy asking for a sign-in", async () => {
    await rejectsWith(fetch(fakeGet(response(407)).get), "proxy", { status: 407 });
  });

  test("reports every request error as a failed connection, whatever its message says", async () => {
    for (const port of ["4070", "407"]) {
      const message = `connect ECONNREFUSED 10.0.0.5:${port}`;
      const coded = Object.assign(new Error(message), { code: "ECONNREFUSED" });

      await rejectsWith(fetch(fakeGet(coded).get), "connection", { code: "ECONNREFUSED" });
      await rejectsWith(fetch(fakeGet(new Error(message)).get), "connection", { code: "unknown error" });
    }
  });

  test("reports a getter that throws as a failed connection", async () => {
    const get: HttpGet = () => {
      throw Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" });
    };

    await rejectsWith(fetch(get), "connection", { code: "ERR_INVALID_URL" });
  });

  test("gives the status of any other answer", async () => {
    for (const status of [404, 500, 206, 302]) {
      await rejectsWith(fetch(fakeGet(response(status)).get), "status", { status });
    }
  });

  test("reports a full disk, and any other write failure as storage with its code", async () => {
    const failing = (code: string) => () =>
      new Writable({ write: (_chunk, _encoding, done) => done(Object.assign(new Error(code), { code })) });

    await rejectsWith(fetch(fakeGet(ok()).get, { createWriteStream: failing("ENOSPC") }), "disk-full");
    await rejectsWith(fetch(fakeGet(ok()).get, { createWriteStream: failing("EROFS") }), "storage", {
      code: "EROFS",
    });

    fs.writeFileSync(target, "already here");
    await rejectsWith(fetch(fakeGet(ok()).get), "storage", { code: "EEXIST" });
    assert.strictEqual(fs.readFileSync(target, "utf8"), "already here");
  });

  test("takes a code from the error, else its name, and never leaves one empty", () => {
    assert.strictEqual(errorCode(Object.assign(new Error("x"), { code: "EPROTO" })), "EPROTO");
    assert.strictEqual(errorCode(new RangeError("x")), "RangeError");
    assert.strictEqual(errorCode(new Error("x")), "unknown error");
    assert.strictEqual(errorCode(Object.assign(new Error("x"), { code: "" })), "unknown error");
    assert.strictEqual(errorCode(undefined), "unknown error");
    for (const kind of KINDS_WITH_CODE) {
      assert.strictEqual(new CloudflaredDownloadError(kind).code, "unknown error", kind);
    }
  });

  test("asks Node https with no agent and no options", () => {
    const original = https.get;
    const calls: unknown[][] = [];
    (https as any).get = (...args: unknown[]) => {
      calls.push(args);
      return new EventEmitter();
    };
    const onResponse = () => {};
    try {
      httpsGet(URL_OF_FILE, onResponse);
    } finally {
      (https as any).get = original;
    }
    assert.deepStrictEqual(calls, [[URL_OF_FILE, onResponse]]);
  });

  suite("macOS archive", () => {
    const PROGRAM = crypto.randomBytes(100_000);

    function entry(name: string, data: Buffer, type = "0", prefix = ""): Buffer {
      const header = Buffer.alloc(512);
      header.write(name, 0);
      header.write("0000755\0", 100);
      header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
      header.write(type, 156);
      header.write("ustar\u000000", 257);
      header.write(prefix, 345);
      return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
    }
    const tgz = (...entries: Buffer[]) => zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

    async function extract(bytes: Buffer) {
      const archive = path.join(folder, "archive.part");
      fs.writeFileSync(archive, bytes);
      return extractEntry(archive, "cloudflared", target);
    }

    test("writes the program to the path given and returns its checksum", async () => {
      const result = await extract(tgz(entry("cloudflared", PROGRAM)));

      assert.deepStrictEqual(result, { size: PROGRAM.length, sha256: sha256(PROGRAM) });
      assert.deepStrictEqual(fs.readFileSync(target), PROGRAM);
      assert.deepStrictEqual(fs.readdirSync(folder).sort(), ["archive.part", "download.part"]);
      if (process.platform !== "win32") {
        assert.strictEqual(fs.statSync(target).mode & 0o777, 0o600);
      }
    });

    const good = () => entry("cloudflared", PROGRAM);
    const refused: [string, () => Buffer][] = [
      ["without the program", () => tgz(entry("README.md", PROGRAM))],
      ["with nothing in it", () => tgz()],
      ["with a symbolic link", () => tgz(entry("cloudflared", Buffer.from("x"), "2"))],
      ["with a hard link", () => tgz(entry("cloudflared", Buffer.from("x"), "1"))],
      ["with a folder", () => tgz(entry("cloudflared", Buffer.from("x"), "5"))],
      ["with a relative path", () => tgz(entry("../cloudflared", PROGRAM))],
      ["with a path into a folder", () => tgz(entry("bin/cloudflared", PROGRAM))],
      ["with an absolute path", () => tgz(entry("/cloudflared", PROGRAM))],
      ["with a path in the prefix field", () => tgz(entry("cloudflared", PROGRAM, "0", ".."))],
      ["with an extended header before the program", () => tgz(entry("cloudflared", Buffer.from("x"), "x"), good())],
      ["with a second entry", () => tgz(good(), entry("cloudflared", Buffer.from("x")))],
      ["with an entry after the end blocks", () => tgz(good(), Buffer.alloc(1024), entry("x", PROGRAM))],
      ["with an empty program", () => tgz(entry("cloudflared", Buffer.alloc(0)))],
      ["cut off inside the program", () => zlib.gzipSync(good().subarray(0, 5000))],
      ["that is not gzip", () => good()],
      ["whose gzip stream is cut off", () => tgz(good()).subarray(0, 5000)],
    ];

    for (const [what, archive] of refused) {
      test(`refuses an archive ${what}`, async () => {
        await rejectsWith(extract(archive()), "mismatch");

        assert.ok(!fs.readdirSync(folder).some((name) => !["archive.part", "download.part"].includes(name)));
      });
    }

    test("reports an archive that cannot be read, and a program that cannot be written", async () => {
      await rejectsWith(extractEntry(path.join(folder, "absent"), "cloudflared", target), "storage", {
        code: "ENOENT",
      });

      fs.rmSync(target, { force: true });
      fs.writeFileSync(target, "already here");
      await rejectsWith(extract(tgz(good())), "storage", { code: "EEXIST" });
      assert.strictEqual(fs.readFileSync(target, "utf8"), "already here");
    });
  });
});
