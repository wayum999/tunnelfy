import * as assert from "assert";
import * as vscode from "vscode";
import * as sinon from "sinon";
import { registerQuickTunnelCommands } from "../../commands/quickTunnelCommands";
import { announceQuickTunnel } from "../../commands/quickTunnelShare";
import { QuickTunnelQrPanels, QrTunnel } from "../../views/quickTunnelQrPanel";
import { QuickTunnelTreeItem } from "../../views/quickTunnelTreeView";
import { TunnelEvent, TunnelManager } from "../../services/cloudflared";
import { TunnelProcessRegistry } from "../../services/cloudflared/TunnelProcessRegistry";
import { qrCodeSvg } from "../../services/qrCode";
import { Messages } from "../../utils/messages";
import { createFakeKill, createFakeSpawn, createRecordingLogger, FakeSpawn, wait } from "./fakeProcess";
import { TestMemento } from "./testUtils";

// The panels, the messages, the clipboard and cloudflared are all stand-ins

const URL_A = "https://alpha-bravo.trycloudflare.com";
const URL_B = "https://charlie-delta.trycloudflare.com";
const SCAN = "Scan this with your phone&#39;s camera.";
const STOPPED = "This quick tunnel has stopped. Its address no longer works.";
const GONE = "That quick tunnel has stopped, so its address no longer works.";

/** A webview panel as far as the extension uses one */
class FakePanel {
  readonly webview = { html: "" };
  revealed = 0;
  closed = false;
  private readonly listeners: Array<() => void> = [];

  constructor(
    readonly viewType: string,
    readonly title: string,
    readonly options: vscode.WebviewPanelOptions & vscode.WebviewOptions,
  ) {}

  reveal(): void {
    this.revealed++;
  }

  onDidDispose(listener: () => void) {
    this.listeners.push(listener);
    return { dispose: () => undefined };
  }

  dispose(): void {
    if (!this.closed) {
      this.closed = true;
      this.listeners.forEach((listener) => listener());
    }
  }
}

function fakePanels(sandbox: sinon.SinonSandbox): FakePanel[] {
  const created: FakePanel[] = [];
  sandbox.stub(vscode.window, "createWebviewPanel").callsFake(((viewType: string, title: string, _column: unknown, options: vscode.WebviewOptions) => {
    const panel = new FakePanel(viewType, title, options);
    created.push(panel);
    return panel;
  }) as never);
  return created;
}

/** The manager's events, fired by the test */
function fakeEvents() {
  const listeners = new Set<(event: TunnelEvent) => void>();
  return {
    listeners,
    onTunnelEvent: ((listener: (event: TunnelEvent) => void) => {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    }) as TunnelManager["onTunnelEvent"],
    fire: (type: TunnelEvent["type"], tunnelId: string) => listeners.forEach((listener) => listener({ type, tunnelId })),
  };
}

const FIRST: QrTunnel = { tunnelId: "quick-8080-1", port: 8080, tunnelUrl: URL_A };
const SECOND: QrTunnel = { tunnelId: "quick-3000-2", port: 3000, tunnelUrl: URL_B, name: "web" };

/** True when nothing of the tunnel is left to scan or to read */
function holdsNoCode(html: string, address: string): boolean {
  return !html.includes("<svg") && !html.includes("<path") && !html.includes(address);
}

