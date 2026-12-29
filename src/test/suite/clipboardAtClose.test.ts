import * as assert from "assert";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vscode from "vscode";
// The raw module object, so a stub is seen by every caller of child_process
import childProcess = require("child_process");
import { activate, deactivate } from "../../extension";
import { TunnelManager } from "../../services/cloudflared";
import * as clipboardModule from "../../utils/clipboard";
import {
  CLIPBOARD_TIMEOUT_MS,
  LEFT_TOKEN_MAX_AGE_MS,
  clearLeftTokenAtStart,
  clearTokenAtClose,
  copyTokenToClipboard,
  isIssuedTunnelToken,
  shareTokenCopyTimes,
} from "../../utils/clipboard";
import * as systemClipboard from "../../utils/systemClipboard";
import { CLOSE_WAIT_MS, ClipboardWindow, setUpClearAtClose } from "../../utils/systemClipboard";
import { LogComponent, Logger, LogLevel } from "../../utils/logger";
import { Messages } from "../../utils/messages";
import { TestExtensionContext, TestMemento } from "./testUtils";

// The clipboard and the system's tools are stand-ins: nothing of this machine is changed

const LAST_COPY = "tunnelfy.lastTokenCopyAt";
const NOW = 1_800_000_000_000;

/** A made-up token of the shape Cloudflare issues */
const issued = (name: string) =>
  Buffer.from(JSON.stringify({ a: "made-up-account", t: name, s: "made-up-secret" })).toString("base64");
const TOKEN = issued("made-up-tunnel");
const JWT = "eyJhbGciOiJub25lIn0.eyJtYWRlIjoidXAifQ.made-up-signature";

const MAC: ClipboardWindow = { platform: "darwin", remoteName: undefined, desktop: true };
const WINDOWS: ClipboardWindow = { platform: "win32", remoteName: undefined, desktop: true, systemRoot: "C:\\Windows" };
const LINUX: ClipboardWindow = { platform: "linux", remoteName: undefined, desktop: true };

/** What a tool looks like to the code that started it */
type FakeChild = EventEmitter & { stdin: EventEmitter; stdout: EventEmitter };

interface Started {
  child: FakeChild;
  file: string;
  args: string[];
  options: childProcess.SpawnOptions;
  input: string;
  end(code?: number): void;
}

/** Stands in for the system's clipboard tools: records what is started and what each is given */
function fakeTools(sandbox: sinon.SinonSandbox) {
  const tools = {
    /** What pbpaste prints */
    held: "",
    /** How every tool ends; `never` leaves it running */
    ending: 0 as number | "never",
    started: [] as Started[],
    names: () => tools.started.map(({ file }) => file.split(/[\\/]/).pop()),
  };
  sandbox.stub(childProcess, "spawn").callsFake(((file: string, args: string[], options: childProcess.SpawnOptions) => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    const started: Started = {
      child,
      file,
      args,
      options,
      input: "",
      end: (code = 0) => {
        if (file.endsWith("pbpaste")) {
          child.stdout.emit("data", Buffer.from(tools.held));
        }
        child.emit("close", code, null);
      },
    };
    child.stdin = Object.assign(new EventEmitter(), {
      end: (input: string) => {
        started.input = input;
        const ending = tools.ending;
        if (ending !== "never") {
          setImmediate(() => started.end(ending));
        }
      },
    });
    tools.started.push(started);
    return child as unknown as childProcess.ChildProcess;
  }) as never);
  return tools;
}

function fakeClipboard(sandbox: sinon.SinonSandbox) {
  const clipboard: { text: string; readText: sinon.SinonSpy; writeText: sinon.SinonSpy } = {
    text: "what was there",
    readText: sinon.spy(async (): Promise<string> => clipboard.text),
    writeText: sinon.spy(async (value: string): Promise<void> => {
      clipboard.text = value;
    }),
  };
  sandbox.stub(vscode.env, "clipboard").value({
    readText: () => clipboard.readText(),
    writeText: (value: string) => clipboard.writeText(value),
  });
  return clipboard;
}

/** Every line given to the logger, at any level */
function logged(sandbox: sinon.SinonSandbox): () => string {
  const logger = Logger.getInstance();
  const spies = (["debug", "info", "warn", "error"] as const).map((level) => sandbox.spy(logger, level));
  return () => spies.flatMap((spy) => spy.args.map((args) => args.map(String).join(" "))).join("\n");
}

