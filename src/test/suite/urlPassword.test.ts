import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { registerQuickTunnelCommands } from "../../commands/quickTunnelCommands";
import { registerTunnelCommands } from "../../commands/tunnelCommands";
import { TunnelManager } from "../../services/cloudflared";
import { TunnelLogger } from "../../services/cloudflared/TunnelLogger";
import { TunnelProcessRegistry } from "../../services/cloudflared/TunnelProcessRegistry";
import * as cloudflaredUtils from "../../utils/cloudflaredUtils";
import * as listeningPorts from "../../services/listeningPorts";
import { Logger, LogComponent } from "../../utils/logger";
import { Messages } from "../../utils/messages";
import { hasUnreadablePassword, rememberUrlPassword } from "../../utils/secrets";
import { TunnelTreeItem } from "../../views/tunnelTreeView";
import { createFakeKill, createFakeSpawn, createRecordingLogger, FakeChild, FakeSpawn, wait } from "./fakeProcess";
import { TestMemento } from "./testUtils";
import { fakeQuickPicks, FakeQuickPick, typeInAddressBox } from "./fakeQuickPick";

// TUNNEL-114. All passwords are made up, and each test has its own: what one test tells the shared
// rule to remove must not be what makes another one pass.

const TUNNEL_ID = "123e4567-e89b-12d3-a456-426614174000";
const URL_A = "https://alpha-bravo.trycloudflare.com";

// What cloudflared 2026.12.2 writes. logClientOptions (cmd/cloudflared/tunnel/configuration.go)
// prints its flags as Go formats a map, the target address as it was typed. An address with a space
// in the password is refused by cloudflared's own parser (validation/validation.go), which quotes it
const settings = (address: string) =>
  `2026-12-28T10:00:00Z INF Settings: map[ha-connections:1 no-autoupdate:true url:${address}]\n`;
const refused = (address: string) =>
  `2026-12-28T10:00:00Z ERR Couldn't start tunnel error="Error validating origin URL: URL ${address} has invalid format"\n` +
  `Error validating origin URL: URL ${address} has invalid format\n`;

const temporaryFolder = () => fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-url-"));
const tunnelLog = (folder: string, tunnelId: string) => path.join(folder, "logs", "tunnels", `${tunnelId}.log`);

/** What is in a file once its last words are; how long that takes depends on how busy the machine is */
async function contentWith(lastWords: string, file: () => string | undefined): Promise<string> {
  let content = "";
  for (let i = 0; i < 100 && !content.includes(lastWords); i++) {
    await wait(10);
    const name = file();
    content = name && fs.existsSync(name) ? fs.readFileSync(name, "utf8") : "";
  }
  assert.ok(content.includes(lastWords), `"${lastWords}" was not written:\n${content}`);
  return content;
}

