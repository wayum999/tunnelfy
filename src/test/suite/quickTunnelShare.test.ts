import * as assert from "assert";
import * as vscode from "vscode";
import * as sinon from "sinon";
import * as cloudflaredUtils from "../../utils/cloudflaredUtils";
import { registerQuickTunnelCommands } from "../../commands/quickTunnelCommands";
import { announceQuickTunnel } from "../../commands/quickTunnelShare";
import { QuickTunnelConnection, QuickTunnelResult, TunnelManager } from "../../services/cloudflared";
import { TunnelProcessRegistry } from "../../services/cloudflared/TunnelProcessRegistry";
import { CLIPBOARD_TIMEOUT_MS, copyTokenToClipboard } from "../../utils/clipboard";
import { Logger } from "../../utils/logger";
import { Messages } from "../../utils/messages";
import { createFakeKill, createFakeSpawn, createRecordingLogger, FakeSpawn, tick, wait } from "./fakeProcess";
import { typeInAddressBox } from "./fakeQuickPick";
import { TestMemento } from "./testUtils";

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

const tunnels = (state: "running" | "stopped" | "exited") => ({ quickTunnelState: () => state });

suite("The ready message of a quick tunnel (TUNNEL-101)", () => {
  let sandbox: sinon.SinonSandbox;
  let desktop: ReturnType<typeof fakeDesktop>;

  setup(() => {
    sandbox = sinon.createSandbox();
    desktop = fakeDesktop(sandbox);
  });

  teardown(() => sandbox.restore());

  test("a connected tunnel's address is copied and said to be, once", async () => {
    await announceQuickTunnel(tunnels("running"), started("connected"));

    assert.deepStrictEqual(desktop.clipboard.written, [URL_A]);
    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
    assert.deepStrictEqual(desktop.errors, []);
  });

  test("the message names the tunnel", async () => {
    await announceQuickTunnel(tunnels("running"), started("connected", "web"));

    assert.deepStrictEqual(desktop.said(), [`Quick tunnel "web" is running at ${URL_A}. ${COPIED}`]);
  });

  test("nothing is shown or copied while the connection is awaited", async () => {
    let connect!: (how: QuickTunnelConnection) => void;
    const announced = announceQuickTunnel(
      tunnels("running"),
      started(new Promise<QuickTunnelConnection>((resolve) => (connect = resolve))),
    );
    await tick();
    assert.deepStrictEqual([desktop.said(), desktop.clipboard.written], [[], []]);

    connect("connected");
    await announced;

    assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
  });

  test("a tunnel not connected in time is copied, with the words that say so", async () => {
    await announceQuickTunnel(tunnels("running"), started("timeout"));

    assert.deepStrictEqual(desktop.clipboard.written, [URL_A]);
    assert.deepStrictEqual(desktop.said(), [`${NOT_CONNECTED} ${COPIED}`]);
  });

  for (const how of ["stopped", "connected", "timeout", "exited"] as const) {
    test(`a tunnel that was stopped gets nothing, after a wait that ended as ${how}`, async () => {
      await announceQuickTunnel(tunnels("stopped"), started(how));

      assert.deepStrictEqual([desktop.said(), desktop.errors, desktop.clipboard.written], [[], [], []]);
    });
  }

  for (const [how, state] of [
    ["exited", "exited"],
    ["connected", "exited"],
    ["timeout", "exited"],
  ] as const) {
    test(`a tunnel that ended by itself (${how}, then ${state}) gets the one error and no copy`, async () => {
      await announceQuickTunnel(tunnels(state), started(how));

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

    await announceQuickTunnel({ quickTunnelState: () => state }, started("connected"));

    assert.deepStrictEqual([desktop.errors, desktop.clipboard.written], [[ENDED_EARLY], []]);
    await tokens.clear();
  });

  test("a copy that fails is said to have failed", async () => {
    desktop.asFake.writeText = async () => {
      throw new Error("made-up refusal");
    };

    await announceQuickTunnel(tunnels("running"), started("connected"));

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

  suite("and a copied tunnel token", () => {
    let tokens: ReturnType<typeof fakeTokens>;

    setup(() => {
      tokens = fakeTokens(sandbox);
    });

    teardown(() => tokens.clear());

    test("a token on the clipboard is not overwritten", async () => {
      await tokens.copy("made-up-token-kept");

      await announceQuickTunnel(tunnels("running"), started("connected"));

      assert.strictEqual(desktop.clipboard.text, "made-up-token-kept");
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${TOKEN_KEPT}`]);
    });

    test("once the token has been cleared the address is copied", async () => {
      await tokens.copy("made-up-token-cleared");
      await tokens.clear();
      assert.strictEqual(desktop.clipboard.text, "");

      await announceQuickTunnel(tunnels("running"), started("connected"));

      assert.strictEqual(desktop.clipboard.text, URL_A);
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPIED}`]);
    });

    test("a token the user has since replaced is in nobody's way", async () => {
      await tokens.copy("made-up-token-replaced");
      desktop.clipboard.text = "something else";

      await announceQuickTunnel(tunnels("running"), started("connected"));

      assert.strictEqual(desktop.clipboard.text, URL_A);
    });

    test("a second token stays protected when the first one's time is up", async () => {
      await tokens.copy("made-up-token-first");
      await tokens.tick(20_000);
      await tokens.copy("made-up-token-second");
      await tokens.tick(15_000);

      await announceQuickTunnel(tunnels("running"), started("connected"));

      assert.strictEqual(desktop.clipboard.text, "made-up-token-second");
    });

    test("a token whose clearing was called off is still not overwritten", async () => {
      (await tokens.copy("made-up-token-left")).dispose();
      await tokens.clear();

      await announceQuickTunnel(tunnels("running"), started("connected"));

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

      await announceQuickTunnel(tunnels("running"), started("connected"));

      assert.strictEqual(desktop.clipboard.text, "made-up-token-new");
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${TOKEN_KEPT}`]);
    });

    test("a clipboard that cannot be read is not written, and the message says so", async () => {
      await tokens.copy("made-up-token-unread");
      const read = desktop.asFake.readText;
      desktop.asFake.readText = async () => {
        throw new Error("made-up refusal");
      };

      await announceQuickTunnel(tunnels("running"), started("connected"));

      desktop.asFake.readText = read;
      assert.strictEqual(desktop.clipboard.text, "made-up-token-unread");
      assert.deepStrictEqual(desktop.said(), [`${RUNNING} ${COPY_FAILED}`]);
    });

    test("an address copied after a token stays when the token's time is up", async () => {
      await tokens.copy("made-up-token-before");
      await desktop.asFake.writeText(URL_A);

      await tokens.clear();

      assert.strictEqual(desktop.clipboard.text, URL_A);
    });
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
      tunnelManager: { listOwnedTunnels: () => [], quickTunnelState: () => "running" },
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
    const done = announceQuickTunnel(manager, result);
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