const audit = (recordEvent: () => Promise<void> = async () => undefined) => ({ recordEvent }) as never;

suite("A copied token when its window closes (TUNNEL-97)", () => {
  let sandbox: sinon.SinonSandbox;
  let clock: sinon.SinonFakeTimers;
  let clipboard: ReturnType<typeof fakeClipboard>;
  let tools: ReturnType<typeof fakeTools>;
  let store: TestMemento;
  let log: () => string;

  setup(async () => {
    // A test elsewhere that called off a clear leaves its token pending in this window
    setUpClearAtClose(LINUX);
    await clearTokenAtClose();
    sandbox = sinon.createSandbox();
    clock = sandbox.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    clipboard = fakeClipboard(sandbox);
    tools = fakeTools(sandbox);
    store = new TestMemento();
    shareTokenCopyTimes(store);
    log = logged(sandbox);
    sandbox.stub(Messages, "showWarning").resolves("Continue");
  });

  teardown(async () => {
    // Every copy of a test is forgotten before the next one
    await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);
    setUpClearAtClose(LINUX);
    shareTokenCopyTimes(undefined);
    sandbox.restore();
  });

  const copy = (token = TOKEN, recordEvent?: () => Promise<void>) =>
    copyTokenToClipboard(token, audit(recordEvent));

  /** Lets the fake tools run without moving the clock on */
  async function close(): Promise<void> {
    await deactivate();
  }

  suite("on macOS", () => {
    setup(() => setUpClearAtClose(MAC));

    test("a token still on the clipboard is cleared with pbpaste and pbcopy", async () => {
      await copy();
      tools.held = TOKEN;

      await close();

      assert.deepStrictEqual(tools.started.map(({ file }) => file), ["/usr/bin/pbpaste", "/usr/bin/pbcopy"]);
      assert.deepStrictEqual(tools.started.map(({ input }) => input), ["", ""]);
      // The token is in no argument or environment variable, which other programs can read
      assert.deepStrictEqual(
        tools.started.map(({ args, options }) => [args, options.env]),
        [
          [[], undefined],
          [[], undefined],
        ],
      );
      await clock.tickAsync(CLOSE_WAIT_MS);
      assert.doesNotMatch(log(), /Could not clear/);
    });

    for (const [what, other] of [
      ["something else", "something else"],
      ["the token with a line end after it", `${TOKEN}\n`],
    ] as const) {
      test(`${what} on the clipboard stays`, async () => {
        await copy();
        tools.held = other;

        await close();

        assert.deepStrictEqual(tools.names(), ["pbpaste"]);
      });
    }

    test("a token that pbpaste prints in two pieces is cleared", async () => {
      await copy();
      tools.held = TOKEN.slice(10);
      tools.ending = "never";

      const closing = close();
      tools.ending = 0;
      tools.started[0].child.stdout.emit("data", Buffer.from(TOKEN.slice(0, 10)));
      tools.started[0].end();
      await closing;

      assert.deepStrictEqual(tools.names(), ["pbpaste", "pbcopy"]);
    });

    test("a tool that cannot be started is logged, and the shutdown goes on", async () => {
      await copy();
      tools.ending = "never";

      const closing = close();
      // Thrown here if nothing listens
      tools.started[0].child.emit("error", new Error("spawn /usr/bin/pbpaste ENOENT"));
      await closing;

      assert.match(log(), /Could not clear the token from the clipboard at close: spawn \/usr\/bin\/pbpaste ENOENT/);
    });

    test("a tool that ends before it has read its input is logged, and the shutdown goes on", async () => {
      await copy();
      tools.ending = "never";

      const closing = close();
      // Thrown here if nothing listens
      tools.started[0].child.stdin.emit("error", new Error("write EPIPE"));
      tools.started[0].end(1);
      await closing;

      assert.match(log(), /Could not clear the token from the clipboard at close: pbpaste ended with code 1/);
    });

    test("with nothing pending, no program is started and the clipboard is not read", async () => {
      await copy();
      await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);
      clipboard.readText.resetHistory();

      await close();

      assert.deepStrictEqual([tools.names(), clipboard.readText.callCount], [[], 0]);
    });

    test("the earlier of two copied tokens is cleared too", async () => {
      await copy(issued("first"));
      await copy(issued("second"));
      tools.held = issued("first");

      await close();

      assert.deepStrictEqual(tools.names(), ["pbpaste", "pbcopy"]);
    });

    test("a token is handed to the tools once, however often the window says it is closing", async () => {
      await copy();
      tools.held = TOKEN;

      await close();
      await close();

      assert.deepStrictEqual(tools.names(), ["pbpaste", "pbcopy"]);
    });

    test("a copy whose audit entry failed is cleared at close", async () => {
      await assert.rejects(copy(TOKEN, async () => Promise.reject(new Error("made-up refusal"))), /made-up refusal/);
      tools.held = TOKEN;

      await close();

      assert.deepStrictEqual(tools.names(), ["pbpaste", "pbcopy"]);
    });

    test("a tool that fails is logged, without the token, and the shutdown goes on", async () => {
      await copy();
      tools.ending = 1;

      await close();

      assert.match(log(), /Could not clear the token from the clipboard at close: pbpaste ended with code 1/);
      assert.ok(!log().includes(TOKEN), "the token is in the log");
    });

    test("a tool that never ends holds the shutdown for CLOSE_WAIT_MS at most", async () => {
      await copy();
      tools.ending = "never";
      let done = false;

      const closing = clearTokenAtClose().then(() => (done = true));
      await clock.tickAsync(CLOSE_WAIT_MS - 1);
      assert.strictEqual(done, false);
      await clock.tickAsync(1);
      await closing;

      assert.match(log(), /no answer within 4000 ms/);
      assert.strictEqual(tools.started[0].options.timeout, 10000);
    });

    test("with the Output panel already cut off, a failed clear ends and reaches the log file", async () => {
      // As VS Code leaves the panel while a window closes
      const gone = () => {
        throw new Error("Channel has been closed");
      };
      const written: string[] = [];
      const logger = Logger.getInstance() as any;
      sandbox.stub(logger, "currentLogLevel").value(LogLevel.DEBUG);
      sandbox.stub(logger, "outputChannel").value({ appendLine: gone, show: gone, dispose: () => undefined });
      sandbox.stub(logger, "fileStream").value({ write: (line: string) => written.push(line), end: () => undefined });
      await copy();
      tools.ending = 1;

      await close();
      Logger.getInstance().debug(LogComponent.TOKEN, "made-up detail");
      Logger.getInstance().info(LogComponent.TOKEN, "made-up note");
      Logger.getInstance().error(LogComponent.TOKEN, "made-up failure");

      assert.match(written.join(""), /Could not clear the token from the clipboard at close: pbpaste ended with code 1/);
      assert.match(written.join(""), /made-up detail[\s\S]*made-up note[\s\S]*made-up failure/);
    });

    test("both messages say that closing the window clears it", () => {
      assert.match(Messages.TOKEN_COPIED, /in 30 seconds, or when this window closes\.$/);
      assert.match(Messages.TOKEN_SECURITY_WARNING, /after 30 seconds, or when this window closes\./);
    });
  });

  suite("on Windows", () => {
    setup(() => setUpClearAtClose(WINDOWS));

    test("PowerShell is started once, by its full path, hidden, and able to outlive the host", async () => {
      await copy(issued("first"));
      await copy(issued("second"));

      await close();

      assert.strictEqual(tools.started.length, 1);
      const [{ file, args, options, input }] = tools.started;
      // Through cmd.exe, whose own child is not ended with the extension host
      assert.strictEqual(file, "C:\\Windows\\System32\\cmd.exe");
      assert.deepStrictEqual(args.slice(0, 7), [
        "/d",
        "/c",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
      ]);
      // cmd.exe reads these as its own, even inside the quotes around the script
      assert.doesNotMatch(args[args.length - 1], /["%!^]/);
      assert.strictEqual(
        args[args.length - 1],
        "$ErrorActionPreference = 'Stop'; $tokens = @($input); $held = Get-Clipboard -Raw; " +
          "if ($held -and ($tokens -ccontains $held)) { Set-Clipboard -Value $null }",
        "only the real clipboard job runs this script: start it (_DEV/DEVELOPMENT_README.md), then change this text",
      );
      // A detached PowerShell exits with code 0 without running its script
      assert.deepStrictEqual(
        [options.detached, options.windowsHide, options.shell, options.timeout],
        [undefined, true, false, 10000],
      );
      assert.strictEqual(input, `${issued("first")}\n${issued("second")}`);
    });

    test("the token is in no argument, environment variable or log line", async () => {
      await copy();
      tools.ending = 1;

      await close();

      assert.strictEqual(tools.started.length, 1);
      const [{ file, args, options }] = tools.started;
      assert.ok(![file, ...args].join(" ").includes(TOKEN), "the token is in an argument");
      assert.strictEqual(options.env, undefined);
      assert.ok(!JSON.stringify(process.env).includes(TOKEN), "the token is in the environment");
      assert.match(log(), /powershell\.exe ended with code 1/);
      assert.ok(!log().includes(TOKEN), "the token is in the log");
    });
  });

  for (const [where, window] of [
    ["a remote window", { ...MAC, remoteName: "ssh-remote" }],
    ["a browser", { ...MAC, desktop: false }],
    ["Linux", LINUX],
    ["Windows with no Windows folder known", { ...WINDOWS, systemRoot: undefined }],
  ] as const) {
    test(`in ${where} no program is started and the messages promise no clearing at close`, async () => {
      // What an earlier activation said counts no more
      setUpClearAtClose(MAC);
      setUpClearAtClose(window);
      await copy();

      await close();

      assert.deepStrictEqual(tools.names(), []);
      assert.match(Messages.TOKEN_COPIED, /in 30 seconds if this window stays open\.$/);
      assert.match(Messages.TOKEN_SECURITY_WARNING, /after 30 seconds if this window stays open\./);
    });
  }

  suite("the stored time of the copy", () => {
    test("is deleted once the 30-second clear has run", async () => {
      await copy();
      assert.strictEqual(store.get(LAST_COPY), NOW);

      await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);

      assert.deepStrictEqual([clipboard.text, store.get(LAST_COPY)], ["", undefined]);
      assert.ok(!log().includes(TOKEN), "the token is in the log");
    });

    test("of a later copy in another window stays", async () => {
      await copy();
      await store.update(LAST_COPY, NOW + 5000);

      await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);

      assert.deepStrictEqual([clipboard.text, store.get(LAST_COPY)], ["", NOW + 5000]);
    });

    test("stays when the clipboard could not be cleared", async () => {
      await copy();
      clipboard.readText = sinon.spy(async () => Promise.reject(new Error("made-up refusal")));

      await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);

      assert.strictEqual(store.get(LAST_COPY), NOW);
    });
  });

  test("a token whose audit entry failed is cleared after 30 seconds", async () => {
    await assert.rejects(copy(TOKEN, async () => Promise.reject(new Error("made-up refusal"))), /made-up refusal/);
    assert.strictEqual(clipboard.text, TOKEN);

    await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);

    assert.strictEqual(clipboard.text, "");
  });

  suite("and left behind, at the next start", () => {
    /** A start this long after a copy, which is what the store and the clipboard hold */
    async function start(age: number, text = TOKEN): Promise<vscode.Disposable> {
      await store.update(LAST_COPY, NOW - age);
      clipboard.text = text;
      return clearLeftTokenAtStart();
    }

    test("it is cleared", async () => {
      await start(CLIPBOARD_TIMEOUT_MS);
      await clock.tickAsync(0);

      assert.strictEqual(clipboard.text, "");
      assert.ok(!log().includes(TOKEN), "the token is in the log");
    });

    for (const [what, text] of [
      ["a JWT", JWT],
      ["ordinary text", "what was there"],
      ["base64 of other JSON", Buffer.from(JSON.stringify({ a: "one", t: "two" })).toString("base64")],
    ] as const) {
      test(`${what} stays`, async () => {
        await start(60_000, text);
        await clock.tickAsync(0);

        assert.deepStrictEqual([clipboard.readText.callCount, clipboard.text], [1, text]);
      });
    }

    for (const [age, looked] of [
      [LEFT_TOKEN_MAX_AGE_MS, true],
      [LEFT_TOKEN_MAX_AGE_MS + 1, false],
    ] as const) {
      test(`a time ${age} ms old is ${looked ? "looked at" : "too old, and the clipboard is not read"}`, async () => {
        await start(age);
        await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);

        assert.strictEqual(clipboard.readText.callCount, looked ? 1 : 0);
        assert.strictEqual(clipboard.text, looked ? "" : TOKEN);
      });
    }

    test("with no time stored the clipboard is not read", async () => {
      clearLeftTokenAtStart();
      await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);

      assert.strictEqual(clipboard.readText.callCount, 0);
    });

    test("before the 30 seconds are over it waits for the rest of them", async () => {
      await start(10_000);

      await clock.tickAsync(19_999);
      assert.strictEqual(clipboard.readText.callCount, 0);
      await clock.tickAsync(1);

      assert.strictEqual(clipboard.text, "");
    });

    test("a time a little ahead of this window's clock is looked at after 30 seconds", async () => {
      await start(-5000);

      await clock.tickAsync(CLIPBOARD_TIMEOUT_MS - 1);
      assert.strictEqual(clipboard.readText.callCount, 0);
      await clock.tickAsync(1);

      assert.strictEqual(clipboard.text, "");
    });

    test("a time 30 seconds ahead is no time of a copy, and the clipboard is not read", async () => {
      await start(-CLIPBOARD_TIMEOUT_MS);
      await clock.tickAsync(2 * CLIPBOARD_TIMEOUT_MS);

      assert.deepStrictEqual([clipboard.readText.callCount, clipboard.text], [0, TOKEN]);
    });

    for (const [what, now] of [
      ["gone", undefined],
      ["changed", NOW - 1000],
    ] as const) {
      test(`a time that is ${what} after the wait leaves the clipboard unread`, async () => {
        await start(10_000);
        await store.update(LAST_COPY, now);

        await clock.tickAsync(20_000);

        assert.deepStrictEqual([clipboard.readText.callCount, clipboard.text], [0, TOKEN]);
      });
    }

    test("a token copied while the clipboard is being read stays", async () => {
      clipboard.readText = sinon.spy(async () => {
        await store.update(LAST_COPY, NOW);
        return clipboard.text;
      });

      await start(60_000);
      await clock.tickAsync(0);

      assert.strictEqual(clipboard.text, TOKEN);
    });

    test("a clipboard that cannot be read is logged and nothing fails", async () => {
      clipboard.readText = sinon.spy(async () => Promise.reject(new Error("made-up refusal")));

      await start(60_000);
      await clock.tickAsync(0);

      assert.match(log(), /Could not clear a token left on the clipboard: made-up refusal/);
    });

    test("a window that closes during the wait cancels the check", async () => {
      (await start(10_000)).dispose();

      await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);

      assert.strictEqual(clipboard.readText.callCount, 0);
    });
  });

  test("only a token as Cloudflare issues it counts as one that may be deleted", () => {
    const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

    assert.strictEqual(isIssuedTunnelToken(TOKEN), true);
    for (const other of [
      JWT,
      "",
      `${TOKEN}\n`,
      encoded(null),
      encoded(["a", "t", "s"]),
      encoded({ a: "one", t: "two", s: 3 }),
      encoded({ a: "one", s: "three" }),
      encoded({ t: "two", s: "three" }),
    ]) {
      assert.strictEqual(isIssuedTunnelToken(other), false, other);
    }
  });
});