suite("A target address's password in a tunnel's own log (TUNNEL-114)", () => {
  let folder: string;
  let tunnelLogger: TunnelLogger;

  setup(() => {
    folder = temporaryFolder();
    tunnelLogger = new TunnelLogger(createRecordingLogger().logger, folder);
  });

  teardown(async () => {
    await tunnelLogger.dispose();
    await wait(20);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  async function written(tunnelId = TUNNEL_ID): Promise<string> {
    await tunnelLogger.closeStream(tunnelId);
    return fs.readFileSync(tunnelLog(folder, tunnelId), "utf8");
  }

  const append = (text: string, source?: "stdout" | "stderr") => tunnelLogger.appendOutput(TUNNEL_ID, text, source);

  test("it is left out of the settings line, and nothing else changes", async () => {
    const other = "2026-12-28T10:00:01Z INF ask ops@example.com about http://localhost:8080, or see //a@b\n";
    tunnelLogger.protectOutput(TUNNEL_ID, "http://user:made up one@localhost:8080");

    append(settings("http://user:made up one@localhost:8080") + other);

    assert.strictEqual(await written(), settings("http://[redacted]@localhost:8080") + other);
  });

  for (const source of ["stdout", "stderr"] as const) {
    test(`it is left out when the line arrives on ${source} in pieces, cut anywhere`, async () => {
      const address = `http://user:made-up-two-${source}@localhost:8080`;
      const line = settings(address);
      tunnelLogger.protectOutput(TUNNEL_ID, address);

      for (let cut = 1; cut < line.length; cut++) {
        append(line.slice(0, cut), source);
        append(line.slice(cut), source);
      }
      for (const character of line) {
        append(character, source);
      }

      assert.strictEqual(await written(), settings("http://[redacted]@localhost:8080").repeat(line.length));
    });
  }

  test("it is left out when it holds characters that mean something in a pattern", async () => {
    const address = "http://user:m.a*d+e^$&{1}(u)|[p]'!@localhost:8080";
    tunnelLogger.protectOutput(TUNNEL_ID, address);

    append(settings(address));

    assert.strictEqual(await written(), settings("http://[redacted]@localhost:8080"));
  });

  test("the same words elsewhere in the output stay", async () => {
    const other = "INF web: GET http://web.example/web 200, mail web@example.com or ops-web@example.com\n";
    tunnelLogger.protectOutput(TUNNEL_ID, "http://web@localhost:8080");

    append(settings("http://web@localhost:8080") + other);

    assert.strictEqual(await written(), settings("http://[redacted]@localhost:8080") + other);
  });

  test("a line of one stream is not cut apart by the other stream", async () => {
    const address = "http://user:made-up-three@localhost:8080";
    const line = settings(address);
    const cut = line.indexOf("up-three");
    tunnelLogger.protectOutput(TUNNEL_ID, address);

    append(line.slice(0, cut), "stderr");
    append("a line on the other stream\n", "stdout");
    append(line.slice(cut), "stderr");

    assert.strictEqual(
      await written(),
      "a line on the other stream\n" + settings("http://[redacted]@localhost:8080"),
    );
  });

  test("it is left out while the log is being rotated, and no line is lost", async function () {
    this.timeout(20000);
    const address = "http://user:made-up-four@localhost:8080";
    const line = settings(address);
    const small = new TunnelLogger(createRecordingLogger().logger, folder, { maxLogSize: 4096 });
    const checks: Promise<void>[] = [];
    const checkAndRotate = (small as any).checkAndRotateLogs.bind(small);
    (small as any).checkAndRotateLogs = (id: string) => {
      const check = checkAndRotate(id);
      checks.push(check);
      return check;
    };
    // A check looks at the size of the file, which on a busy machine lags behind what was appended
    const writtenOut = () =>
      new Promise<unknown>((resolve) => {
        const stream: fs.WriteStream | undefined = (small as any).activeStreams.get(TUNNEL_ID);
        if (stream && !stream.writableEnded) {
          stream.write("", resolve);
        } else {
          setImmediate(resolve);
        }
      });
    small.protectOutput(TUNNEL_ID, address);

    for (let i = 0; i < 120; i++) {
      // Cut inside the password, with time for a rotation to run between the two pieces
      const cut = line.indexOf("up-four");
      small.appendOutput(TUNNEL_ID, line.slice(0, cut));
      if (i % 10 === 0) {
        await writtenOut();
      }
      small.appendOutput(TUNNEL_ID, line.slice(cut));
    }
    for (let i = 0; i < checks.length; i++) {
      await checks[i];
    }
    await small.closeStream(TUNNEL_ID);

    const logs = path.join(folder, "logs", "tunnels");
    const files = fs.readdirSync(logs);
    const content = files.map((file) => fs.readFileSync(path.join(logs, file), "utf8")).join("");
    assert.ok(files.length >= 2, `expected a rotation, got ${files.join(", ")}`);
    assert.ok(!content.includes("up-four"), "the password was written");
    assert.strictEqual(content.split("url:http://[redacted]@localhost:8080]\n").length - 1, 120);
  });

  test("a last line without an end is written once the output has ended", async () => {
    tunnelLogger.protectOutput(TUNNEL_ID, "http://user:made-up-five@localhost:8080");

    append("first\nlast words, http://user:made-up-five@localh", "stderr");
    assert.strictEqual(await written(), "first\n");
    tunnelLogger.flushOutput(TUNNEL_ID);

    assert.strictEqual(await written(), "first\nlast words, http://[redacted]@localh");
  });

  test("a last line without an end is written when the logger is disposed", async () => {
    tunnelLogger.protectOutput(TUNNEL_ID, "http://user:made-up-six@localhost:8080");

    append("last words");
    await tunnelLogger.dispose();

    const log = await contentWith("last words", () => tunnelLog(folder, TUNNEL_ID));
    assert.strictEqual(log, "last words");
  });

  test("a line that never ends is not held in memory, and the password in it is still left out", async function () {
    this.timeout(20000);
    const address = "http://user:made up\u00a0\u00a0\u00a0seven@localhost";
    // The longest form it is printed in
    const printed = address.replace(/\u00a0/g, "\\u00a0");
    const padding = "x".repeat(70 * 1024);
    const held = () => [...(tunnelLogger as any).held.values()].join("").length;

    // The long line is cut off at every place inside the address
    for (let cut = 1; cut < printed.length; cut++) {
      tunnelLogger.protectOutput(TUNNEL_ID, address);
      append(padding + printed.slice(0, cut));
      assert.ok(held() < 200, `${held()} characters held`);
      append(printed.slice(cut));
      append("\n");
    }

    const expected = `${padding}http://[redacted]@localhost\n`;
    assert.strictEqual(await written(), expected.repeat(printed.length - 1));
  });

  test("it is left out in every form it may be printed in", async () => {
    // Typed with an encoded space, a quote and a letter that takes two bytes
    tunnelLogger.protectOutput(TUNNEL_ID, 'http://user:made%20up"eight-ä@localhost');

    const forms = [
      'user:made%20up"eight-ä',
      'user:made up"eight-ä',
      "user:made%20up%22eight-%C3%A4",
      "user%3Amade%20up%22eight-%c3%a4",
      'user:made up\\"eight-ä',
    ];
    for (const form of forms) {
      append(`url:http://${form}@localhost\n`);
    }

    assert.strictEqual(await written(), "url:http://[redacted]@localhost\n".repeat(forms.length));
  });

  // cloudflared quotes some lines as Go does, which writes what is not printable as an escape
  for (const [name, character, escape] of [
    ["a non-breaking space", "\u00a0", "\\u00a0"],
    ["a tab", "\t", "\\t"],
    ["a control character", "\u0001", "\\x01"],
    ["an invisible character above U+FFFF", "\u{e0001}", "\\U000e0001"],
  ] as const) {
    test(`it is left out where ${name} in it is printed as an escape (TUNNEL-117)`, async () => {
      const address = `http://user:made${character}up-escaped@localhost:8080`;
      tunnelLogger.protectOutput(TUNNEL_ID, address);

      const output = refused(address.replace(character, escape));
      for (let cut = 1; cut < output.length; cut++) {
        append(output.slice(0, cut));
        append(output.slice(cut));
      }

      assert.strictEqual(await written(), refused("http://[redacted]@localhost:8080").repeat(output.length - 1));
    });
  }

  test("a user name without a password is left out too", async () => {
    tunnelLogger.protectOutput(TUNNEL_ID, "http://made up nine@localhost");

    append(settings("http://made up nine@localhost"));

    assert.strictEqual(await written(), settings("http://[redacted]@localhost"));
  });

  test("the output of an address without a password is written as it arrives", async () => {
    tunnelLogger.protectOutput(TUNNEL_ID, "http://localhost:8080");

    append("half a line, mail a@b");

    assert.strictEqual(await written(), "half a line, mail a@b");
  });
});

suite("A target address's password on screen and in extension.log (TUNNEL-114)", () => {
  const shared = Logger as unknown as { instance?: Logger };
  let sandbox: sinon.SinonSandbox;
  let previous: Logger | undefined;
  let logger: Logger;
  let panel: string[];
  let onScreen: string[];
  let folder: string;
  let spawn: FakeSpawn;
  let registry: TunnelProcessRegistry;
  let manager: TunnelManager;

  setup(() => {
    sandbox = sinon.createSandbox();
    panel = [];
    onScreen = [];
    sandbox.stub(vscode.window, "createOutputChannel").returns({
      appendLine: (line: string) => panel.push(line),
      show: () => undefined,
      dispose: () => undefined,
    } as never);
    const record = async (message: unknown) => {
      onScreen.push(JSON.stringify(message));
      return undefined;
    };
    sandbox.stub(Messages, "showInfo").callsFake(record);
    sandbox.stub(Messages, "showError").callsFake(record);
    folder = temporaryFolder();
    previous = shared.instance;
    shared.instance = undefined;
    logger = Logger.initialize({ extensionPath: folder, subscriptions: [] } as unknown as vscode.ExtensionContext);

    spawn = createFakeSpawn();
    registry = new TunnelProcessRegistry({
      memento: new TestMemento(),
      logger,
      spawn: spawn.spawn,
      kill: createFakeKill(() => spawn.children).kill,
      probe: async () => ({ state: "dead" }),
    });
    const context = {
      globalStoragePath: folder,
      workspaceState: new TestMemento(),
      globalState: new TestMemento(),
    } as unknown as vscode.ExtensionContext;
    const api = {
      getTunnelInfo: async () => ({ name: "web", account_tag: "account" }),
      getTunnelToken: async () => "made-up-token",
    } as any;
    const profiles = { getActiveProfile: async () => "profile", getProfileAccountId: async () => "account" } as any;
    manager = new TunnelManager(context, logger, api, profiles, registry, {
      locate: async () => "/fake/bin/cloudflared",
    });
  });

  teardown(async () => {
    await manager.stopAllOwned(500);
    manager.dispose();
    registry.dispose();
    await written();
    shared.instance = previous;
    sandbox.restore();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  /** The Output panel and, once it is all written out, extension.log */
  async function written(): Promise<[string, string]> {
    const stream = (logger as unknown as { fileStream: fs.WriteStream }).fileStream;
    if (!stream.writableEnded) {
      await new Promise((resolve) => {
        stream.once("close", resolve);
        stream.end();
      });
    }
    return [panel.join("\n"), fs.readFileSync(path.join(folder, "logs", "extension.log"), "utf8")];
  }

  async function nextChild(): Promise<FakeChild> {
    for (let i = 0; i < 500 && spawn.children.length === 0; i++) {
      await wait(10);
    }
    await wait(5);
    return spawn.children[0];
  }

  function ownLog(prefix: string, lastWords: string): Promise<string> {
    const logs = path.join(folder, "logs", "tunnels");
    return contentWith(lastWords, () => {
      const name = fs.readdirSync(logs).find((file) => file.startsWith(prefix));
      return name && path.join(logs, name);
    });
  }

  async function assertNowhere(secret: string, tunnelFile: string): Promise<void> {
    const places = [...(await written()), tunnelFile, onScreen.join("\n")];
    for (const [index, place] of places.entries()) {
      assert.ok(!place.includes(secret), `${secret} is in place ${index}:\n${place}`);
    }
    for (const place of places.slice(0, 3)) {
      assert.ok(place.includes("[redacted]@localhost:8080"), `the address is missing:\n${place}`);
    }
  }

  test("a password with a space, in a quick tunnel that cloudflared refuses", async () => {
    // Digits and a space first: a pattern would take this for a port and the text after it
    const address = "http://user:10 made up@localhost:8080";
    const output = settings(address) + refused(address);
    const failed = assert.rejects(manager.createQuickTunnel(address));
    const child = await nextChild();

    child.write(output.slice(0, output.indexOf("made up")), "stderr");
    child.write(output.slice(output.indexOf("made up")), "stderr");
    child.exit(1);
    // What is still in the pipe arrives after the exit, and need not end in a line end
    child.write("the last ", "stderr");
    child.write("words", "stderr");
    child.emit("close", 1, null);
    await failed;

    const log = await ownLog("quick-8080-", "the last words");
    // The reason quotes the address, so it is withheld
    assert.strictEqual(onScreen[onScreen.length - 1], JSON.stringify("An error occurred"));
    await assertNowhere("made up", log);
  });

  test("a password with a character that is split between two reads", async () => {
    const address = "http://user:made-up-tän@localhost:8080";
    const output = Buffer.from(settings(address) + `INF |  ${URL_A}  |\n`);
    const started = manager.createQuickTunnel(address);
    const child = await nextChild();

    // Between the two bytes of the "ä"
    const cut = output.indexOf("ä") + 1;
    child.stderr.write(output.subarray(0, cut));
    child.stderr.write(output.subarray(cut));
    await started;

    const log = await ownLog("quick-8080-", `${URL_A}  |\n`);
    assert.ok(log.includes(settings("http://[redacted]@localhost:8080")), log);
    await assertNowhere("made-up-t", log);
  });

  test("a password with a space, in a named tunnel whose output ends mid-line", async () => {
    const address = "http://user:made up eleven@localhost:8080";
    const output = settings(address) + `the last words about ${address}`;
    await manager.runTunnel(TUNNEL_ID, address);
    const child = await nextChild();

    child.write(output.slice(0, 100), "stderr");
    child.write(output.slice(100), "stderr");
    child.exit(0);
    child.emit("close", 0, null);

    const log = await ownLog(TUNNEL_ID, "the last words about http://[redacted]@localhost:8080");
    await assertNowhere("made up eleven", log);
  });

  test("the command logs no password before the tunnel is started", async () => {
    const commands: Record<string, () => Promise<unknown>> = {};
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    sandbox.stub(cloudflaredUtils, "checkAndPromptCloudflared").resolves(true);
    sandbox.stub(vscode.window, "showInputBox").resolves("");
    typeInAddressBox(sandbox, () => "http://user:12 made up@localhost:8080");
    registerQuickTunnelCommands(
      { subscriptions: [] } as unknown as vscode.ExtensionContext,
      {
        addQuickTunnel: async () => undefined,
        tunnelManager: { listOwnedTunnels: () => [], onTunnelEvent: () => ({ dispose: () => undefined }) },
      } as any,
    );

    await commands["tunnelfy.createQuickTunnel"]();

    for (const output of await written()) {
      assert.ok(output.includes("with URL http://[redacted]@localhost:8080"), output);
      assert.ok(!output.includes("made up"), output);
    }
  });

  test("the start tunnel command logs no password, whatever fails after the address is typed", async () => {
    const address = "http://user:made up fifteen@localhost:8080";
    const commands: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    sandbox.stub(cloudflaredUtils, "checkAndPromptCloudflared").resolves(true);
    sandbox.stub(vscode.window, "showInputBox").resolves(` ${address} `);
    // The step after the address is typed, failing with an error that quotes it
    const api = {
      listTunnels: async () => [{ connections: [] }],
      listZones: async () => {
        throw new Error(`no answer for ${address}`);
      },
    } as any;
    registerTunnelCommands(
      { subscriptions: [] } as unknown as vscode.ExtensionContext,
      {} as any, api, {} as any, {} as any, {} as any, {} as any, logger,
    );

    await commands["tunnelfy.startTunnel"](new TunnelTreeItem("web", TUNNEL_ID, "stopped", "local", false));

    for (const output of await written()) {
      assert.ok(output.includes("no answer for http://[redacted]@localhost:8080"), output);
      assert.ok(!output.includes("fifteen"), output);
    }
  });

  test("a password that looks like a token in part is removed whole", async () => {
    const address = "http://user:made up fourteen eyJmadeUpValue@localhost:8080";
    rememberUrlPassword(address);

    logger.info(LogComponent.TUNNEL, `for ${address}`);

    for (const output of await written()) {
      assert.ok(output.includes("for http://[redacted]@localhost:8080"), output);
    }
  });

  test("a password that ends in another one is removed whole", async () => {
    rememberUrlPassword("http://sixteen@localhost:8080");
    const address = "http://user:made up:sixteen@localhost:8080";
    rememberUrlPassword(address);

    logger.info(LogComponent.TUNNEL, `for ${address}`);

    for (const output of await written()) {
      assert.ok(output.includes("for http://[redacted]@localhost:8080"), output);
    }
  });

  test("ordinary text between an address and a later @ stays", async () => {
    rememberUrlPassword("http://user:made up thirteen@localhost:8080");
    const text = "no reply from http://localhost:8080, ask bob@example.com or see //host: a@b";

    logger.info(LogComponent.TUNNEL, text);

    for (const output of await written()) {
      assert.ok(output.includes(text), output);
    }
  });
});

// Without a scheme and "//", new URL() reads "admin:" as the scheme and finds no password to leave out
const REFUSED_WITH_AN_AT = [
  "admin:made-up@localhost",
  "admin:made-up@localhost:8080",
  "admin:made//up@localhost",
  // One slash is not the two that a password needs before it
  "admin:/made-up@localhost",
  // The scheme and "//" have to be at the start
  "admin:made-up@localhost/?next=http://example.com",
  // No password in it, and refused all the same: an "@" after a "/" would let the one above through
  "localhost:5173/@vite/client",
];
const STILL_ACCEPTED = [
  "http://admin:made-up@localhost:8080",
  " http://admin:made-up@localhost:8080",
  "http://localhost:5173/@vite/client",
  "localhost:8080",
  "8080",
];

suite("Addresses the two address boxes refuse (TUNNEL-114)", () => {
  let sandbox: sinon.SinonSandbox;
  let commands: Record<string, (...args: unknown[]) => Promise<unknown>>;
  let validate: ((value: string) => unknown) | undefined;
  /** The quick tunnel command's box, and the command that waits for it */
  let boxes: FakeQuickPick[];
  let waiting: Promise<unknown> | undefined;

  setup(() => {
    sandbox = sinon.createSandbox();
    commands = {};
    validate = undefined;
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    sandbox.stub(cloudflaredUtils, "checkAndPromptCloudflared").resolves(true);
    sandbox.stub(listeningPorts, "findListeningPorts").resolves([]);
    boxes = fakeQuickPicks(sandbox);
    waiting = undefined;
    // Keeps the check of the named tunnel's address box, and leaves the box as Escape does
    sandbox.stub(vscode.window, "showInputBox").callsFake((async (options: vscode.InputBoxOptions) => {
      if (options.prompt !== Messages.ADDRESS_INPUT_PROMPT) {
        return "";
      }
      validate = options.validateInput;
      return undefined;
    }) as never);
  });

  teardown(async () => {
    boxes.forEach((box) => box.hide());
    await waiting;
    sandbox.restore();
  });

  const context = () => ({ subscriptions: [] }) as unknown as vscode.ExtensionContext;

  /** What a box says about a typed value: the refusal, or nothing */
  type Check = (value: string) => unknown;

  const addressBoxes: ReadonlyArray<readonly [string, () => Promise<Check>]> = [
    ["quick tunnel", async () => {
      registerQuickTunnelCommands(context(), {
        tunnelManager: { listOwnedTunnels: () => [], onTunnelEvent: () => ({ dispose: () => undefined }) },
      } as any);
      // The command goes on only once its box is left
      waiting = commands["tunnelfy.createQuickTunnel"]();
      for (let i = 0; i < 100 && !boxes[0]?.shown; i++) {
        await wait(5);
      }
      const box = boxes[0];
      assert.ok(box?.shown, "no address was asked for");
      return (value) => {
        box.type(value);
        const [first] = box.items;
        if ([Messages.QUICK_TUNNEL_BOX_PORT, Messages.QUICK_TUNNEL_BOX_ADDRESS].includes(first.description)) {
          return null;
        }
        // Enter does nothing with a refused value
        box.enter();
        assert.ok(!box.disposed, `Enter took "${value}"`);
        return first.label;
      };
    }],
    ["named tunnel", async () => {
      const api = { listTunnels: async () => [{ connections: [] }] } as any;
      registerTunnelCommands(
        context(), {} as any, api, {} as any, {} as any, {} as any, {} as any, createRecordingLogger().logger,
      );
      await commands["tunnelfy.startTunnel"](new TunnelTreeItem("web", TUNNEL_ID, "stopped", "local", false));
      assert.ok(validate, "no address was asked for");
      return validate;
    }],
  ];

  for (const [kind, boxCheck] of addressBoxes) {
    test(`a password that cuts the host part apart is refused by the box for a ${kind} (TUNNEL-117)`, async () => {
      const check = await boxCheck();

      for (const address of [
        "http://user:12/34@localhost",
        "http://user:12#34@localhost",
        "http://user:12?34@localhost",
        "http://user:12\\34@localhost",
        "http://user:/made-up@localhost:8080",
        "tcp://user:/made-up@localhost:8080",
        "http://user:?made/up@localhost",
        "http://user:#made/up@localhost",
        "http://user:\\made/up@localhost",
        "tcp:////user:made-up@localhost:22",
        "tcp:///user:made-up@localhost:22",
        "ssh:////user:made-up@localhost:22",
      ]) {
        assert.strictEqual(check(address), Messages.ADDRESS_INPUT_VALIDATION_ERROR, `"${address}"`);
      }
    });

    test(`a slash in the password is refused by the box for a ${kind}, a space is not`, async () => {
      const check = await boxCheck();

      assert.strictEqual(check("http://user:made/up@localhost:8080"), Messages.ADDRESS_INPUT_VALIDATION_ERROR);
      assert.strictEqual(check("http://user:made up@localhost:8080"), null);
    });

    test(`an @ without a scheme and // before it is refused by the box for a ${kind}`, async () => {
      const check = await boxCheck();

      for (const address of REFUSED_WITH_AN_AT) {
        assert.strictEqual(check(address), Messages.ADDRESS_INPUT_VALIDATION_ERROR, `"${address}"`);
        // The box refuses most of these for their form too, so the rule about passwords is also asked
        assert.ok(hasUnreadablePassword(address), `"${address}"`);
      }
    });

    test(`an @ after a scheme and //, or an address without one, is accepted by the box for a ${kind}`, async () => {
      const check = await boxCheck();

      for (const address of STILL_ACCEPTED) {
        assert.strictEqual(check(address), null, `"${address}"`);
      }
    });
  }
});
