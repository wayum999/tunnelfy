/**
 * A real CloudflaredService and dialog layer for tests of what stands on top of them. Its lookup
 * sees only a temporary folder, its downloads are answered here, and no file is ever executed.
 */
import * as assert from "assert";
import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PassThrough } from "stream";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { HttpGet, HttpResponse } from "../../services/cloudflared/cloudflaredDownload";
import {
  CloudflaredRelease,
  CloudflaredService,
  CloudflaredServiceOptions,
} from "../../services/cloudflared/CloudflaredService";
import type { ExecFileFn } from "../../services/cloudflared/processIdentity";
import { initCloudflaredUi } from "../../utils/cloudflaredUtils";
import { createRecordingLogger, LoggedLine } from "./fakeProcess";

export const CURRENT = "2026.3.0";
export const OLDER = "2026.2.0";
export const WITHDRAWN = "2025.12.0";

/** The bytes that stand for one version's program */
export const program = (version: string): Buffer => Buffer.from(`fake cloudflared ${version}`);

const sha256 = (data: Buffer): string => crypto.createHash("sha256").update(data).digest("hex");

export function release(version: string, withdrawn?: boolean): CloudflaredRelease {
  const content = program(version);
  return {
    version,
    publishedAt: "2026-03-01T00:00:00Z",
    ...(withdrawn && { withdrawn }),
    builds: {
      "linux-x64": {
        asset: "cloudflared-linux-amd64",
        size: content.length,
        sha256: sha256(content),
        programSha256: sha256(content),
      },
    },
  };
}

export const RELEASES = [release(CURRENT), release(OLDER), release(WITHDRAWN, true)];

/** Links, file modes and execute bits as POSIX has them */
export function needsPosix(context: Mocha.Context): void {
  if (process.platform === "win32") {
    context.skip();
  }
}

/** Waits for something that real file work brings about. Uses only setImmediate, so fake timers do not stop it. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 20_000; turn++) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`never happened: ${what}`);
}

export class CloudflaredFixture {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-ui-")));
  readonly storage = path.join(this.root, "storage");
  /** A folder on the fixture's PATH, empty until `ownCloudflared` */
  readonly bin = path.join(this.root, "bin");
  readonly logged: LoggedLine[];
  readonly service: CloudflaredService;
  readonly statusBar = { text: "", tooltip: "", command: undefined } as unknown as vscode.StatusBarItem;
  /** Every address asked for */
  readonly urls: string[] = [];
  /** Every file whose version was asked for */
  readonly runs: string[] = [];
  /** Why a version's check fails, where it does */
  readonly failures = new Map<string, string>();
  /** Files that cannot be read */
  readonly unreadable = new Set<string>();
  /** Called while a version check is running */
  duringCheck: (file: string) => void = () => {};
  /** What the next requests are answered with; `hold` sends nothing until `release` */
  answer: { status: number; body: Buffer; hold?: boolean } = { status: 200, body: program(CURRENT) };
  /** Sends the rest of a held response */
  release: () => void = () => {};

  constructor(options: Partial<CloudflaredServiceOptions> = {}) {
    const recording = createRecordingLogger();
    this.logged = recording.lines;
    this.service = new CloudflaredService({
      storageDir: this.storage,
      logger: recording.logger,
      platform: "linux",
      arch: "x64",
      env: { PATH: this.bin },
      knownFolders: [],
      releases: RELEASES,
      execFile: this.execFile,
      httpGet: this.httpGet,
      createReadStream: this.createReadStream,
      wait: async () => {},
      ...options,
    });
  }

  /** Makes this fixture's service the one the dialog layer works over. */
  install(): this {
    initCloudflaredUi(this.service, this.statusBar);
    return this;
  }

  dispose(): void {
    this.service.dispose();
    fs.rmSync(this.root, { recursive: true, force: true });
  }

  storedFile(version: string): string {
    return path.join(this.storage, "cloudflared", version, "cloudflared");
  }

  store(version: string, content: Buffer = program(version)): string {
    return write(this.storedFile(version), content);
  }

  ownCloudflared(version = "2024.1.0"): string {
    return write(path.join(this.bin, "cloudflared"), version);
  }

  private readonly execFile: ExecFileFn = (file, _args, _options, callback) => {
    this.runs.push(file);
    setImmediate(() => {
      this.duringCheck(file);
      const own = path.dirname(file) === this.bin;
      const version = own ? fs.readFileSync(file, "utf8") : path.basename(path.dirname(file));
      const failure = this.failures.get(version);
      if (failure) {
        callback(Object.assign(new Error("failed"), { code: failure }) as unknown as cp.ExecFileException, "", "");
      } else {
        callback(null, `cloudflared version ${version} (built for a test)\n`, "");
      }
    });
  };

  private readonly httpGet: HttpGet = (url, onResponse) => {
    this.urls.push(url);
    const { status, body, hold } = this.answer;
    setImmediate(() => {
      const response = Object.assign(new PassThrough(), { statusCode: status, headers: {} });
      onResponse(response as HttpResponse);
      if (hold) {
        const half = Math.floor(body.length / 2);
        response.write(body.subarray(0, half));
        this.release = () => response.end(body.subarray(half));
      } else {
        response.end(body);
      }
    });
    return { on: () => undefined, destroy: () => undefined };
  };

  private readonly createReadStream = (file: string): NodeJS.ReadableStream => {
    if (this.unreadable.has(file)) {
      const stream = new PassThrough();
      setImmediate(() => stream.destroy(Object.assign(new Error("denied"), { code: "EACCES" })));
      return stream;
    }
    return fs.createReadStream(file);
  };
}

