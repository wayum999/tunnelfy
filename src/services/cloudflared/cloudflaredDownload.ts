/**
 * Transport for the cloudflared download, and nothing else: one HTTPS request with its redirect,
 * size and idle-time rules, and one program out of a macOS `.tgz`. It decides nothing about which
 * file may be run; the caller compares the checksums returned here with the built-in list.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as https from "https";
import type { IncomingHttpHeaders } from "http";
import { pipeline, Readable, Transform, TransformCallback } from "stream";
import * as zlib from "zlib";

export type CloudflaredDownloadErrorKind =
  | "mismatch"
  | "connection"
  | "proxy"
  | "status"
  | "redirect"
  | "disk-full"
  | "storage"
  | "store-failed"
  | "unreadable"
  | "cannot-run"
  | "cancelled"
  | "other";

/** The kinds whose message shows a code, so they never go without one. */
export const KINDS_WITH_CODE: readonly CloudflaredDownloadErrorKind[] = [
  "connection",
  "storage",
  "store-failed",
  "unreadable",
  "cannot-run",
  "other",
];

export const UNKNOWN_CODE = "unknown error";

/** The error's own code, else its name where that says more than `Error`. */
export function errorCode(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  if ((typeof code === "string" && code) || typeof code === "number") {
    return String(code);
  }
  return typeof name === "string" && name && name !== "Error" ? name : UNKNOWN_CODE;
}

export class CloudflaredDownloadError extends Error {
  readonly code?: string;
  readonly status?: number;
  /** What was thrown underneath. Its text goes nowhere but the log, and there only for `storage`. */
  readonly cause?: unknown;

  constructor(
    readonly kind: CloudflaredDownloadErrorKind,
    details: { code?: string; status?: number; cause?: unknown } = {},
  ) {
    const code = details.code || (KINDS_WITH_CODE.includes(kind) ? UNKNOWN_CODE : undefined);
    const shown = details.status ?? code;
    super(`cloudflared download failed: ${kind}${shown === undefined ? "" : ` (${shown})`}`);
    this.name = "CloudflaredDownloadError";
    this.code = code;
    this.status = details.status;
    this.cause = details.cause;
  }
}

export type HttpResponse = Readable & { statusCode?: number; headers: IncomingHttpHeaders };

export interface HttpRequest {
  on(event: "error", listener: (error: Error) => void): unknown;
  destroy(): unknown;
}

export type HttpGet = (url: string, onResponse: (response: HttpResponse) => void) => HttpRequest;

/** Passes no agent, so VS Code's proxy and certificate settings apply to the request. */
export const httpsGet: HttpGet = (url, onResponse) => https.get(url, onResponse);

type FileOptions = { flags: string; mode: number };

export interface FileDeps {
  createReadStream?: (file: string) => NodeJS.ReadableStream;
  createWriteStream?: (file: string, options: FileOptions) => NodeJS.WritableStream;
}

export interface FetchDeps extends FileDeps {
  httpGet?: HttpGet;
  signal?: AbortSignal;
  /** Called with the number of bytes received so far. */
  onProgress?: (received: number) => void;
}

export interface FetchLimits {
  /** The size the built-in list gives: more is refused, less is an incomplete response. */
  size: number;
  idleMs?: number;
  maxRedirects?: number;
}

export interface WrittenFile {
  size: number;
  sha256: string;
}

export const DEFAULT_IDLE_MS = 30_000;
export const DEFAULT_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

/** A new file that only its owner can read; an existing one is never written over. */
const NEW_FILE: FileOptions = { flags: "wx", mode: 0o600 };

function connectionError(error: unknown): CloudflaredDownloadError {
  const code = errorCode(error);
  return new CloudflaredDownloadError("connection", {
    code: code === "ERR_STREAM_PREMATURE_CLOSE" ? "INCOMPLETE" : code,
    cause: error,
  });
}

export function writeError(error: unknown): CloudflaredDownloadError {
  const code = errorCode(error);
  return new CloudflaredDownloadError(code === "ENOSPC" ? "disk-full" : "storage", { code, cause: error });
}

