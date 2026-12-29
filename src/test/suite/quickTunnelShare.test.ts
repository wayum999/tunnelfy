import * as assert from "assert";
import * as vscode from "vscode";
import * as sinon from "sinon";
import * as cloudflaredUtils from "../../utils/cloudflaredUtils";
import * as walkthroughProgress from "../../services/walkthroughProgress";
import { registerQuickTunnelCommands } from "../../commands/quickTunnelCommands";
import { announceQuickTunnel, openQuickTunnel, showQuickTunnelQr } from "../../commands/quickTunnelShare";
import { QuickTunnelTreeItem } from "../../views/quickTunnelTreeView";
import { QuickTunnelConnection, QuickTunnelResult, TunnelManager } from "../../services/cloudflared";
import { TunnelProcessRegistry } from "../../services/cloudflared/TunnelProcessRegistry";
import { CLIPBOARD_TIMEOUT_MS, copyTokenToClipboard, isTokenOnClipboard } from "../../utils/clipboard";
import { Logger } from "../../utils/logger";
import { Messages } from "../../utils/messages";
import { createFakeKill, createFakeSpawn, createRecordingLogger, FakeSpawn, tick, wait } from "./fakeProcess";
import { FakeQuickPick, typeInAddressBox } from "./fakeQuickPick";
import { TestMemento, waitForExtensionActivation } from "./testUtils";

// The clipboard, the messages and cloudflared are all stand-ins: nothing of this machine is changed

const URL_A = "https://alpha-bravo.trycloudflare.com";
const COPIED = "The address is on your clipboard.";
const COPY_FAILED = "The address could not be copied to your clipboard.";
const TOKEN_KEPT =
  "The address was not copied, because your clipboard holds a tunnel token. Click the tunnel's row to copy it.";
const RUNNING = `Quick tunnel is running at ${URL_A}.`;
const NOT_CONNECTED =
  `Quick tunnel has the address ${URL_A}, but it is not connected to Cloudflare yet, so the address may not work.`;
const ENDED_EARLY = "Quick tunnel stopped before it connected to Cloudflare. Its address does not work.";

/** The editor's clipboard, held in the test */
class FakeClipboard {
  text = "what was there";
  readonly written: string[] = [];
  readonly readText = sinon.spy(async () => this.text);
  readonly writeText = sinon.spy(async (value: string) => {
    this.written.push(value);
    this.text = value;
  });
}

/** What the user is shown, and what is done to the clipboard */
function fakeDesktop(sandbox: sinon.SinonSandbox) {
  const clipboard = new FakeClipboard();
  const asFake = {
    readText: () => clipboard.readText(),
    writeText: (value: string) => clipboard.writeText(value),
  };
  sandbox.stub(vscode.env, "clipboard").value(asFake);
  const infos: Array<[string, ...string[]]> = [];
  const errors: string[] = [];
  sandbox.stub(Messages, "showInfo").callsFake(async (message: string, ...items: string[]) => {
    infos.push([message, ...items]);
    return undefined;
  });
  sandbox.stub(Messages, "showError").callsFake(async (message: unknown) => {
    errors.push(String(message));
    return undefined;
  });
  const said = () => infos.map(([message]) => message);
  return { clipboard, asFake, infos, errors, said };
}

function started(
  connected: QuickTunnelConnection | Promise<QuickTunnelConnection>,
  name?: string,
  url = "http://localhost:8080",
): QuickTunnelResult {
  return { tunnelId: "quick-8080-1", url, tunnelUrl: URL_A, name, connected: Promise.resolve(connected) };
}

const LISTED = { tunnelId: "quick-8080-1", port: 8080, url: "http://localhost:8080", tunnelUrl: URL_A };

/** For the announcements where no QR code is asked for */
const NO_PANELS = { show: () => true };
const NO_EVENTS = () => ({ dispose: () => undefined });

/** The manager as the announcement sees it, with one tunnel in the given state */
const tunnels = (state: "running" | "stopped" | "exited") => ({
  quickTunnelState: () => state,
  getQuickTunnels: async () => (state === "running" ? [LISTED] : []),
});