function write(file: string, content: string | Buffer): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o755);
  return file;
}

/** Makes `tunnelfy.checkCloudflared` read as the given value; every other setting reads as usual */
export function stubCheckCloudflaredSetting(sandbox: sinon.SinonSandbox, enabled: boolean): void {
  const original = vscode.workspace.getConfiguration.bind(vscode.workspace);
  sandbox.stub(vscode.workspace, "getConfiguration").callsFake(((section?: string, scope?: vscode.ConfigurationScope) => {
    const config = original(section, scope);
    const qualified = (key: string) => (section ? `${section}.${key}` : key);
    return {
      get: (key: string, defaultValue?: unknown) =>
        qualified(key) === "tunnelfy.checkCloudflared" ? enabled : config.get(key, defaultValue),
      has: (key: string) => config.has(key),
      inspect: (key: string) => config.inspect(key),
      update: (...args: Parameters<vscode.WorkspaceConfiguration["update"]>) => config.update(...args),
    } as unknown as vscode.WorkspaceConfiguration;
  }) as never);
}

export interface Shown {
  kind: "info" | "warning" | "error";
  message: string;
  detail?: string;
  modal: boolean;
  buttons: string[];
}

export interface ShownProgress {
  title?: string;
  cancellable: boolean;
  messages: string[];
  done: boolean;
  /** Presses Cancel on the notification */
  cancel(): void;
}

export interface FakeWindow {
  shown: Shown[];
  progress: ShownProgress[];
  /** Message and progress texts, in the order they appeared */
  texts: string[];
  /** Addresses opened in the browser */
  opened: string[];
  /** Answers each message that has buttons; the default closes it */
  answer: (shown: Shown) => string | undefined | Promise<string | undefined>;
}

/** Records what the user would see, and answers it. Nothing is drawn or opened. */
export function fakeWindow(sandbox: sinon.SinonSandbox): FakeWindow {
  const fake: FakeWindow = { shown: [], progress: [], texts: [], opened: [], answer: () => undefined };

  const show = (kind: Shown["kind"]) => async (message: string, ...rest: unknown[]) => {
    const options = typeof rest[0] === "object" ? (rest.shift() as vscode.MessageOptions) : undefined;
    const shown: Shown = {
      kind,
      message,
      // VS Code shows the detail of a message only in a modal dialog
      ...(options?.modal && options.detail ? { detail: options.detail } : {}),
      modal: options?.modal === true,
      buttons: rest as string[],
    };
    fake.shown.push(shown);
    fake.texts.push(message);
    // A message without buttons is never answered
    return shown.buttons.length || shown.modal ? fake.answer(shown) : undefined;
  };
  sandbox.stub(vscode.window, "showInformationMessage").callsFake(show("info") as never);
  sandbox.stub(vscode.window, "showWarningMessage").callsFake(show("warning") as never);
  sandbox.stub(vscode.window, "showErrorMessage").callsFake(show("error") as never);

  sandbox.stub(vscode.window, "withProgress").callsFake((async (
    options: vscode.ProgressOptions,
    task: (progress: vscode.Progress<{ message?: string }>, token: vscode.CancellationToken) => Thenable<unknown>,
  ) => {
    const listeners: Array<() => void> = [];
    let cancelled = false;
    const progress: ShownProgress = {
      ...(options.title && { title: options.title }),
      cancellable: options.cancellable === true,
      messages: [],
      done: false,
      cancel: () => {
        cancelled = true;
        listeners.forEach((listener) => listener());
      },
    };
    fake.progress.push(progress);
    const token = {
      get isCancellationRequested() {
        return cancelled;
      },
      onCancellationRequested: (listener: () => void) => {
        listeners.push(listener);
        return { dispose: () => {} };
      },
    } as unknown as vscode.CancellationToken;
    try {
      const report = (value: { message?: string }) => {
        progress.messages.push(value.message ?? "");
        fake.texts.push(value.message ?? "");
      };
      return await task({ report }, token);
    } finally {
      progress.done = true;
    }
  }) as never);

  sandbox.stub(vscode.env, "openExternal").callsFake(async (uri: vscode.Uri) => {
    fake.opened.push(uri.toString());
    return true;
  });

  return fake;
}