/** Sends one request and waits for the response headers. */
function request(
  url: string,
  httpGet: HttpGet,
  idleMs: number,
  signal: AbortSignal | undefined,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CloudflaredDownloadError("cancelled"));
      return;
    }
    let sent: HttpRequest | undefined;
    let settled = false;
    const settle = (): boolean => {
      if (settled) {
        return false;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      return true;
    };
    const fail = (error: CloudflaredDownloadError) => {
      if (settle()) {
        sent?.destroy();
        reject(error);
      }
    };
    const onAbort = () => fail(new CloudflaredDownloadError("cancelled"));
    const timer = setTimeout(
      () => fail(new CloudflaredDownloadError("connection", { code: "ETIMEDOUT" })),
      idleMs,
    );
    signal?.addEventListener("abort", onAbort);
    try {
      sent = httpGet(url, (response) => {
        // A response that is dropped or arrives too late must not throw from an event
        response.on("error", () => {});
        if (settle()) {
          resolve(response);
        } else {
          response.destroy();
        }
      });
      sent.on("error", (error) => fail(connectionError(error)));
    } catch (error) {
      fail(connectionError(error));
    }
  });
}

/** Follows redirects, HTTPS only, to the response that carries the file. */
async function openFile(
  url: string,
  httpGet: HttpGet,
  limits: FetchLimits,
  signal: AbortSignal | undefined,
): Promise<HttpResponse> {
  const { idleMs = DEFAULT_IDLE_MS, maxRedirects = DEFAULT_MAX_REDIRECTS } = limits;
  let address = url;
  for (let redirects = 0; ; redirects++) {
    if (!/^https:\/\//i.test(address)) {
      throw new CloudflaredDownloadError("redirect");
    }
    const response = await request(address, httpGet, idleMs, signal);
    const status = response.statusCode ?? 0;
    if (status === 200) {
      return response;
    }
    response.destroy();
    if (status === 407) {
      throw new CloudflaredDownloadError("proxy", { status });
    }
    const { location } = response.headers;
    if (!REDIRECT_STATUSES.includes(status) || !location) {
      throw new CloudflaredDownloadError("status", { status });
    }
    if (redirects === maxRedirects) {
      throw new CloudflaredDownloadError("redirect");
    }
    try {
      address = new URL(location, address).href;
    } catch (error) {
      throw new CloudflaredDownloadError("redirect", { cause: error });
    }
  }
}

/**
 * Downloads `url` to the new file `target`, and returns the size and SHA-256 of what was written.
 * The promise settles only once the file is closed. A failed attempt leaves the partial file for
 * the caller to remove.
 */
export async function fetchToFile(
  url: string,
  target: string,
  limits: FetchLimits,
  deps: FetchDeps = {},
): Promise<WrittenFile> {
  const { httpGet = httpsGet, signal, onProgress } = deps;
  const createWriteStream = deps.createWriteStream ?? fs.createWriteStream;
  const response = await openFile(url, httpGet, limits, signal);

  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let received = 0;
    let failure: CloudflaredDownloadError | undefined;
    let timer: NodeJS.Timeout | undefined;

    const abandon = (error: CloudflaredDownloadError) => {
      failure ??= error;
      response.destroy();
    };
    const waitForData = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => abandon(new CloudflaredDownloadError("connection", { code: "ETIMEDOUT" })),
        limits.idleMs ?? DEFAULT_IDLE_MS,
      );
    };
    const onAbort = () => abandon(new CloudflaredDownloadError("cancelled"));

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done: TransformCallback) {
        received += chunk.length;
        if (received > limits.size) {
          done(new CloudflaredDownloadError("mismatch"));
          return;
        }
        hash.update(chunk);
        waitForData();
        onProgress?.(received);
        done(null, chunk);
      },
      flush(done: TransformCallback) {
        // Everything has arrived: what is left is writing it
        clearTimeout(timer);
        done();
      },
    });

    let file: NodeJS.WritableStream;
    try {
      file = createWriteStream(target, NEW_FILE);
    } catch (error) {
      response.destroy();
      reject(writeError(error));
      return;
    }

    // These listeners come before pipeline's, so the stream that failed first is the one recorded.
    // A response that is cut off raises no error of its own: pipeline reports that to the others,
    // and it is left to the callback below.
    const cutOff = (error: Error) => errorCode(error) === "ERR_STREAM_PREMATURE_CLOSE";
    response.once("error", (error) => (failure ??= connectionError(error)));
    meter.once("error", (error) => {
      if (!cutOff(error)) {
        failure ??= error as CloudflaredDownloadError;
      }
    });
    file.once("error", (error) => {
      if (!cutOff(error)) {
        failure ??= writeError(error);
      }
    });

    signal?.addEventListener("abort", onAbort);
    waitForData();
    pipeline(response, meter, file, (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (failure) {
        reject(failure);
      } else if (error) {
        reject(connectionError(error));
      } else if (received < limits.size) {
        reject(new CloudflaredDownloadError("connection", { code: "INCOMPLETE" }));
      } else {
        resolve({ size: received, sha256: hash.digest("hex") });
      }
    });
    if (signal?.aborted) {
      onAbort();
    }
  });
}