suite("The QR code panel of a quick tunnel (TUNNEL-101)", () => {
  let sandbox: sinon.SinonSandbox;
  let created: FakePanel[];
  let events: ReturnType<typeof fakeEvents>;
  let panels: QuickTunnelQrPanels;

  setup(() => {
    sandbox = sinon.createSandbox();
    created = fakePanels(sandbox);
    events = fakeEvents();
    panels = new QuickTunnelQrPanels(events);
  });

  teardown(() => {
    panels.dispose();
    sandbox.restore();
  });

  test("it runs no script and may load no file of this machine", () => {
    panels.show(FIRST);

    assert.strictEqual(created[0].options.enableScripts, false);
    assert.deepStrictEqual(created[0].options.localResourceRoots, []);
  });

  test("its content policy allows nothing but the page's own style", () => {
    panels.show(FIRST);

    const policies = created[0].webview.html.match(/<meta http-equiv="Content-Security-Policy"[^>]*>/g);
    assert.deepStrictEqual(policies, [
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    ]);
    assert.ok(!/<script|<link|<img|<iframe|<a |\bsrc=|\bhref=|@import|url\(/i.test(created[0].webview.html));
  });

  test("it shows the words, the code of the address, and the address", () => {
    panels.show(FIRST);

    const { html } = created[0].webview;
    const code = html.indexOf(qrCodeSvg(URL_A));
    assert.ok(html.indexOf(SCAN) !== -1 && html.indexOf(SCAN) < code, "the words are not above the code");
    assert.ok(html.indexOf(`<p class="address">${URL_A}</p>`) > code, "the address is not below the code");
    assert.ok(html.includes("width: 360px; max-width: 100%"), "the code has no size of its own");
  });

  test("an address with markup in it is shown as text", () => {
    const address = `https://made-up.example/"><script>alert('x')</script>&`;

    panels.show({ ...FIRST, tunnelUrl: address });

    const { html } = created[0].webview;
    assert.ok(!html.includes("<script"), "the address became markup");
    assert.ok(
      html.includes("https://made-up.example/&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;"),
      "the address is not there as text",
    );
  });

  test("the title is the tunnel's name, or its port", () => {
    panels.show(FIRST);
    panels.show(SECOND);

    assert.deepStrictEqual(
      created.map((panel) => panel.title),
      ["QR code: Port 8080", "QR code: web"],
    );
  });

  test("asking again brings the tunnel's panel forward, and another tunnel gets its own", () => {
    panels.show(FIRST);
    panels.show(FIRST);
    panels.show(SECOND);

    assert.strictEqual(created.length, 2);
    assert.deepStrictEqual(
      created.map((panel) => panel.revealed),
      [1, 0],
    );
  });

  test("a panel that was closed is opened anew", () => {
    panels.show(FIRST);
    created[0].dispose();

    panels.show(FIRST);

    assert.strictEqual(created.length, 2);
    assert.strictEqual(created[0].revealed, 0);
  });

  test("when the tunnel stops, its panel loses the code and says so, and no other panel does", () => {
    panels.show(FIRST);
    panels.show(SECOND);

    events.fire("stop", FIRST.tunnelId);

    assert.ok(holdsNoCode(created[0].webview.html, URL_A), "the stopped tunnel's code is still there");
    assert.ok(created[0].webview.html.includes(STOPPED));
    assert.ok(created[0].webview.html.includes("default-src 'none'"));
    assert.ok(created[1].webview.html.includes(qrCodeSvg(URL_B)));
  });

  test("another event than a stop leaves the code", () => {
    panels.show(FIRST);

    events.fire("start", FIRST.tunnelId);
    events.fire("error", FIRST.tunnelId);

    assert.ok(created[0].webview.html.includes(qrCodeSvg(URL_A)));
  });

  test("a tunnel that has stopped is given no code, though a list still names it", () => {
    events.fire("stop", FIRST.tunnelId);

    assert.strictEqual(panels.show(FIRST), false);
    assert.strictEqual(created.length, 0);
  });

  test("disposing closes the panels and stops listening", () => {
    panels.show(FIRST);
    panels.show(SECOND);

    panels.dispose();
    panels.dispose();

    assert.deepStrictEqual(
      created.map((panel) => panel.closed),
      [true, true],
    );
    assert.strictEqual(events.listeners.size, 0);
  });
});

suite("Show QR Code from a row, the palette and the ready message (TUNNEL-101)", () => {
  const LISTED = [
    { ...FIRST, url: "http://localhost:8080" },
    { ...SECOND, url: "http://admin:made-up-password@localhost:3000" },
  ];
  let sandbox: sinon.SinonSandbox;
  let created: FakePanel[];
  let listed: typeof LISTED;
  let said: string[];
  let pick: sinon.SinonStub;
  let commands: Record<string, (item?: QuickTunnelTreeItem) => Promise<unknown>>;
  let events: ReturnType<typeof fakeEvents>;
  let subscriptions: vscode.Disposable[];

  const row = (tunnel: (typeof LISTED)[number]) =>
    new QuickTunnelTreeItem(tunnel.tunnelId, tunnel.port, "running", tunnel.url, tunnel.tunnelUrl, tunnel.name);

  setup(() => {
    sandbox = sinon.createSandbox();
    created = fakePanels(sandbox);
    events = fakeEvents();
    listed = [LISTED[0]];
    said = [];
    sandbox.stub(Messages, "showInfo").callsFake(async (message: string) => void said.push(message) as undefined);
    pick = sandbox.stub(vscode.window, "showQuickPick").resolves(undefined);
    commands = {};
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    subscriptions = [];
    registerQuickTunnelCommands({ subscriptions } as unknown as vscode.ExtensionContext, {
      getChildren: async () => listed.map(row),
      tunnelManager: { getQuickTunnels: async () => listed, onTunnelEvent: events.onTunnelEvent },
    } as never);
  });

  teardown(() => {
    subscriptions.forEach((disposable) => disposable.dispose());
    sandbox.restore();
  });

  const show = (item?: QuickTunnelTreeItem) => commands["tunnelfy.showQuickTunnelQr"](item);

  test("from a row, that row's code is shown and nothing is asked", async () => {
    listed = LISTED;

    await show(row(LISTED[1]));

    assert.deepStrictEqual(
      created.map((panel) => panel.title),
      ["QR code: web"],
    );
    assert.ok(created[0].webview.html.includes(qrCodeSvg(URL_B)));
    assert.ok(!created[0].webview.html.includes("made-up-password"));
    assert.deepStrictEqual([pick.callCount, said], [0, []]);
  });

  test("from the palette with no tunnel, it says so", async () => {
    listed = [];

    await show();

    assert.deepStrictEqual(said, ["No quick tunnel is running. Start one with Tunnelfy: Create Quick Tunnel."]);
    assert.deepStrictEqual([created.length, pick.callCount], [0, 0]);
  });

  test("from the palette with one tunnel, that one is shown without asking", async () => {
    await show();

    assert.ok(created[0].webview.html.includes(qrCodeSvg(URL_A)));
    assert.strictEqual(pick.callCount, 0);
  });

  test("from the palette with several, the one picked from the list is shown", async () => {
    listed = LISTED;
    pick.callsFake(async (items: unknown[]) => items[1]);

    await show();

    assert.strictEqual(pick.firstCall.args[1].placeHolder, "Select a quick tunnel to show as a QR code");
    assert.ok(created[0].webview.html.includes(qrCodeSvg(URL_B)));
    assert.ok(!JSON.stringify(pick.firstCall.args[0]).includes("made-up-password"));
  });

  test("closing the list does nothing", async () => {
    listed = LISTED;

    await show();

    assert.deepStrictEqual([created.length, said], [0, []]);
  });

  test("a row of a tunnel that has stopped opens no panel", async () => {
    const old = row(LISTED[0]);
    listed = [];

    await show(old);

    assert.strictEqual(created.length, 0);
    assert.deepStrictEqual(said, [GONE]);
  });

  test("a tunnel that stops while the list is open opens no panel", async () => {
    listed = LISTED;
    pick.callsFake(async (items: unknown[]) => {
      listed = [LISTED[0]];
      events.fire("stop", LISTED[1].tunnelId);
      return items[1];
    });

    await show();

    assert.strictEqual(created.length, 0);
    assert.deepStrictEqual(said, [GONE]);
  });

  test("a tunnel whose stop was heard before the list let go of it opens no panel", async () => {
    events.fire("stop", LISTED[0].tunnelId);

    await show(row(LISTED[0]));

    assert.strictEqual(created.length, 0);
    assert.deepStrictEqual(said, [GONE]);
  });

  /** The ready message of the first tunnel, with Show QR Code pressed on it */
  async function pressOnReadyMessage(beforePressing = () => undefined as void): Promise<void> {
    (Messages.showInfo as sinon.SinonStub).callsFake(async (message: string, ...items: string[]) => {
      said.push(message);
      if (items.length === 0) {
        return undefined;
      }
      beforePressing();
      return "Show QR Code";
    });
    sandbox.stub(vscode.env, "clipboard").value({ readText: async () => "", writeText: async () => undefined });
    const panels = new QuickTunnelQrPanels(events);
    subscriptions.push(panels);
    await announceQuickTunnel(
      { getQuickTunnels: async () => listed, quickTunnelState: () => "running" },
      panels,
      { ...LISTED[0], connected: Promise.resolve("connected") },
    );
  }

  test("Show QR Code on the ready message shows the code", async () => {
    await pressOnReadyMessage();

    assert.strictEqual(created.length, 1);
    assert.ok(created[0].webview.html.includes(qrCodeSvg(URL_A)));
  });

  test("Show QR Code on the message of a tunnel that has since stopped opens no panel", async () => {
    await pressOnReadyMessage(() => {
      listed = [];
    });

    assert.strictEqual(created.length, 0);
    assert.strictEqual(said[1], GONE);
  });
});

// With the real manager and a fake cloudflared, so that the stop is one the manager announces
suite("A QR code panel when the manager's tunnel stops (TUNNEL-101)", () => {
  let sandbox: sinon.SinonSandbox;
  let created: FakePanel[];
  let spawn: FakeSpawn;
  let registry: TunnelProcessRegistry;
  let manager: TunnelManager;
  let panels: QuickTunnelQrPanels;

  setup(() => {
    sandbox = sinon.createSandbox();
    created = fakePanels(sandbox);
    sandbox.stub(Messages, "showInfo").resolves(undefined);
    sandbox.stub(Messages, "showError").resolves(undefined);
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
    panels = new QuickTunnelQrPanels(manager);
  });

  teardown(async () => {
    await manager.stopAllOwned(500);
    panels.dispose();
    manager.dispose();
    registry.dispose();
    sandbox.restore();
  });

  /** A running tunnel with its panel open */
  async function shown() {
    const pending = manager.createQuickTunnel(8080);
    for (let i = 0; i < 500 && spawn.children.length === 0; i++) {
      await wait(10);
    }
    await wait(5);
    const child = spawn.children[0];
    child.write(`INF |  ${URL_A}  |\n`, "stderr");
    const { tunnelId } = (await pending)!;
    panels.show((await manager.getQuickTunnels())[0]);
    assert.ok(created[0].webview.html.includes(qrCodeSvg(URL_A)));
    return { child, tunnelId };
  }

  async function assertCodeGone() {
    for (let i = 0; i < 200 && !holdsNoCode(created[0].webview.html, URL_A); i++) {
      await wait(5);
    }
    assert.ok(holdsNoCode(created[0].webview.html, URL_A), "the code is still there");
    assert.ok(created[0].webview.html.includes(STOPPED));
  }

  test("stopped by the user", async () => {
    const { tunnelId } = await shown();

    await manager.stopQuickTunnel(tunnelId);

    await assertCodeGone();
  });

  test("ended by itself", async () => {
    const { child } = await shown();

    child.exit(1);

    await assertCodeGone();
  });
});