suite("Activation and shutdown of a window with a copied token (TUNNEL-97)", () => {
  let sandbox: sinon.SinonSandbox;
  let clipboard: ReturnType<typeof fakeClipboard>;
  let tools: ReturnType<typeof fakeTools>;
  let context: TestExtensionContext;
  let setUp: sinon.SinonSpy;
  let stopped: sinon.SinonStub;
  let folder: string;

  setup(() => {
    sandbox = sinon.createSandbox();
    clipboard = fakeClipboard(sandbox);
    tools = fakeTools(sandbox);
    context = new TestExtensionContext();
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-clipboard-"));
    context.extensionPath = folder;
    context.globalStorageUri = vscode.Uri.file(folder);
    sandbox.stub(vscode.window, "createStatusBarItem").returns({ show: () => undefined, dispose: () => undefined } as never);
    setUp = sandbox.spy(systemClipboard, "setUpClearAtClose");
    stopped = sandbox.stub(TunnelManager.prototype, "stopAllOwned").resolves([]);
    sandbox.stub(TunnelManager.prototype, "reconcileOwned").resolves();
    sandbox.stub(Messages, "showWarning").resolves("Continue");
    // Views and commands are registered already by the extension under test
    sandbox.stub(vscode.window, "registerTreeDataProvider").returns({ dispose: () => undefined });
    sandbox.stub(vscode.window, "createTreeView").returns({
      onDidChangeVisibility: () => ({ dispose: () => undefined }),
      onDidExpandElement: () => ({ dispose: () => undefined }),
      onDidCollapseElement: () => ({ dispose: () => undefined }),
      onDidChangeSelection: () => ({ dispose: () => undefined }),
      visible: false,
      dispose: () => undefined,
    } as never);
    sandbox.stub(vscode.commands, "registerCommand").returns({ dispose: () => undefined });
  });

  teardown(async () => {
    tools.ending = 0;
    const logger = Logger.getInstance() as unknown as { outputChannel: unknown };
    context.subscriptions.filter((item) => item !== logger.outputChannel).forEach((item) => item.dispose());
    await deactivate();
    setUpClearAtClose(LINUX);
    shareTokenCopyTimes(undefined);
    sandbox.restore();
    // The log file is opened late, and must be closed before its folder is removed
    const shared = Logger.getInstance() as unknown as { fileStream: fs.WriteStream | null };
    const stream = shared.fileStream;
    shared.fileStream = null;
    if (stream && !stream.closed) {
      await new Promise((resolve) => {
        stream.once("close", resolve);
        stream.end();
      });
    }
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test("activation says what kind of window this is, as read from VS Code then", async () => {
    sandbox.stub(vscode.env, "remoteName").value("ssh-remote");

    await activate(context);

    assert.deepStrictEqual(setUp.lastCall.args[0], {
      platform: process.platform,
      remoteName: "ssh-remote",
      desktop: true,
      systemRoot: process.env.SystemRoot || process.env.windir,
    });
  });

  test("activation in a browser says that it is no desktop window", async () => {
    sandbox.stub(vscode.env, "uiKind").value(vscode.UIKind.Web);

    await activate(context);

    assert.strictEqual(setUp.lastCall.args[0].desktop, false);
  });

  test("the check for a token left behind is cancelled with the window", async () => {
    const check = sandbox.spy(clipboardModule, "clearLeftTokenAtStart");

    await activate(context);

    assert.strictEqual(check.callCount, 1);
    assert.ok(context.subscriptions.includes(check.firstCall.returnValue), "nothing cancels the check");
  });

  test("activation clears a token left behind, without waiting for the clipboard", async () => {
    await context.globalState.update(LAST_COPY, Date.now() - 60_000);
    let answer!: (text: string) => void;
    clipboard.readText = sinon.spy(() => new Promise<string>((resolve) => (answer = resolve)));

    await activate(context);
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer(TOKEN);
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepStrictEqual(clipboard.writeText.args, [[""]]);
  });

  test("a slow clipboard tool delays no tunnel stop, and the shutdown waits for it", async () => {
    await activate(context);
    setUpClearAtClose(MAC);
    const cancel = await copyTokenToClipboard(TOKEN, audit());
    tools.ending = "never";
    tools.held = "something else";
    let done = false;

    const closing = deactivate().then(() => (done = true));
    assert.strictEqual(stopped.callCount, 1, "the tunnels were not asked to stop at once");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(done, false);
    tools.started[0].end();
    await closing;
    cancel.dispose();
  });

  test("a tunnel stop that hangs delays no clearing", async () => {
    await activate(context);
    setUpClearAtClose(MAC);
    const cancel = await copyTokenToClipboard(TOKEN, audit());
    let release!: () => void;
    stopped.returns(new Promise<never[]>((resolve) => (release = () => resolve([]))));
    tools.held = TOKEN;

    const closing = deactivate();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const startedBeforeTheStopEnded = tools.names();
    release();
    await closing;
    cancel.dispose();

    assert.deepStrictEqual(startedBeforeTheStopEnded, ["pbpaste", "pbcopy"]);
  });
});