/** True for a ustar header of a regular file whose name is exactly `name`, with no folder part. */
function isProgramHeader(header: Buffer, name: string): boolean {
  const text = (start: number, end: number) => header.toString("latin1", start, end).replace(/\0[\s\S]*$/, "");
  const type = header.toString("latin1", 156, 157);
  return (
    header.toString("latin1", 257, 262) === "ustar" &&
    text(0, 100) === name &&
    text(345, 500) === "" &&
    (type === "0" || type === "\0")
  );
}

/**
 * Takes a tar stream that holds one regular file called `name` and passes on that file's bytes.
 * Anything else is refused: another name, a path, a link, a second entry or a short archive.
 */
function onlyEntry(name: string, seen: (bytes: Buffer) => void): Transform {
  let header = Buffer.alloc(0);
  let left: number | undefined;
  const refuse = () => new CloudflaredDownloadError("mismatch");

  return new Transform({
    transform(chunk: Buffer, _encoding, done: TransformCallback) {
      let rest = chunk;
      if (left === undefined) {
        const wanted = 512 - header.length;
        header = Buffer.concat([header, rest.subarray(0, wanted)]);
        rest = rest.subarray(wanted);
        if (header.length < 512) {
          done();
          return;
        }
        const size = header.toString("latin1", 124, 136).replace(/[ \0]+$/, "");
        if (!isProgramHeader(header, name) || !/^[0-7]+$/.test(size) || parseInt(size, 8) === 0) {
          done(refuse());
          return;
        }
        left = parseInt(size, 8);
      }
      const data = rest.subarray(0, left);
      left -= data.length;
      // After the program come only the zeros that pad and end an archive
      if (rest.subarray(data.length).some((byte) => byte !== 0)) {
        done(refuse());
        return;
      }
      if (data.length > 0) {
        seen(data);
        this.push(data);
      }
      done();
    },
    flush(done: TransformCallback) {
      done(left === 0 ? null : refuse());
    },
  });
}

/**
 * Writes the program `name` from the gzipped tar `archive` to the new file `target`, and returns
 * its size and SHA-256. The entry's name is only compared: the path written is always `target`.
 */
export function extractEntry(
  archive: string,
  name: string,
  target: string,
  deps: FileDeps = {},
): Promise<WrittenFile> {
  const createReadStream = deps.createReadStream ?? fs.createReadStream;
  const createWriteStream = deps.createWriteStream ?? fs.createWriteStream;

  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let size = 0;
    let failure: CloudflaredDownloadError | undefined;

    let source: NodeJS.ReadableStream;
    let file: NodeJS.WritableStream;
    try {
      source = createReadStream(archive);
    } catch (error) {
      reject(new CloudflaredDownloadError("storage", { code: errorCode(error), cause: error }));
      return;
    }
    try {
      file = createWriteStream(target, NEW_FILE);
    } catch (error) {
      (source as Readable).destroy?.();
      reject(writeError(error));
      return;
    }

    const gunzip = zlib.createGunzip();
    const program = onlyEntry(name, (bytes) => {
      size += bytes.length;
      hash.update(bytes);
    });
    source.once("error", (error) => {
      failure ??= new CloudflaredDownloadError("storage", { code: errorCode(error), cause: error });
    });
    gunzip.once("error", (error) => (failure ??= new CloudflaredDownloadError("mismatch", { cause: error })));
    program.once("error", (error) => (failure ??= error as CloudflaredDownloadError));
    file.once("error", (error) => (failure ??= writeError(error)));

    pipeline(source, gunzip, program, file, (error) => {
      if (failure || error) {
        reject(failure ?? new CloudflaredDownloadError("other", { code: errorCode(error), cause: error }));
      } else {
        resolve({ size, sha256: hash.digest("hex") });
      }
    });
  });
}