suite("The ready message of a quick tunnel (TUNNEL-101)", () => {
  let sandbox: sinon.SinonSandbox;
  let desktop: ReturnType<typeof fakeDesktop>;

  setup(() => {
    sandbox = sinon.createSandbox();
    desktop = fakeDesktop(sandbox);
  });

  teardown(() => sandbox.restore());

  test("a connected tunnel's address is copied and said to be, once", async () => {
    await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

    assert.deepStrictEqual(desktop.clipboard.written, [URL_A]);
    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
    assert.deepStrictEqual(desktop.errors, []);
  });

  test("the message names the tunnel", async () => {
    await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected", "web"));

    assert.deepStrictEqual(desktop.said(), [`Quick tunnel "web" is running at ${URL_A}. ${COPIED}`]);
  });

  test("nothing is shown or copied while the connection is awaited", async () => {
    let connect!: (how: QuickTunnelConnection) => void;
    const announced = announceQuickTunnel(
      tunnels("running"),
      NO_PANELS,
      started(new Promise<QuickTunnelConnection>((resolve) => (connect = resolve))),
    );
    await tick();
    assert.deepStrictEqual([desktop.said(), desktop.clipboard.written], [[], []]);

    connect("connected");
    await announced;

    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
  });

  test("a tunnel not connected in time is copied, with the words that say so", async () => {
    await announceQuickTunnel(tunnels("running"), NO_PANELS, started("timeout"));

    assert.deepStrictEqual(desktop.clipboard.written, [URL_A]);
    assert.deepStrictEqual(desktop.said(), [`${NOT_CONNECTED} ${COPIED}`]);
  });

  for (const how of ["stopped", "connected", "timeout", "exited"] as const) {
    test(`a tunnel that was stopped gets nothing, after a wait that ended as ${how}`, async () => {
      await announceQuickTunnel(tunnels("stopped"), NO_PANELS, started(how));

      assert.deepStrictEqual([desktop.said(), desktop.errors, desktop.clipboard.written], [[], [], []]);
    });
  }

  for (const [how, state] of [
    ["exited", "exited"],
    ["connected", "exited"],
    ["timeout", "exited"],
  ] as const) {
    test(`a tunnel that ended by itself (${how}, then ${state}) gets the one error and no copy`, async () => {
      await announceQuickTunnel(tunnels(state), NO_PANELS, started(how));

      assert.deepStrictEqual(desktop.errors, [ENDED_EARLY]);
      assert.deepStrictEqual(desktop.said(), []);
      assert.strictEqual(desktop.clipboard.text, "what was there");
    });
  }

  test("a tunnel that ends while the clipboard is being looked at is not copied", async () => {
    let state: "running" | "exited" = "running";
    const tokens = fakeTokens(sandbox);
    await tokens.copy("made-up-token-ending");
    desktop.clipboard.text = "something else";
    desktop.clipboard.written.length = 0;
    desktop.asFake.readText = async () => {
      state = "exited";
      return desktop.clipboard.text;
    };

    await announceQuickTunnel({ ...tunnels("running"), quickTunnelState: () => state }, NO_PANELS, started("connected"));

    assert.deepStrictEqual([desktop.errors, desktop.clipboard.written], [[ENDED_EARLY], []]);
    await tokens.clear();
  });

  test("a copy that fails is said to have failed", async () => {
    desktop.asFake.writeText = async () => {
      throw new Error("made-up refusal");
    };

    await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPY_FAILED}`]);
  });

  test("a password in the local address is neither shown, copied nor logged", async () => {
    const logged: unknown[] = [];
    for (const level of ["info", "warn", "error", "debug"] as const) {
      sandbox.stub(Logger.getInstance(), level).callsFake((...args: unknown[]) => void logged.push(...args));
    }
    desktop.asFake.writeText = async () => {
      throw new Error("made-up refusal");
    };

    await announceQuickTunnel(
      tunnels("running"),
      NO_PANELS,
      started("connected", undefined, "http://admin:made-up-password@localhost:8080"),
    );

    assert.strictEqual(logged.length > 0, true, "the failed copy was not logged");
    assert.ok(!JSON.stringify([desktop.infos, logged]).includes("made-up-password"));
  });

  /** Copies made-up tokens as the copy command does, with the clearing held back until asked */
  function fakeTokens(box: sinon.SinonSandbox) {
    const clock = box.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    box.stub(Messages, "showWarning").resolves("Continue");
    const audit = { recordEvent: async () => undefined };
    return {
      copy: (token: string) => copyTokenToClipboard(token, audit as never),
      tick: (ms: number) => clock.tickAsync(ms),
      clear: () => clock.tickAsync(CLIPBOARD_TIMEOUT_MS),
    };
  }

  suite("and the note of a copied token, when something fails", () => {
    const refusal = async () => {
      throw new Error("made-up refusal");
    };
    let clock: sinon.SinonFakeTimers;

    setup(() => {
      clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      sandbox.stub(Messages, "showWarning").resolves("Continue");
    });

    const copyToken = (token: string, recordEvent: () => Promise<void> = async () => undefined) =>
      copyTokenToClipboard(token, { recordEvent } as never);

    /** True while the token is still noted: it is put on the clipboard so that the note can answer */
    async function noted(token: string): Promise<boolean> {
      desktop.clipboard.text = token;
      return isTokenOnClipboard();
    }

    test("a token that could not be written is forgotten at once", async () => {
      desktop.asFake.writeText = refusal;

      await assert.rejects(copyToken("made-up-token-unwritten"), /made-up refusal/);

      assert.strictEqual(await noted("made-up-token-unwritten"), false);
    });

    test("a token whose copy could not be recorded is protected, then forgotten after 30 seconds", async () => {
      await assert.rejects(copyToken("made-up-token-unrecorded", refusal), /made-up refusal/);

      await clock.tickAsync(CLIPBOARD_TIMEOUT_MS - 1);
      assert.strictEqual(await noted("made-up-token-unrecorded"), true);
      await clock.tickAsync(1);
      assert.strictEqual(await noted("made-up-token-unrecorded"), false);
      // Nothing clears it in this case, as before
      assert.strictEqual(desktop.clipboard.text, "made-up-token-unrecorded");
    });

    for (const [what, token, breakClipboard] of [
      ["read", "made-up-token-clear-unread", () => (desktop.asFake.readText = refusal)],
      ["written", "made-up-token-clear-unwritten", () => (desktop.asFake.writeText = refusal)],
    ] as const) {
      test(`a token is forgotten after 30 seconds when the clipboard cannot be ${what} to clear it`, async () => {
        await copyToken(token);
        const working = { readText: desktop.asFake.readText, writeText: desktop.asFake.writeText };
        breakClipboard();

        await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);

        Object.assign(desktop.asFake, working);
        assert.strictEqual(await noted(token), false);
      });
    }
  });

  suite("and a copied tunnel token", () => {
    let tokens: ReturnType<typeof fakeTokens>;

    setup(() => {
      tokens = fakeTokens(sandbox);
    });

    teardown(() => tokens.clear());

    // In a window of its own, whose store knows of no copy: an earlier note or the shared time
    // would hide a token that is noted too late
    test("a token on its way to the clipboard is not overwritten", async () => {
      // One request after the other, each taking its time, as the editor answers them
      const { readText, writeText } = desktop.asFake;
      let last: Promise<unknown> = Promise.resolve();
      const inTurn = <T>(request: () => Promise<T>): Promise<T> => {
        const answer = last.then(tick).then(request);
        last = answer;
        return answer;
      };
      let begin!: () => void;
      const begun = new Promise<void>((resolve) => (begin = resolve));
      desktop.asFake.readText = () => inTurn(readText);
      desktop.asFake.writeText = (value) => {
        begin();
        return inTurn(() => writeText(value));
      };
      const window = newWindow({ get: () => undefined, update: async () => undefined });
      const copying = window.copyToken("made-up-token-on-its-way");
      await begun;

      await window.ready();

      await copying;
      assert.strictEqual(desktop.clipboard.text, "made-up-token-on-its-way");
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${TOKEN_KEPT}`]);
    });

    test("a token on the clipboard is not overwritten", async () => {
      await tokens.copy("made-up-token-kept");

      await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

      assert.strictEqual(desktop.clipboard.text, "made-up-token-kept");
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${TOKEN_KEPT}`]);
    });

    test("once the token has been cleared the address is copied", async () => {
      await tokens.copy("made-up-token-cleared");
      await tokens.clear();
      assert.strictEqual(desktop.clipboard.text, "");

      await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

      assert.strictEqual(desktop.clipboard.text, URL_A);
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
    });

    test("a token the user has since replaced is in nobody's way", async () => {
      await tokens.copy("made-up-token-replaced");
      desktop.clipboard.text = "something else";

      await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

      assert.strictEqual(desktop.clipboard.text, URL_A);
    });

    test("a second token stays protected when the first one's time is up", async () => {
      await tokens.copy("made-up-token-first");
      await tokens.tick(20_000);
      await tokens.copy("made-up-token-second");
      await tokens.tick(15_000);

      await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

      assert.strictEqual(desktop.clipboard.text, "made-up-token-second");
    });

    test("a token whose clearing was called off is still not overwritten", async () => {
      (await tokens.copy("made-up-token-left")).dispose();
      await tokens.clear();

      await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

      assert.strictEqual(desktop.clipboard.text, "made-up-token-left");
    });

    test("a token copied while the clipboard is being read is not overwritten", async () => {
      await tokens.copy("made-up-token-old");
      desktop.clipboard.text = "something else";
      let reads = 0;
      desktop.asFake.readText = async () => {
        // The answer of the first read is what was there before the copy that follows it
        const answer = desktop.clipboard.text;
        if (++reads === 1) {
          await tokens.copy("made-up-token-new");
        }
        return answer;
      };

      await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

      assert.strictEqual(desktop.clipboard.text, "made-up-token-new");
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${TOKEN_KEPT}`]);
    });

    test("a clipboard that cannot be read is not written, and the message says so", async () => {
      await tokens.copy("made-up-token-unread");
      const read = desktop.asFake.readText;
      desktop.asFake.readText = async () => {
        throw new Error("made-up refusal");
      };

      await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

      desktop.asFake.readText = read;
      assert.strictEqual(desktop.clipboard.text, "made-up-token-unread");
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPY_FAILED}`]);
    });

    test("a copied token stays for 30 seconds and is then cleared", async () => {
      await tokens.copy("made-up-token-timed");

      await tokens.tick(29_999);
      assert.strictEqual(desktop.clipboard.text, "made-up-token-timed");
      await tokens.tick(1);
      assert.strictEqual(desktop.clipboard.text, "");
    });

    test("an address copied after a token stays when the token's time is up", async () => {
      await tokens.copy("made-up-token-before");
      await desktop.asFake.writeText(URL_A);

      await tokens.clear();

      assert.strictEqual(desktop.clipboard.text, URL_A);
    });
  });
});

/** A window of its own: the clipboard module and the ready message, loaded once more */
function newWindow(store: Pick<vscode.Memento, "get" | "update">) {
  const files = ["../../utils/clipboard", "../../commands/quickTunnelShare"].map((file) => require.resolve(file));
  const loaded = files.map((file) => require.cache[file]);
  files.forEach((file) => delete require.cache[file]);
  const clipboard: typeof import("../../utils/clipboard") = require(files[0]);
  const share: typeof import("../../commands/quickTunnelShare") = require(files[1]);
  files.forEach((file, i) => (require.cache[file] = loaded[i]));
  clipboard.shareTokenCopyTimes(store);
  return {
    copyToken: (token: string) =>
      clipboard.copyTokenToClipboard(token, { recordEvent: async () => undefined } as never),
    ready: () => share.announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected")),
  };
}

suite("A tunnel token copied in another window (TUNNEL-101)", () => {
  const LAST_COPY = "tunnelfy.lastTokenCopyAt";
  const NOW = 1_800_000_000_000;
  const TOKEN = "eyJmade-up-token-of-one-window";
  let sandbox: sinon.SinonSandbox;
  let desktop: ReturnType<typeof fakeDesktop>;
  let store: TestMemento;
  let warn: sinon.SinonSpy;

  setup(() => {
    sandbox = sinon.createSandbox();
    desktop = fakeDesktop(sandbox);
    store = new TestMemento();
    sandbox.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    sandbox.stub(Messages, "showWarning").resolves("Continue");
    warn = sandbox.spy(Logger.getInstance(), "warn");
  });

  teardown(() => sandbox.restore());

  test("it is not overwritten, also by a window reloaded since", async () => {
    await newWindow(store).copyToken(TOKEN);

    await newWindow(store).ready();

    assert.strictEqual(desktop.clipboard.text, TOKEN);
    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${TOKEN_KEPT}`]);
  });

  test("it is not overwritten by a window that has a token of its own pending", async () => {
    const window = newWindow(store);
    await window.copyToken("eyJmade-up-token-copied-first");
    await newWindow(store).copyToken(TOKEN);

    await window.ready();

    assert.strictEqual(desktop.clipboard.text, TOKEN);
  });

  for (const [when, at, kept] of [
    ["just under 30 seconds old", NOW - 29_999, true],
    ["30 seconds old", NOW - 30_000, false],
    ["29 seconds ahead", NOW + 29_000, true],
    ["31 seconds ahead", NOW + 31_000, false],
  ] as const) {
    test(`with a time ${when} the token is ${kept ? "kept" : "replaced, and not even read"}`, async () => {
      await store.update(LAST_COPY, at);
      desktop.clipboard.text = TOKEN;

      await newWindow(store).ready();

      assert.strictEqual(desktop.clipboard.text, kept ? TOKEN : URL_A);
      assert.strictEqual(desktop.clipboard.readText.callCount, kept ? 1 : 0);
    });
  }

  for (const [what, text] of [
    ["ordinary text", "what was there"],
    ["a command that holds a token", `cloudflared tunnel run --token ${TOKEN}`],
  ]) {
    test(`${what} is replaced, whatever the time says`, async () => {
      await store.update(LAST_COPY, NOW);
      desktop.clipboard.text = text;

      await newWindow(store).ready();

      assert.strictEqual(desktop.clipboard.text, URL_A);
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
    });
  }

  test("the clipboard is not read when no token was ever copied", async () => {
    await newWindow(store).ready();

    assert.strictEqual(desktop.clipboard.readText.callCount, 0);
    assert.strictEqual(desktop.clipboard.text, URL_A);
  });

  test("only the time of the copy is stored", async () => {
    const update = sandbox.spy(store, "update");

    await newWindow(store).copyToken(TOKEN);

    assert.deepStrictEqual(update.args, [[LAST_COPY, NOW]]);
  });

  test("the time is stored before the write of the token begins", async () => {
    const kept = store.update.bind(store);
    // Takes its time, as the editor may
    store.update = async (key, value) => {
      await Promise.resolve();
      await kept(key, value);
    };
    const storedAtWrite: unknown[] = [];
    desktop.asFake.writeText = async () => {
      storedAtWrite.push(store.get(LAST_COPY));
    };

    await newWindow(store).copyToken(TOKEN);

    assert.deepStrictEqual(storedAtWrite, [NOW]);
  });

  test("its own window does not overwrite it while the time is still being stored", async () => {
    let stored!: () => void;
    store.update = () => new Promise<void>((resolve) => (stored = resolve));
    const window = newWindow(store);
    const copying = window.copyToken(TOKEN);
    await tick();
    let reads = 0;
    desktop.asFake.readText = async () => {
      // Asked before the token was written, answered after it
      const answer = desktop.clipboard.text;
      if (++reads === 1) {
        stored();
        await copying;
      }
      return answer;
    };
    // The token was noted, so its window reads the clipboard
    await window.ready();

    assert.strictEqual(desktop.clipboard.text, TOKEN);
    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${TOKEN_KEPT}`]);
  });

  test("a click on the row in the other window still replaces it", async () => {
    await newWindow(store).copyToken(TOKEN);
    const commands: Record<string, (item: unknown) => Promise<unknown>> = {};
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: never) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    registerQuickTunnelCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
      tunnelManager: { onTunnelEvent: NO_EVENTS },
    } as any);

    await commands["tunnelfy.copyQuickTunnelUrl"]({ tunnelUrl: URL_A });

    assert.strictEqual(desktop.clipboard.text, URL_A);
  });

  test("a time that cannot be stored does not stop the token copy", async () => {
    store.update = async () => {
      throw new Error("made-up refusal");
    };

    await newWindow(store).copyToken(TOKEN);

    assert.strictEqual(desktop.clipboard.text, TOKEN);
    assert.ok(warn.calledWithMatch(sinon.match.any, "made-up refusal"));
  });

  test("a time that cannot be read does not stop the copy of the address or the message", async () => {
    store.get = () => {
      throw new Error("made-up refusal");
    };

    await newWindow(store).ready();

    assert.strictEqual(desktop.clipboard.text, URL_A);
    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
    assert.ok(warn.calledWithMatch(sinon.match.any, "made-up refusal"));
  });
});

suite("Announcing a tunnel of the create command (TUNNEL-101)", () => {
  let sandbox: sinon.SinonSandbox;
  let desktop: ReturnType<typeof fakeDesktop>;

  setup(() => {
    sandbox = sinon.createSandbox();
    desktop = fakeDesktop(sandbox);
    typeInAddressBox(sandbox, () => "8080");
    sandbox.stub(cloudflaredUtils, "checkAndPromptCloudflared").resolves(true);
    sandbox.stub(vscode.window, "showInputBox").resolves("");
  });

  teardown(() => sandbox.restore());

  /** The create command, on a provider whose tunnel has the given wait */
  function createCommand(connected: Promise<QuickTunnelConnection>): () => Promise<unknown> {
    let create!: () => Promise<unknown>;
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      if (id === "tunnelfy.createQuickTunnel") {
        create = handler;
      }
      return { dispose: () => undefined };
    }) as never);
    registerQuickTunnelCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
      addQuickTunnel: async () => started(connected),
      tunnelManager: { ...tunnels("running"), listOwnedTunnels: () => [], onTunnelEvent: NO_EVENTS },
    } as any);
    return create;
  }

  test("the command ends without waiting for the connection, and the message comes later", async () => {
    let connect!: (how: QuickTunnelConnection) => void;
    const create = createCommand(new Promise((resolve) => (connect = resolve)));

    await create();
    assert.deepStrictEqual(desktop.said(), []);
    connect("connected");
    await tick();
    await tick();

    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
  });
});

// With the real manager and a fake cloudflared: one message for each start, whatever follows it
suite("One message for each start of a quick tunnel (TUNNEL-101)", () => {
  const CONNECTED = "2026-12-28T10:00:00Z INF Registered tunnel connection connIndex=0 protocol=quic\n";
  let sandbox: sinon.SinonSandbox;
  let desktop: ReturnType<typeof fakeDesktop>;
  let spawn: FakeSpawn;
  let registry: TunnelProcessRegistry;
  let manager: TunnelManager;

  setup(() => {
    sandbox = sinon.createSandbox();
    desktop = fakeDesktop(sandbox);
    spawn = createFakeSpawn();
    const kill = createFakeKill(() => spawn.children);
    const { logger } = createRecordingLogger();
    registry = new TunnelProcessRegistry({
      memento: new TestMemento(),
      logger,
      spawn: spawn.spawn,
      kill: kill.kill,
      probe: async () => ({ state: "dead" }),
    });
    sandbox.stub(TunnelManager.prototype as any, "findCloudflaredPath").resolves(process.execPath);
    const context = {
      globalStoragePath: __dirname,
      globalState: new TestMemento(),
      subscriptions: [],
    } as unknown as vscode.ExtensionContext;
    manager = new TunnelManager(context, logger, {} as never, {} as never, registry);
  });

  teardown(async () => {
    await manager.stopAllOwned(500);
    manager.dispose();
    registry.dispose();
    sandbox.restore();
  });

  /** A tunnel with its address, and its announcement under way */
  async function announced() {
    const pending = manager.createQuickTunnel(8080);
    for (let i = 0; i < 500 && spawn.children.length === 0; i++) {
      await wait(10);
    }
    await wait(5);
    const child = spawn.children[0];
    child.write(`INF |  ${URL_A}  |\n`, "stderr");
    const result = (await pending)!;
    const done = announceQuickTunnel(manager, NO_PANELS, result);
    // Without the message about the start itself
    const messages = async () => {
      await done;
      return [...desktop.said().filter((message) => message.includes(URL_A)), ...desktop.errors];
    };
    return { child, tunnelId: result.tunnelId, messages };
  }

  test("a tunnel that ends before it connects", async () => {
    const { child, messages } = await announced();

    child.exit(1);

    assert.deepStrictEqual(await messages(), [ENDED_EARLY]);
    assert.deepStrictEqual(desktop.clipboard.written, []);
  });

  test("a tunnel that ends right after it connected", async () => {
    const { child, messages } = await announced();

    child.write(CONNECTED, "stderr");
    child.exit(1);

    assert.deepStrictEqual(await messages(), [ENDED_EARLY]);
    assert.deepStrictEqual(desktop.clipboard.written, []);
  });

  test("a tunnel that connects more than once and ends later", async () => {
    const { child, messages } = await announced();

    child.write(CONNECTED, "stderr");
    child.write(CONNECTED, "stderr");
    assert.deepStrictEqual(await messages(), [`${RUNNING} ${COPIED}`]);
    child.exit(1);
    await tick();

    assert.deepStrictEqual(await messages(), [`${RUNNING} ${COPIED}`]);
  });

  for (const [when, before] of [
    ["before it connected", ""],
    ["right after it connected", CONNECTED],
  ] as const) {
    test(`a tunnel the user stops ${when} gets none`, async () => {
      const { child, tunnelId, messages } = await announced();

      if (before) {
        child.write(before, "stderr");
      }
      await manager.stopQuickTunnel(tunnelId);

      assert.deepStrictEqual(await messages(), []);
      assert.deepStrictEqual(desktop.clipboard.written, []);
    });
  }
});

const URL_B = "https://charlie-delta.trycloudflare.com";
const GONE = "That quick tunnel has stopped, so its address no longer works.";

suite("Open a quick tunnel in the browser (TUNNEL-101)", () => {
  const SECOND = {
    tunnelId: "quick-3000-2",
    port: 3000,
    url: "http://admin:made-up-password@localhost:3000",
    tunnelUrl: URL_B,
    name: "web",
  };
  let sandbox: sinon.SinonSandbox;
  let desktop: ReturnType<typeof fakeDesktop>;
  let listed: Array<typeof LISTED & { name?: string }>;
  let opened: string[];
  let openExternal: sinon.SinonStub;
  let pick: sinon.SinonStub;
  let commands: Record<string, (item?: QuickTunnelTreeItem) => Promise<unknown>>;
  let stopped: string[];

  const row = (tunnel: typeof LISTED & { name?: string }) =>
    new QuickTunnelTreeItem(tunnel.tunnelId, tunnel.port, "running", tunnel.url, tunnel.tunnelUrl, tunnel.name);
  const manager = {
    getQuickTunnels: async () => listed,
    listOwnedTunnels: () => [],
    quickTunnelState: () => "running" as const,
    onTunnelEvent: NO_EVENTS,
  };

  setup(() => {
    sandbox = sinon.createSandbox();
    desktop = fakeDesktop(sandbox);
    listed = [LISTED];
    opened = [];
    stopped = [];
    openExternal = sandbox.stub(vscode.env, "openExternal").callsFake(async (uri: vscode.Uri) => {
      opened.push(uri.toString());
      return true;
    });
    pick = sandbox.stub(vscode.window, "showQuickPick").resolves(undefined);
    commands = {};
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    registerQuickTunnelCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
      getChildren: async () => listed.map(row),
      removeQuickTunnel: async (tunnelId: string) => {
        stopped.push(tunnelId);
        return { tunnelId, outcome: "stopped" };
      },
      tunnelManager: manager,
    } as never);
  });

  teardown(() => sandbox.restore());

  const open = (item?: QuickTunnelTreeItem) => commands["tunnelfy.openQuickTunnel"](item);

  test("from a row, that row's address is opened and nothing is asked", async () => {
    listed = [LISTED, SECOND];

    await open(row(SECOND));

    assert.deepStrictEqual(opened, [`${URL_B}/`]);
    assert.strictEqual(pick.callCount, 0);
    assert.deepStrictEqual(desktop.said(), []);
    assert.deepStrictEqual(desktop.clipboard.written, []);
  });

  test("from the palette with no tunnel, it says so", async () => {
    listed = [];

    await open();

    assert.deepStrictEqual(desktop.said(), ["No quick tunnel is running. Start one with Tunnelfy: Create Quick Tunnel."]);
    assert.deepStrictEqual([opened, pick.callCount], [[], 0]);
  });

  test("from the palette with one tunnel, that one is opened without asking", async () => {
    await open();

    assert.deepStrictEqual(opened, [`${URL_A}/`]);
    assert.strictEqual(pick.callCount, 0);
  });

  test("from the palette with several, the one picked from the list is opened", async () => {
    listed = [LISTED, SECOND];
    pick.callsFake(async (items: unknown[]) => items[1]);

    await open();

    assert.deepStrictEqual(opened, [`${URL_B}/`]);
    const [items, options] = pick.firstCall.args;
    assert.strictEqual(options.placeHolder, "Select a quick tunnel to open");
    assert.deepStrictEqual(
      items.map((item: vscode.QuickPickItem) => [item.label, item.description, item.detail]),
      [
        ["Quick Tunnel on port 8080", "Port: 8080", URL_A],
        ["web", "Port: 3000", URL_B],
      ],
    );
    assert.ok(!JSON.stringify(items).includes("made-up-password"));
  });

  test("closing the list does nothing", async () => {
    listed = [LISTED, SECOND];

    await open();

    assert.deepStrictEqual([opened, desktop.said(), desktop.errors], [[], [], []]);
  });

  test("a row of a tunnel that has stopped opens nothing", async () => {
    const old = row(LISTED);
    listed = [];

    await open(old);

    assert.deepStrictEqual(opened, []);
    assert.deepStrictEqual(desktop.said(), [GONE]);
  });

  test("a tunnel that stops while the list is open is not opened", async () => {
    listed = [LISTED, SECOND];
    pick.callsFake(async (items: unknown[]) => {
      listed = [LISTED];
      return items[1];
    });

    await open();

    assert.deepStrictEqual(opened, []);
    assert.deepStrictEqual(desktop.said(), [GONE]);
  });

  for (const [what, refuse] of [
    ["is declined", () => openExternal.resolves(false)],
    ["fails", () => openExternal.rejects(new Error("made-up failure"))],
  ] as const) {
    test(`when opening ${what}, the address is shown`, async () => {
      refuse();

      await open(row(LISTED));

      assert.deepStrictEqual(desktop.said(), [`The browser was not opened. The address is ${URL_A}.`]);
      assert.deepStrictEqual(desktop.errors, []);
    });
  }

  /** The ready message, with the button the user presses on it */
  async function press(button: string | undefined, beforePressing = () => undefined as void): Promise<string[]> {
    let offered: string[] = [];
    (Messages.showInfo as sinon.SinonStub).callsFake(async (message: string, ...items: string[]) => {
      desktop.infos.push([message, ...items]);
      if (items.length === 0) {
        return undefined;
      }
      offered = items;
      beforePressing();
      return button;
    });
    await announceQuickTunnel(manager, NO_PANELS, started("connected"));
    return offered;
  }

  test("the ready message offers Open, which opens the address", async () => {
    const offered = await press("Open");

    assert.deepStrictEqual(offered, ["Open", "Show QR Code"]);
    assert.deepStrictEqual(opened, [`${URL_A}/`]);
  });

  test("the ready message closed without a button opens nothing", async () => {
    await press(undefined);

    assert.deepStrictEqual(opened, []);
  });

  test("Open on the message of a tunnel that has since stopped opens nothing", async () => {
    await press("Open", () => {
      listed = [];
    });

    assert.deepStrictEqual(opened, []);
    assert.strictEqual(desktop.said()[1], GONE);
  });

  test("the stop command lists the tunnels as before", async () => {
    listed = [LISTED, SECOND];
    pick.callsFake(async (items: unknown[]) => items[1]);
    sandbox.stub(Messages, "showModal").resolves("Stop");

    await commands["tunnelfy.stopQuickTunnel"]();

    assert.strictEqual(pick.firstCall.args[1].placeHolder, "Select a quick tunnel to stop");
    assert.deepStrictEqual(stopped, [SECOND.tunnelId]);
  });

  test("a click on a row still copies the address", async () => {
    assert.strictEqual(row(LISTED).command?.command, "tunnelfy.copyQuickTunnelUrl");

    await commands["tunnelfy.copyQuickTunnelUrl"](row(SECOND));

    assert.deepStrictEqual(desktop.clipboard.written, [URL_B]);
    assert.deepStrictEqual(desktop.said(), [Messages.TUNNEL_URL_COPIED]);
  });

  test("a click on a row that cannot copy says so", async () => {
    desktop.asFake.writeText = async () => {
      throw new Error("made-up refusal");
    };

    await commands["tunnelfy.copyQuickTunnelUrl"](row(LISTED));

    assert.deepStrictEqual(desktop.said(), []);
    assert.strictEqual(desktop.errors.length, 1);
  });

  // The ready message sends the user here for the copy it held back, so this one is asked for
  test("a click on a row replaces a copied token, and the address then stays", async () => {
    const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    sandbox.stub(Messages, "showWarning").resolves("Continue");
    await copyTokenToClipboard("made-up-token-replaced-by-row", { recordEvent: async () => undefined } as never);

    await commands["tunnelfy.copyQuickTunnelUrl"](row(LISTED));

    assert.strictEqual(desktop.clipboard.text, URL_A);
    await clock.tickAsync(CLIPBOARD_TIMEOUT_MS);
    assert.strictEqual(desktop.clipboard.text, URL_A);
  });

  for (const command of ["tunnelfy.openQuickTunnel", "tunnelfy.showQuickTunnelQr"]) {
    test(`${command} says so when it fails`, async () => {
      sandbox.stub(manager, "getQuickTunnels").rejects(new Error("made-up failure"));

      await commands[command](row(LISTED));

      assert.strictEqual(desktop.errors.length, 1);
      assert.ok(desktop.errors[0].includes("made-up failure"), desktop.errors[0]);
    });
  }

  suite("in package.json", () => {
    let contributes: any;

    suiteSetup(async () => {
      contributes = (await waitForExtensionActivation())!.packageJSON.contributes;
    });

    test("a row has its buttons in this order", () => {
      const buttons = contributes.menus["view/item/context"]
        .filter((entry: any) => entry.when.includes("viewItem == quickTunnel"))
        .sort((a: any, b: any) => a.group.localeCompare(b.group))
        .map((entry: any) => entry.command);

      assert.deepStrictEqual(buttons, [
        "tunnelfy.copyQuickTunnelUrl",
        "tunnelfy.openQuickTunnel",
        "tunnelfy.showQuickTunnelQr",
        "tunnelfy.stopQuickTunnel",
      ]);
    });

    for (const [id, title] of [
      ["tunnelfy.openQuickTunnel", "Open Quick Tunnel in Browser"],
      ["tunnelfy.showQuickTunnelQr", "Show Quick Tunnel QR Code"],
    ]) {
      test(`${id} is in the Command Palette as "Tunnelfy: ${title}"`, () => {
        const command = contributes.commands.find((entry: any) => entry.command === id);

        assert.deepStrictEqual([command.category, command.title], ["Tunnelfy", title]);
        assert.ok(command.icon, "no icon for the row's button");
        assert.ok(!contributes.menus.commandPalette.some((entry: any) => entry.command === id));
      });
    }
  });
});

// stepReached is a stand-in: what is reported is recorded, and no context key is set
suite("The Get Started steps of a quick tunnel", () => {
  let sandbox: sinon.SinonSandbox;
  let desktop: ReturnType<typeof fakeDesktop>;
  let reached: sinon.SinonStub;
  let openExternal: sinon.SinonStub;

  setup(() => {
    sandbox = sinon.createSandbox();
    desktop = fakeDesktop(sandbox);
    reached = sandbox.stub(walkthroughProgress, "stepReached");
    openExternal = sandbox.stub(vscode.env, "openExternal").resolves(true);
  });

  teardown(() => sandbox.restore());

  test("a connected tunnel reports the first step, once", async () => {
    await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

    assert.deepStrictEqual(reached.args, [["quickTunnel"]]);
  });

  test("the first step is reported while the ready message is still open", async () => {
    let close!: () => void;
    const open = new Promise<undefined>((resolve) => (close = () => resolve(undefined)));
    const shown = new Promise<void>((resolveShown) => {
      (Messages.showInfo as sinon.SinonStub).callsFake(() => {
        resolveShown();
        return open;
      });
    });

    const announced = announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));
    await shown;
    const reportedWhileOpen = [...reached.args];
    close();
    await announced;

    assert.deepStrictEqual(reportedWhileOpen, [["quickTunnel"]]);
  });

  test("a connected tunnel whose address cannot be copied reports the first step", async () => {
    desktop.asFake.writeText = async () => {
      throw new Error("made-up refusal");
    };

    await announceQuickTunnel(tunnels("running"), NO_PANELS, started("connected"));

    assert.deepStrictEqual(reached.args, [["quickTunnel"]]);
  });

  for (const [button, refuse] of [
    ["Open", () => openExternal.resolves(false)],
    ["Show QR Code", () => undefined],
  ] as const) {
    test(`${button} on the ready message, when it shows nothing, does not report the second step`, async () => {
      refuse();
      (Messages.showInfo as sinon.SinonStub).onFirstCall().resolves(button);
      const show = sandbox.stub().returns(false);

      await announceQuickTunnel(tunnels("running"), { show }, started("connected"));

      assert.strictEqual(openExternal.callCount + show.callCount, 1, "the button did nothing");
      assert.deepStrictEqual(reached.args, [["quickTunnel"]]);
    });
  }

  for (const [what, how, state] of [
    ["is not connected in time", "timeout", "running"],
    ["was stopped while it was awaited", "stopped", "stopped"],
    ["was stopped after it connected", "connected", "stopped"],
    ["ended before it connected", "exited", "exited"],
    ["ended after it connected", "connected", "exited"],
  ] as const) {
    test(`a tunnel that ${what} reports nothing`, async () => {
      await announceQuickTunnel(tunnels(state), NO_PANELS, started(how));

      assert.deepStrictEqual(reached.args, []);
    });
  }

  test("an address the browser opened reports the second step, once", async () => {
    await openQuickTunnel(tunnels("running"), LISTED.tunnelId);

    assert.deepStrictEqual(reached.args, [["openAddress"]]);
  });

  test("opening the address of a tunnel that is gone reports nothing", async () => {
    await openQuickTunnel(tunnels("stopped"), LISTED.tunnelId);

    assert.deepStrictEqual(reached.args, []);
  });

  for (const [what, refuse] of [
    ["is declined", () => openExternal.resolves(false)],
    ["fails", () => openExternal.rejects(new Error("made-up failure"))],
  ] as const) {
    test(`when opening ${what}, nothing is reported`, async () => {
      refuse();

      await openQuickTunnel(tunnels("running"), LISTED.tunnelId);

      assert.deepStrictEqual(reached.args, []);
    });
  }

  test("a shown QR code reports the second step, once", async () => {
    await showQuickTunnelQr(tunnels("running"), NO_PANELS, LISTED.tunnelId);

    assert.deepStrictEqual(reached.args, [["openAddress"]]);
  });

  test("the QR code of a tunnel that is gone reports nothing", async () => {
    await showQuickTunnelQr(tunnels("stopped"), NO_PANELS, LISTED.tunnelId);

    assert.deepStrictEqual(reached.args, []);
  });

  test("a QR code panel that is not shown reports nothing", async () => {
    await showQuickTunnelQr(tunnels("running"), { show: () => false }, LISTED.tunnelId);

    assert.deepStrictEqual(reached.args, []);
  });

  test("a QR code panel that fails to open reports nothing", async () => {
    const panels = {
      show: (): boolean => {
        throw new Error("made-up failure");
      },
    };

    await assert.rejects(showQuickTunnelQr(tunnels("running"), panels, LISTED.tunnelId), /made-up failure/);

    assert.deepStrictEqual(reached.args, []);
  });
});

// From the command, so that a report made for a click, a closed box or a failed start is seen
suite("The Get Started steps of the quick tunnel commands", () => {
  let sandbox: sinon.SinonSandbox;
  let reached: sinon.SinonStub;
  let checkCloudflared: sinon.SinonStub;
  let nameBox: sinon.SinonStub;
  let addressBoxes: FakeQuickPick[];
  let address: string;
  let addQuickTunnel: sinon.SinonStub;
  let pick: sinon.SinonStub;
  let openExternal: sinon.SinonStub;
  let listed: QuickTunnelTreeItem[];
  let commands: Record<string, () => Promise<unknown>>;

  const row = (tunnelId: string) => new QuickTunnelTreeItem(tunnelId, 8080, "running", LISTED.url, URL_A);

  setup(() => {
    sandbox = sinon.createSandbox();
    fakeDesktop(sandbox);
    reached = sandbox.stub(walkthroughProgress, "stepReached");
    checkCloudflared = sandbox.stub(cloudflaredUtils, "checkAndPromptCloudflared").resolves(true);
    nameBox = sandbox.stub(vscode.window, "showInputBox").resolves("");
    address = "8080";
    addressBoxes = typeInAddressBox(sandbox, () => address);
    addQuickTunnel = sandbox.stub().resolves(started("connected"));
    pick = sandbox.stub(vscode.window, "showQuickPick").resolves(undefined);
    openExternal = sandbox.stub(vscode.env, "openExternal").resolves(true);
    listed = [];
    commands = {};
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    registerQuickTunnelCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
      addQuickTunnel,
      getChildren: async () => listed,
      tunnelManager: { ...tunnels("running"), listOwnedTunnels: () => [], onTunnelEvent: NO_EVENTS },
    } as never);
  });

  teardown(() => sandbox.restore());

  const create = async () => {
    await commands["tunnelfy.createQuickTunnel"]();
    await tick();
    await tick();
  };

  test("a tunnel the create command started reports the first step once it is connected, not before", async () => {
    let connect!: (how: QuickTunnelConnection) => void;
    addQuickTunnel.resolves(started(new Promise<QuickTunnelConnection>((resolve) => (connect = resolve))));

    await create();
    assert.strictEqual(addQuickTunnel.callCount, 1);
    assert.deepStrictEqual(reached.args, [], "reported before the tunnel was connected");
    connect("connected");
    await tick();
    await tick();

    assert.deepStrictEqual(reached.args, [["quickTunnel"]]);
  });

  const notStarted: Array<[string, () => void, () => boolean, number]> = [
    ["the cloudflared question is declined", () => checkCloudflared.resolves(false), () => checkCloudflared.called, 0],
    ["the name box is closed", () => nameBox.resolves(undefined), () => nameBox.called, 0],
    // An address that is not accepted leaves the box open, and the stand-in then closes it
    ["the address box is closed", () => (address = "not a port"), () => addressBoxes.length === 1, 0],
    ["the start fails", () => addQuickTunnel.rejects(new Error("made-up failure")), () => addQuickTunnel.called, 1],
  ];
  for (const [what, arrange, happened, starts] of notStarted) {
    test(`when ${what}, no quick tunnel step is reported`, async () => {
      arrange();

      await create();

      assert.ok(happened(), "the command did not get that far");
      assert.strictEqual(addQuickTunnel.callCount, starts);
      assert.deepStrictEqual(reached.args, []);
    });
  }

  for (const command of ["tunnelfy.openQuickTunnel", "tunnelfy.showQuickTunnelQr"]) {
    for (const [what, rows, asked] of [
      ["no tunnel running", [], 0],
      ["the list of tunnels closed", ["quick-8080-1", "quick-8080-2"], 1],
    ] as const) {
      test(`${command} with ${what} reports nothing`, async () => {
        listed = rows.map(row);

        await commands[command]();

        assert.strictEqual(pick.callCount, asked);
        assert.strictEqual(openExternal.callCount, 0);
        assert.deepStrictEqual(reached.args, []);
      });
    }
  }
});
