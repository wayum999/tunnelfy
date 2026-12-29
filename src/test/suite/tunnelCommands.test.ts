import * as assert from "assert";
import * as vscode from "vscode";
import * as sinon from "sinon";
import {
  serviceCommandArgs,
  reportTunnelStop,
  ownedTunnelStopItems,
} from "../../commands/tunnelCommands";
import { reportQuickTunnelStop } from "../../commands/quickTunnelCommands";
import { TunnelTreeItem } from "../../views/tunnelTreeView";
import { QuickTunnelTreeItem } from "../../views/quickTunnelTreeView";
import { Messages } from "../../utils/messages";
import { OwnedTunnelRecord } from "../../services/cloudflared";
import { TestExtensionContext, TestMemento, waitForExtensionActivation } from "./testUtils";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { registerTunnelCommands } from "../../commands/tunnelCommands";
import { registerProfileCommands } from "../../commands/profileCommands";
import { registerQuickTunnelCommands } from "../../commands/quickTunnelCommands";
import { QuickTunnelTreeDataProvider } from "../../views/quickTunnelTreeView";
import { TunnelManager } from "../../services/cloudflared";
import { CloudflareApiService } from "../../services/cloudflareApi";
import { FakeQuickPick, typeInAddressBox } from "./fakeQuickPick";
import { ServiceGenerator } from "../../services/serviceGenerator";
import { TokenAuditService } from "../../services/tokenAuditService";
import { TunnelProcessRegistry } from "../../services/cloudflared/TunnelProcessRegistry";
import { requireCloudflared } from "../../utils/cloudflaredUtils";
import * as walkthroughProgress from "../../services/walkthroughProgress";
import { Logger } from "../../utils/logger";
import {
  CloudflaredFixture,
  CURRENT,
  fakeWindow,
  FakeWindow,
  needsPosix,
  program,
  stubCheckCloudflaredSetting,
} from "./cloudflaredFixture";
import {
  createFakeKill,
  createFakeSpawn,
  createRecordingLogger,
  FakeChild,
  FakeSpawn,
  LoggedLine,
  wait,
} from "./fakeProcess";

suite("Tunnel commands", () => {
  test("generateDockerCompose/generateSystemService pass the tree item's id and name", () => {
    const item = new TunnelTreeItem("web-app", "0b1c2d3e-id", "stopped", "local", false);

    assert.deepStrictEqual(serviceCommandArgs(item, "docker"), ["0b1c2d3e-id", "web-app", "docker"]);
    assert.deepStrictEqual(serviceCommandArgs(item, "system"), ["0b1c2d3e-id", "web-app", "system"]);
  });

  test("without a tree item the service type is kept and the picker is used", () => {
    assert.deepStrictEqual(serviceCommandArgs(undefined, "docker"), [undefined, undefined, "docker"]);
  });

  suite("stop reporting (3.5)", () => {
    let info: sinon.SinonStub;
    let warning: sinon.SinonStub;
    let error: sinon.SinonStub;

    setup(() => {
      info = sinon.stub(Messages, "showInfo").resolves();
      warning = sinon.stub(Messages, "showWarning").resolves(undefined);
      error = sinon.stub(Messages, "showError").resolves(undefined);
    });

    teardown(() => sinon.restore());

    test("stopped shows the stopped message", async () => {
      await reportTunnelStop({ tunnelId: "t", outcome: "stopped" }, "web");
      assert.deepStrictEqual(info.args, [[Messages.TUNNEL_STOPPED("web")]]);
      assert.strictEqual(warning.callCount + error.callCount, 0);
    });

    test("not-owned shows no success message", async () => {
      await reportTunnelStop({ tunnelId: "t", outcome: "not-owned" }, "web");
      assert.strictEqual(info.callCount, 0, "success message shown for a tunnel that was not stopped");
      assert.deepStrictEqual(warning.args, [[Messages.TUNNEL_NOT_OWNED("web")]]);
    });

    test("failed shows the stop-failed message with the reason", async () => {
      await reportTunnelStop({ tunnelId: "t", outcome: "failed", reason: "identity-mismatch" }, "web");
      assert.strictEqual(info.callCount, 0);
      assert.deepStrictEqual(error.args, [[Messages.TUNNEL_STOP_FAILED("web", "identity-mismatch")]]);
      assert.ok(/no longer the tunnel/.test(Messages.TUNNEL_STOP_FAILED("web", "identity-mismatch").detail));
    });

    test("quick tunnel outcomes are reported the same way", async () => {
      await reportQuickTunnelStop({ tunnelId: "q", outcome: "stopped" }, "demo", 8080);
      await reportQuickTunnelStop({ tunnelId: "q", outcome: "not-owned" }, "demo", 8080);
      await reportQuickTunnelStop({ tunnelId: "q", outcome: "failed", reason: "kill-error: EPERM" }, undefined, 8080);
      assert.deepStrictEqual(info.args, [[Messages.QUICK_TUNNEL_STOPPED("demo", 8080)]]);
      assert.deepStrictEqual(warning.args, [[Messages.QUICK_TUNNEL_NOT_OWNED(8080)]]);
      assert.strictEqual(error.callCount, 1);
      assert.ok(String(error.firstCall.args[0].detail).includes("EPERM"));
    });
  });

  suite("palette stop list (11.2)", () => {
    const owned: OwnedTunnelRecord = {
      tunnelId: "mine", pid: 101, startedAt: 1, kind: "named", target: "http://localhost:3000",
    };
    const cloudflareTunnels = [
      { id: "mine", name: "My Tunnel", connections: [{}] },
      { id: "elsewhere", name: "Started In A Terminal", connections: [{}, {}] },
    ];

    test("lists only tunnels the extension owns, named from Cloudflare", async () => {
      const items = await ownedTunnelStopItems(
        { listOwnedTunnels: (kind?: string) => (kind === "named" ? [owned] : []) } as any,
        { listTunnels: async () => cloudflareTunnels } as any,
      );
      assert.deepStrictEqual(items.map((i) => [i.tunnelId, i.label]), [["mine", "My Tunnel"]]);
    });

    test("the target is listed without its user name and password (TUNNEL-117)", async () => {
      const items = await ownedTunnelStopItems(
        { listOwnedTunnels: () => [{ ...owned, target: "http://admin:made-up-listed@localhost:3000" }] } as any,
        { listTunnels: async () => cloudflareTunnels } as any,
      );
      assert.deepStrictEqual(items.map((i) => i.detail), ["Target: http://[redacted]@localhost:3000"]);
    });

    // Saved by an earlier version. What is left behind the "@" can look like another target
    test("of a stored address that is cut apart only the scheme is listed (TUNNEL-117)", async () => {
      const stored = [
        "http://localhost:3000/pkg@1.0",
        "http://localhost:8080/?email=a@example.com",
        "http://localhost:8080/x@localhost:3000",
      ];
      const details: Array<string | undefined> = [];
      for (const target of stored) {
        const [item] = await ownedTunnelStopItems(
          { listOwnedTunnels: () => [{ ...owned, target }] } as any,
          { listTunnels: async () => cloudflareTunnels } as any,
        );
        details.push(item.detail);
      }
      assert.deepStrictEqual(details, stored.map(() => "Target: http://[redacted]"));
    });

    test("a tunnel id with several tracked processes is listed once", async () => {
      const items = await ownedTunnelStopItems(
        { listOwnedTunnels: () => [owned, { ...owned, pid: 102 }] } as any,
        { listTunnels: async () => cloudflareTunnels } as any,
      );
      assert.deepStrictEqual(items.map((i) => i.tunnelId), ["mine"]);
    });

    test("with nothing owned the list is empty and Cloudflare is not asked", async () => {
      let asked = false;
      const items = await ownedTunnelStopItems(
        { listOwnedTunnels: () => [] } as any,
        { listTunnels: async () => { asked = true; return cloudflareTunnels; } } as any,
      );
      assert.deepStrictEqual(items, []);
      assert.strictEqual(asked, false);
    });

    test("falls back to the id when names cannot be loaded", async () => {
      const items = await ownedTunnelStopItems(
        { listOwnedTunnels: () => [owned] } as any,
        { listTunnels: async () => { throw new Error("offline"); } } as any,
      );
      assert.deepStrictEqual(items.map((i) => i.label), ["mine"]);
    });
  });

  // The commands of the compiled source, over the real lookup and dialogs, so that what follows a
  // declined dialog is seen from the command down to the start
  suite("a declined cloudflared dialog ends the action quietly (2.4)", () => {
    const offer = Messages.CLOUDFLARED_OFFER(CURRENT, program(CURRENT).length).message;
    let sandbox: sinon.SinonSandbox;
    let window: FakeWindow;
    let fixture: CloudflaredFixture;
    let spawn: FakeSpawn;
    let registry: TunnelProcessRegistry;
    let handlers: Map<string, (...args: unknown[]) => Promise<unknown>>;
    let quickTunnels: QuickTunnelTreeDataProvider;
    let manager: TunnelManager;
    let address: string;
    let logged: LoggedLine[];

    setup(function () {
      needsPosix(this);
      address = "8080";
      sandbox = sinon.createSandbox();
      window = fakeWindow(sandbox);
      fixture = new CloudflaredFixture().install();
      spawn = createFakeSpawn();
      const { logger, lines } = createRecordingLogger();
      logged = lines;
      registry = new TunnelProcessRegistry({ memento: new TestMemento(), logger, spawn: spawn.spawn });

      handlers = new Map();
      sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
        handlers.set(id, handler);
        return { dispose: () => undefined };
      }) as never);
      sandbox.stub(vscode.window, "createTreeView").returns({ dispose: () => undefined } as never);
      sandbox.stub(vscode.window, "showInputBox").callsFake(async (options) => {
        if (options?.prompt === Messages.ADDRESS_INPUT_PROMPT) {
          return address;
        }
        return options?.placeHolder === "myapp" ? "app" : "";
      });
      sandbox.stub(vscode.window, "showQuickPick").callsFake((async (items: any[]) => items[0]) as never);
      typeInAddressBox(sandbox, () => address);

      const context = {
        subscriptions: [],
        globalStoragePath: path.join(fixture.root, "state"),
        globalState: new TestMemento(),
      } as unknown as vscode.ExtensionContext;
      const apiService = {
        listTunnels: async () => [{ id: "tunnel-id", name: "web", connections: [] }],
        listZones: async () => [{ id: "zone-id", name: "example.com" }],
        listDnsRecords: async () => [],
        createCnameRecord: async () => {},
        getTunnelInfo: async () => ({ id: "tunnel-id", name: "web", account_tag: "account" }),
        getTunnelToken: async () => "token",
      } as any;
      const profileManager = {
        getActiveProfile: async () => "profile",
        getProfileAccountId: async () => "account",
      } as any;
      manager = new TunnelManager(context, logger, apiService, profileManager, registry, {
        locate: () => requireCloudflared(logger),
      });
      quickTunnels = new QuickTunnelTreeDataProvider(manager);
      registerTunnelCommands(
        context,
        manager,
        apiService,
        {} as any,
        profileManager,
        { refresh: async () => {} } as any,
        {} as any,
        logger,
      );
      registerQuickTunnelCommands(context, quickTunnels);
    });

    teardown(() => {
      sandbox.restore();
      quickTunnels.dispose();
      registry.dispose();
      manager.dispose();
      fixture.dispose();
    });

    for (const [start, commandId, input] of [
      ["named start", "tunnelfy.startTunnel", "8080"],
      ["quick start from a port", "tunnelfy.createQuickTunnel", "8080"],
      ["quick start from a URL", "tunnelfy.createQuickTunnel", "http://localhost:8080"],
    ]) {
      for (const checkEarly of [true, false]) {
        const when = checkEarly ? "at the early check" : "at the start itself";
        test(`a declined ${start} shows one dialog and no error, ${when}`, async () => {
          address = input;
          if (!checkEarly) {
            stubCheckCloudflaredSetting(sandbox, false);
          }

          await handlers.get(commandId)!();

          assert.deepStrictEqual(
            window.shown.map((shown) => shown.message),
            [offer],
          );
          assert.strictEqual(spawn.children.length, 0);
        });
      }
    }
    // Logger.error opens the Output panel, which after Cancel would be one more error on screen
    test("a declined dialog is not logged as an error", async () => {
      stubCheckCloudflaredSetting(sandbox, false);
      const shared = sandbox.spy(Logger.getInstance(), "error");

      await handlers.get("tunnelfy.startTunnel")!();
      await handlers.get("tunnelfy.createQuickTunnel")!();

      assert.strictEqual(window.shown.length, 2, "the two starts did not both reach the dialog");
      assert.deepStrictEqual(
        [...logged.filter((line) => line.level === "error"), ...shared.args].map((line) => JSON.stringify(line)),
        [],
      );
    });
  });

  // The activated extension runs from its own bundle, so these stub vscode.window,
  // which it shares with the tests, rather than the tests' copy of Messages.
  suite("registered stop commands against the activated extension (3.5, 11.2)", () => {
    let infos: string[];
    let warnings: string[];
    let quickPick: sinon.SinonStub;

    suiteSetup(async function () {
      this.timeout(20000);
      await waitForExtensionActivation();
    });

    setup(() => {
      infos = [];
      warnings = [];
      (sinon.stub(vscode.window, "showInformationMessage") as sinon.SinonStub).callsFake(async (message: string) => {
        infos.push(message);
        return undefined;
      });
      (sinon.stub(vscode.window, "showWarningMessage") as sinon.SinonStub).callsFake(async (message: string, ...rest: any[]) => {
        if (rest[0] && typeof rest[0] === "object" && rest[0].modal) {
          return "Stop"; // confirm the modal
        }
        warnings.push(message);
        return undefined;
      });
      sinon.stub(vscode.window, "showErrorMessage").resolves(undefined);
      quickPick = sinon.stub(vscode.window, "showQuickPick").resolves(undefined);
    });

    teardown(() => sinon.restore());

    test("stopping a tunnel the extension did not start shows no success message", async () => {
      const item = new TunnelTreeItem("Not Mine", "not-started-here", "running", "local", false);
      await vscode.commands.executeCommand("tunnelfy.stopTunnel", item);
      assert.ok(!infos.includes(Messages.TUNNEL_STOPPED("Not Mine")), "claimed a stop");
      assert.deepStrictEqual(warnings, [Messages.TUNNEL_NOT_OWNED("Not Mine")]);
    });

    test("the palette offers nothing when the extension owns no tunnel", async () => {
      await vscode.commands.executeCommand("tunnelfy.stopTunnel");
      assert.strictEqual(quickPick.callCount, 0, "offered tunnels the extension does not own");
      assert.deepStrictEqual(infos, [Messages.NO_OWNED_TUNNELS]);
    });

    test("stopping an unknown quick tunnel shows no success message", async () => {
      const item = new QuickTunnelTreeItem("quick-9-1", 9, "running");
      await vscode.commands.executeCommand("tunnelfy.stopQuickTunnel", item);
      assert.ok(!infos.includes(Messages.QUICK_TUNNEL_STOPPED(undefined, 9)), "claimed a stop");
      assert.deepStrictEqual(warnings, [Messages.QUICK_TUNNEL_NOT_OWNED(9)]);
    });

  });

  // From the command to the screen: a step in between that puts the error in a new one, or shows
  // it as it is, must not bring the secret back. The values are made up.
  suite("a secret quoted by an error stays off the screen", () => {
    const ITEM = new TunnelTreeItem("web", "tunnel-id", "stopped", "local", false);
    let sandbox: sinon.SinonSandbox;
    let window: FakeWindow;
    let api: CloudflareApiService;
    let commands: Record<string, (...args: unknown[]) => Promise<unknown>>;

    setup(() => {
      sandbox = sinon.createSandbox();
      window = fakeWindow(sandbox);
      window.answer = ({ buttons }) => buttons[0];
      commands = {};
      sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
        commands[id] = handler;
        return { dispose: () => undefined };
      }) as never);
      sandbox
        .stub(vscode.window, "showInputBox")
        .callsFake(async (options) => (options?.password ? "SECRET\nkey" : "8080"));

      const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
      const profiles = {
        getActiveProfile: async () => "profile",
        getProfileAccountId: async () => "0123456789abcdef0123456789abcdef",
      } as any;
      api = new CloudflareApiService(context, profiles);
      const services = new ServiceGenerator({} as any, api);
      const { logger } = createRecordingLogger();
      registerTunnelCommands(context, {} as any, api, {} as any, profiles, {} as any, services, logger);
      registerProfileCommands(context, profiles, {} as any, {} as any);
    });

    teardown(() => sandbox.restore());

    function assertOneErrorWithoutSecret(): void {
      assert.strictEqual(window.shown.filter(({ kind }) => kind === "error").length, 1);
      assert.ok(!JSON.stringify(window.shown).includes("SECRET"), JSON.stringify(window.shown));
    }

    const tokenCommands: Array<[string, unknown[]]> = [
      ["tunnelfy.copyToken", [ITEM]],
      ["tunnelfy.generateService", ["tunnel-id", "web", "docker"]],
    ];
    for (const [command, args] of tokenCommands) {
      test(`${command}, when the answer with the token is not JSON`, async () => {
        await api.setApiKey("made-up-key");
        sandbox.stub(globalThis, "fetch").callsFake(
          async () => new Response('{"result":SECRETTOKEN}', { headers: { "content-type": "application/json" } }),
        );
        await assert.rejects(api.getTunnelToken("tunnel-id"), /SECRET/, "the error does not quote it");

        await commands[command](...args);
        assertOneErrorWithoutSecret();
      });
    }

    test("tunnelfy.createProfile, when the API key cannot be sent", async () => {
      // Refused before anything is sent
      await commands["tunnelfy.createProfile"]();
      assertOneErrorWithoutSecret();
    });
  });

  // Through the real commands, with the real service generator (TUNNEL-113)
  suite("what a failed or cancelled command shows", () => {
    const ITEM = new TunnelTreeItem("web", "tunnel-id", "stopped", "local", false);
    const NAME_RULE =
      "Tunnel name must start with a letter or digit and contain only letters, digits, '.', '-' and '_' " +
      "(max 63 characters)";
    let sandbox: sinon.SinonSandbox;
    let window: FakeWindow;
    let api: CloudflareApiService;
    let services: ServiceGenerator;
    let audit: TokenAuditService;
    let commands: Record<string, (...args: unknown[]) => Promise<unknown>>;
    let logged: { error: sinon.SinonSpy; warn: sinon.SinonSpy };
    let commandLines: LoggedLine[];
    let folder: string;

    setup(() => {
      sandbox = sinon.createSandbox();
      window = fakeWindow(sandbox);
      // The first button: Continue, Generate or Overwrite
      window.answer = ({ buttons }) => buttons[0];
      commands = {};
      sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
        commands[id] = handler;
        return { dispose: () => undefined };
      }) as never);
      sandbox.stub(vscode.window, "showInputBox").resolves("8080");
      logged = {
        error: sandbox.spy(Logger.getInstance(), "error"),
        warn: sandbox.spy(Logger.getInstance(), "warn"),
      };
      folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-"));

      const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
      const profiles = {
        getActiveProfile: async () => "profile",
        getProfileAccountId: async () => "0123456789abcdef0123456789abcdef",
      } as any;
      api = new CloudflareApiService(context, profiles);
      sandbox.stub(api, "getTunnelToken").resolves("made-up-token");
      services = new ServiceGenerator({} as any, api);
      audit = new TokenAuditService(new TestExtensionContext());
      const { logger, lines } = createRecordingLogger();
      commandLines = lines;
      registerTunnelCommands(context, {} as any, api, audit, profiles, {} as any, services, logger);
    });

    teardown(() => {
      sandbox.restore();
      fs.rmSync(folder, { recursive: true, force: true });
    });

    const openWorkspace = (dir: string) =>
      sandbox.stub(services as any, "getWorkspaceFolder").returns({ uri: vscode.Uri.file(dir) });

    const errors = () => window.shown.filter(({ kind }) => kind === "error").map(({ message }) => message);

    const generate = (name = "web") => commands["tunnelfy.generateService"]("tunnel-id", name, "docker");

    test("a service file whose token request fails says why", async () => {
      (api.getTunnelToken as sinon.SinonStub).rejects(new Error("Authentication error"));

      await generate();

      assert.deepStrictEqual(errors(), ["Failed to generate service file: Authentication error"]);
    });

    test("a service file that cannot be written says why", async () => {
      // A folder where the file should go
      fs.mkdirSync(path.join(folder, "cloudflare.web.env"));
      openWorkspace(folder);

      await generate();

      assert.strictEqual(errors().length, 1);
      assert.match(errors()[0], /^Failed to generate service file: Failed to write service files: EISDIR/);
    });

    test("a service file for a workspace folder that is gone says why", async () => {
      openWorkspace(path.join(folder, "gone"));

      await generate();

      assert.strictEqual(errors().length, 1);
      assert.match(errors()[0], /^Failed to generate service file: Invalid workspace folder: .*ENOENT/);
    });

    // A run of 37 or more characters may be a key, so the reason that quotes this path is withheld
    const LONG_FOLDER = "my-company-marketing-website-redesign-2026";

    test("a service file that cannot be written says so when the folder has a long name", async () => {
      const long = path.join(folder, LONG_FOLDER);
      fs.mkdirSync(path.join(long, "cloudflare.web.env"), { recursive: true });
      openWorkspace(long);

      await generate();

      assert.deepStrictEqual(errors(), ["Failed to generate service file: Failed to write service files"]);
    });

    test("a workspace folder with a long name that is gone is said to be invalid", async () => {
      openWorkspace(path.join(folder, LONG_FOLDER));

      await generate();

      assert.deepStrictEqual(errors(), ["Failed to generate service file: Invalid workspace folder"]);
    });

    test("a tunnel name that is too long is answered with the rule for names", async () => {
      await generate("a".repeat(64));

      assert.deepStrictEqual(errors(), [`Failed to generate service file: ${NAME_RULE}`]);
    });

    /** One question was asked, nothing was shown after it, and nothing was logged as wrong */
    function assertCancelledQuietly(questions: number): void {
      assert.strictEqual(window.shown.length, questions, JSON.stringify(window.shown));
      assert.deepStrictEqual(errors(), []);
      sinon.assert.notCalled(logged.error);
      sinon.assert.notCalled(logged.warn);
      // The commands write to the logger they were given, the services to the shared one
      assert.deepStrictEqual(commandLines.filter(({ level }) => level === "error" || level === "warn"), []);
    }

    const noAnswers: Array<[string, FakeWindow["answer"]]> = [
      ["Cancel", ({ buttons }) => buttons[1]],
      ["Escape", () => undefined],
    ];
    for (const [how, answer] of noAnswers) {
      test(`${how} to copying a token shows nothing and logs no error`, async () => {
        window.answer = answer;

        await commands["tunnelfy.copyToken"](ITEM);

        assertCancelledQuietly(1);
        assert.deepStrictEqual(await audit.getAuditEvents(), []);
      });

      test(`${how} to generating a service file shows nothing and logs no error`, async () => {
        window.answer = answer;

        await generate();

        assertCancelledQuietly(1);
      });

      test(`${how} to overwriting a service file shows nothing, logs no error and writes nothing`, async () => {
        const existing = path.join(folder, "docker-compose.web.yml");
        fs.writeFileSync(existing, "mine\n");
        openWorkspace(folder);
        window.answer = (shown) => (shown.kind === "warning" ? answer(shown) : shown.buttons[0]);

        await generate();

        assertCancelledQuietly(2);
        assert.deepStrictEqual(fs.readdirSync(folder), ["docker-compose.web.yml"]);
        assert.strictEqual(fs.readFileSync(existing, "utf8"), "mine\n");
      });
    }
  });

  // One error message for one failed start, whichever of the two forms was typed (TUNNEL-109)
  suite("a failed quick tunnel start shows exactly one error", () => {
    const URL_A = "https://alpha-bravo.trycloudflare.com";
    const general = (reason: string) => `An error occurred: ${reason}`;
    const advice = ({ message, detail }: { message: string; detail: string }) => `${message}. ${detail}`;
    let sandbox: sinon.SinonSandbox;
    let window: FakeWindow;
    let spawn: FakeSpawn;
    let registry: TunnelProcessRegistry;
    let manager: TunnelManager;
    let quickTunnels: QuickTunnelTreeDataProvider;
    let create: () => Promise<unknown>;
    let address: string;
    let logged: LoggedLine[];

    setup(() => {
      sandbox = sinon.createSandbox();
      window = fakeWindow(sandbox);
      stubCheckCloudflaredSetting(sandbox, false);
      spawn = createFakeSpawn();
      const { logger, lines } = createRecordingLogger();
      logged = lines;
      registry = new TunnelProcessRegistry({
        memento: new TestMemento(),
        logger,
        spawn: spawn.spawn,
        kill: createFakeKill(() => spawn.children).kill,
        probe: async () => ({ state: "dead" }),
      });
      sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
        if (id === "tunnelfy.createQuickTunnel") {
          create = handler;
        }
        return { dispose: () => undefined };
      }) as never);
      sandbox.stub(vscode.window, "createTreeView").returns({ dispose: () => undefined } as never);
      // The name is left empty, and the address is typed into its box
      sandbox.stub(vscode.window, "showInputBox").resolves("");
      typeInAddressBox(sandbox, () => address);
      const context = { subscriptions: [], globalStoragePath: __dirname } as unknown as vscode.ExtensionContext;
      // A stand-in path: spawn is faked, so nothing is run
      manager = new TunnelManager(context, logger, {} as any, {} as any, registry, {
        locate: async () => "cloudflared",
        quickTunnelUrlTimeoutMs: 200,
      });
      sandbox.stub((manager as any).tunnelLogger, "appendOutput");
      quickTunnels = new QuickTunnelTreeDataProvider(manager);
      registerQuickTunnelCommands(context, quickTunnels);
    });

    teardown(async () => {
      await manager.stopAllOwned(500);
      sandbox.restore();
      quickTunnels.dispose();
      registry.dispose();
      manager.dispose();
    });

    /** A line as cloudflared 2026.12.2 logs it */
    const line = (level: string, text: string) => `2026-12-28T10:00:00Z ${level} ${text}\n`;
    /** What cloudflared 2026.12.2 logs before it asks for a quick tunnel (quick_tunnel.go) */
    const INFORMATION =
      line(
        "INF",
        "Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way " +
          "to experiment and try it out. However, be aware that these account-less Tunnels have no " +
          "uptime guarantee.",
      ) + line("INF", "Requesting new quick Tunnel on trycloudflare.com...");

    /** What cloudflared does once it has been started */
    const printAndExit = (text: string) => (child: FakeChild) => {
      child.write(text, "stderr");
      child.exit(1);
    };

    const failures: Array<{
      name: string;
      expected: string;
      spawnFails?: boolean;
      then?: (child: FakeChild) => void;
    }> = [
      { name: "cloudflared cannot be started", spawnFails: true, expected: general("spawn ENOENT") },
      { name: "no address arrives in time", expected: general("Timed out waiting for quick tunnel URL") },
      {
        name: "there is no connection",
        then: printAndExit(
          'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: no such host\n',
        ),
        expected: advice(Messages.QUICK_TUNNEL_CONNECTION_ERROR),
      },
      {
        name: "the request is rate limited (429 Too Many Requests)",
        then: printAndExit("ERR 429 Too Many Requests\n"),
        expected: advice(Messages.QUICK_TUNNEL_RATE_LIMIT),
      },
      {
        name: "the request is rate limited (cloudflared 2026.12.2)",
        then: printAndExit("quick tunnel provisioning failed with status 429\n"),
        expected: advice(Messages.QUICK_TUNNEL_RATE_LIMIT),
      },
      {
        name: "the port is already in use",
        then: printAndExit("listen tcp 127.0.0.1:8080: bind: address already in use\n"),
        expected: advice(Messages.QUICK_TUNNEL_PORT_IN_USE(8080)),
      },
      {
        name: "cloudflared exits without a word",
        then: (child) => child.exit(1),
        expected: general("Unknown error occurred"),
      },
      {
        name: "cloudflared exits with any other error",
        then: printAndExit("something broke\n"),
        expected: general("something broke"),
      },
      {
        name: "cloudflared is refused, after its information lines",
        then: printAndExit(`${INFORMATION}quick tunnel provisioning failed with status 403\n`),
        expected: general("quick tunnel provisioning failed with status 403"),
      },
      {
        name: "cloudflared gets an answer it cannot read, after a warning",
        then: printAndExit(
          INFORMATION +
            line("WRN", "Something to know") +
            "failed to unmarshal quick Tunnel: invalid character '<' looking for beginning of value\n",
        ),
        expected: general("failed to unmarshal quick Tunnel: invalid character '<' looking for beginning of value"),
      },
      {
        name: "cloudflared logs its error and prints no other",
        then: printAndExit(INFORMATION + line("ERR", "Couldn't start tunnel")),
        expected: general("Couldn't start tunnel"),
      },
      {
        name: "cloudflared prints information lines only",
        then: printAndExit(INFORMATION),
        expected: general(INFORMATION.trim()),
      },
      {
        name: "cloudflared exits right after its address",
        then: printAndExit(`INF |  ${URL_A}  |\n`),
        expected: general("Quick tunnel exited right after reporting its URL"),
      },
    ];

    test("keeps everything cloudflared printed in the log", async () => {
      address = "8080";
      const printed = `${INFORMATION}quick tunnel provisioning failed with status 403\n`;

      const pending = create();
      for (let i = 0; i < 500 && spawn.children.length === 0; i++) {
        await wait(10);
      }
      await wait(5);
      printAndExit(printed)(spawn.children[0]);
      await pending;

      assert.ok(
        logged.some(({ message }) => message === `Error output from cloudflared:\n${printed}`),
        JSON.stringify(logged),
      );
    });

    test("says on screen why it failed, not only that it did", async () => {
      address = "8080";
      spawn.queue.push("error");

      await create();

      // VS Code shows the detail of a message only in a modal dialog
      const onScreen = window.shown
        .filter((shown) => shown.kind === "error")
        .map((shown) => (shown.modal ? `${shown.message} ${shown.detail}` : shown.message));
      assert.strictEqual(onScreen.length, 1);
      assert.match(onScreen[0], /spawn ENOENT/);
    });

    for (const input of ["8080", "http://localhost:8080"]) {
      for (const { name, spawnFails, then, expected } of failures) {
        test(`${name}, from ${input}`, async function () {
          this.timeout(10000);
          address = input;
          if (spawnFails) {
            spawn.queue.push("error");
          }

          const pending = create();
          for (let i = 0; i < 500 && spawn.children.length === 0; i++) {
            await wait(10);
          }
          // Let the registry see the spawn event and record the child
          await wait(5);
          then?.(spawn.children[0]);
          await pending;

          assert.deepStrictEqual(
            window.shown
              .filter((shown) => shown.kind === "error")
              .map(({ message, modal }) => ({ message, modal })),
            [{ message: expected, modal: false }],
          );
          assert.deepStrictEqual(manager.listOwnedTunnels(), []);
        });
      }
    }
  });

  // Through both commands: what reaches cloudflared, and that nothing is made for a refused value
  suite("a typed port or address (TUNNEL-115)", () => {
    let sandbox: sinon.SinonSandbox;
    let window: FakeWindow;
    let spawn: FakeSpawn;
    let registry: TunnelProcessRegistry;
    let manager: TunnelManager;
    let quickTunnels: QuickTunnelTreeDataProvider;
    let commands: Record<string, (...args: unknown[]) => Promise<unknown>>;
    let folder: string;
    let typed: string;
    let check: ((value: string) => unknown) | undefined;
    /** What the named start asked Cloudflare for */
    let asked: string[];
    /** The boxes of the quick tunnel command */
    let boxes: FakeQuickPick[];

    setup(() => {
      sandbox = sinon.createSandbox();
      window = fakeWindow(sandbox);
      stubCheckCloudflaredSetting(sandbox, false);
      folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-typed-"));
      spawn = createFakeSpawn();
      asked = [];
      check = undefined;
      const { logger } = createRecordingLogger();
      registry = new TunnelProcessRegistry({
        memento: new TestMemento(),
        logger,
        spawn: spawn.spawn,
        kill: createFakeKill(() => spawn.children).kill,
        probe: async () => ({ state: "dead" }),
      });
      commands = {};
      sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
        commands[id] = handler;
        return { dispose: () => undefined };
      }) as never);
      sandbox.stub(vscode.window, "createTreeView").returns({ dispose: () => undefined } as never);
      // The box hands back the text whatever its check says, so the command's own reading is tested
      sandbox.stub(vscode.window, "showInputBox").callsFake(async (options) => {
        if (options?.prompt === Messages.ADDRESS_INPUT_PROMPT) {
          check = options.validateInput;
          return typed;
        }
        return options?.placeHolder === "myapp" ? "app" : "";
      });
      sandbox.stub(vscode.window, "showQuickPick").callsFake((async (items: any[]) => items[0]) as never);
      boxes = typeInAddressBox(sandbox, () => typed);

      const context = {
        subscriptions: [],
        globalStoragePath: folder,
        globalState: new TestMemento(),
      } as unknown as vscode.ExtensionContext;
      const record = <T>(what: string, answer: T) => async () => {
        asked.push(what);
        return answer;
      };
      const apiService = {
        listTunnels: async () => [{ id: "tunnel-id", name: "web", connections: [] }],
        listZones: record("zones", [{ id: "zone-id", name: "example.com" }]),
        listDnsRecords: record("records", []),
        createCnameRecord: record("new DNS record", undefined),
        getTunnelInfo: record("tunnel", { id: "tunnel-id", name: "web", account_tag: "account" }),
        getTunnelToken: record("token", "made-up-token"),
      } as any;
      const profileManager = {
        getActiveProfile: async () => "profile",
        getProfileAccountId: async () => "account",
      } as any;
      // A stand-in path: spawn is faked, so nothing is run
      manager = new TunnelManager(context, logger, apiService, profileManager, registry, {
        locate: async () => "cloudflared",
      });
      sandbox.stub((manager as any).tunnelLogger, "appendOutput");
      quickTunnels = new QuickTunnelTreeDataProvider(manager);
      registerTunnelCommands(
        context,
        manager,
        apiService,
        {} as any,
        profileManager,
        { refresh: async () => {} } as any,
        {} as any,
        logger,
      );
      registerQuickTunnelCommands(context, quickTunnels);
    });

    teardown(async () => {
      await manager.stopAllOwned(500);
      sandbox.restore();
      quickTunnels.dispose();
      registry.dispose();
      // Stopping a tunnel opens its log again. A file still being opened would appear in the folder
      // while it is removed
      const logs: fs.WriteStream[] = [...(manager as any).tunnelLogger.activeStreams.values()];
      manager.dispose();
      await Promise.all(logs.map((log) => log.closed || new Promise((resolve) => log.once("close", resolve))));
      fs.rmSync(folder, { recursive: true, force: true });
    });

    /** Every byte that is on disk for the tunnels, config files and logs alike */
    function onDisk(): string {
      const names = fs.readdirSync(folder, { recursive: true }) as string[];
      const files = names.map((name) => path.join(folder, name)).filter((file) => fs.statSync(file).isFile());
      return files.map((file) => fs.readFileSync(file, "utf8")).join("\n");
    }

    /** The services in the configuration files written for named tunnels */
    function savedServices(): string[] {
      const files = fs.readdirSync(folder, { recursive: true }) as string[];
      return files
        .filter((file) => file.endsWith(".json"))
        .map((file) => JSON.parse(fs.readFileSync(path.join(folder, file), "utf8")).ingress[0].service);
    }

    /** Text typed, the address cloudflared is given for it, and the port of the quick tunnel */
    const accepted: ReadonlyArray<readonly [string, string, number]> = [
      ["8080", "http://localhost:8080", 8080],
      [" 3000 ", "http://localhost:3000", 3000],
      ["127.0.0.1:8080", "http://127.0.0.1:8080", 8080],
      ["192.168.1.5:3000", "http://192.168.1.5:3000", 3000],
      ["localhost:8080", "http://localhost:8080", 8080],
      ["localhost:80", "http://localhost:80", 80],
      ["[::1]:3000", "http://[::1]:3000", 3000],
      [" http://localhost:8080/app ", "http://localhost:8080/app", 8080],
    ];

    for (const [text, address, port] of accepted) {
      test(`a quick tunnel for "${text}" serves ${address}`, async () => {
        typed = text;

        const pending = commands["tunnelfy.createQuickTunnel"]();
        for (let i = 0; i < 500 && spawn.children.length === 0; i++) {
          await wait(10);
        }
        await wait(5);
        assert.ok(spawn.children[0], "cloudflared was not started");
        spawn.children[0].write("INF |  https://alpha-bravo.trycloudflare.com  |\n", "stderr");
        await pending;

        assert.strictEqual(boxes[0].items[0].label, text.trim());
        assert.deepStrictEqual(spawn.children[0].args, ["tunnel", "--no-autoupdate", "--url", address]);
        const listed = await manager.getQuickTunnels();
        assert.deepStrictEqual(listed.map((tunnel) => [tunnel.url, tunnel.port]), [[address, port]]);
      });

      test(`a permanent tunnel started for "${text}" serves ${address}`, async () => {
        typed = text;

        await commands["tunnelfy.startTunnel"]();

        assert.strictEqual(check!(text), null);
        assert.strictEqual(spawn.children.length, 1);
        assert.deepStrictEqual(spawn.children[0].args, ["tunnel", "--no-autoupdate", "--url", address, "run"]);
        assert.deepStrictEqual(savedServices(), [address]);
        assert.ok(window.texts.some((shown) => shown.includes(address)), JSON.stringify(window.texts));
      });
    }

    test("a permanent tunnel's password reaches cloudflared, not the screen or the disk (TUNNEL-117)", async () => {
      typed = "http://user:made up started@localhost:8080";
      const clean = "http://[redacted]@localhost:8080";

      await commands["tunnelfy.startTunnel"]();

      assert.deepStrictEqual(spawn.children[0].args, ["tunnel", "--no-autoupdate", "--url", typed, "run"]);
      assert.deepStrictEqual(savedServices(), [clean]);
      assert.deepStrictEqual(manager.listOwnedTunnels().map((tunnel) => tunnel.target), [clean]);
      assert.ok(window.texts.some((shown) => shown.includes(`(target: ${clean})`)), JSON.stringify(window.texts));
      assert.ok(!window.texts.join("\n").includes("made up"), JSON.stringify(window.texts));
      assert.strictEqual((await manager.stopTunnel("tunnel-id")).outcome, "stopped");
      assert.ok(!onDisk().includes("made up"), onDisk());
    });

    test("a quick tunnel's password reaches cloudflared, not the screen or the disk (TUNNEL-117)", async () => {
      typed = "http://user:made up quick@localhost:8080";
      const clean = "http://[redacted]@localhost:8080";

      const events: string[] = [];
      const listening = manager.onTunnelEvent((event) => events.push(event.message ?? ""));

      const pending = commands["tunnelfy.createQuickTunnel"]();
      for (let i = 0; i < 500 && spawn.children.length === 0; i++) {
        await wait(10);
      }
      await wait(5);
      spawn.children[0].write("INF |  https://alpha-bravo.trycloudflare.com  |\n", "stderr");
      await pending;
      listening.dispose();

      assert.deepStrictEqual(spawn.children[0].args, ["tunnel", "--no-autoupdate", "--url", typed]);
      assert.deepStrictEqual(manager.listOwnedTunnels().map((tunnel) => tunnel.target), [clean]);
      assert.ok(events.includes(`Quick tunnel started for ${clean}`), JSON.stringify(events));
      assert.ok(!events.join("\n").includes("made up"), JSON.stringify(events));
      assert.ok(window.texts.length > 0 && !window.texts.join("\n").includes("made up"), JSON.stringify(window.texts));
      assert.ok(!onDisk().includes("made up"), onDisk());
    });

    const refused = [
      "22/tcp",
      "3000abc",
      "8080/admin",
      "127.0.0.1",
      "8080:80",
      "0",
      "65536",
      "",
      "localhost:5173/@vite/client",
    ];

    /** What the box of the command last run says about its text; nothing when it is empty */
    const saidOfTypedText = (command: string) =>
      command === "tunnelfy.startTunnel" ? check!(typed) : boxes[boxes.length - 1].items[0]?.label;

    for (const command of ["tunnelfy.createQuickTunnel", "tunnelfy.startTunnel"]) {
      test(`${command} makes nothing for a refused value`, async () => {
        for (const text of refused) {
          typed = text;

          await commands[command]();

          const emptyBox = command === "tunnelfy.createQuickTunnel" && text === "";
          assert.strictEqual(
            saidOfTypedText(command),
            emptyBox ? undefined : Messages.ADDRESS_INPUT_VALIDATION_ERROR,
            `"${text}"`,
          );
          assert.deepStrictEqual(asked, [], `"${text}": Cloudflare was asked for something`);
          assert.deepStrictEqual(savedServices(), [], `"${text}": a configuration was written`);
          assert.strictEqual(spawn.children.length, 0, `"${text}": cloudflared was started`);
          assert.deepStrictEqual(window.texts, [], `"${text}"`);
        }
      });
    }
  });
});

// stepReached is a stand-in: what is reported is recorded, and no context key is set
suite("The Get Started steps of a profile and a permanent tunnel", () => {
  let sandbox: sinon.SinonSandbox;
  let window: FakeWindow;
  let reached: sinon.SinonStub;
  let inputBox: sinon.SinonStub;
  let quickPick: sinon.SinonStub;
  let listAccounts: sinon.SinonStub;
  let createProfile: sinon.SinonStub;
  let createTunnel: sinon.SinonStub;
  let generateServiceFile: sinon.SinonStub;
  let listTunnels: sinon.SinonStub;
  let commands: Record<string, (...args: unknown[]) => Promise<unknown>>;

  setup(() => {
    sandbox = sinon.createSandbox();
    window = fakeWindow(sandbox);
    reached = sandbox.stub(walkthroughProgress, "stepReached");
    commands = {};
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    inputBox = sandbox.stub(vscode.window, "showInputBox").resolves("8080");
    quickPick = sandbox.stub(vscode.window, "showQuickPick").callsFake((async (items: any[]) => items[0]) as never);
    // Cloudflare is not asked for anything
    sandbox.stub(CloudflareApiService.prototype, "setApiKey").resolves();
    listAccounts = sandbox
      .stub(CloudflareApiService.prototype, "listAccounts")
      .resolves([{ id: "account-id", name: "Made up" }] as never);
    createProfile = sandbox.stub().resolves();
    createTunnel = sandbox.stub().resolves({ id: "tunnel-id", name: "web" });
    generateServiceFile = sandbox.stub();
    listTunnels = sandbox.stub().resolves([{ id: "tunnel-id", name: "web", connections: [] }]);

    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    const profiles = { createProfile, listProfiles: () => ["web"] } as any;
    const views = { refresh: () => undefined } as any;
    const api = { listTunnels } as any;
    registerProfileCommands(context, profiles, views, views);
    registerTunnelCommands(
      context,
      { createTunnel } as any,
      api,
      {} as any,
      profiles,
      views,
      { generateServiceFile } as any,
      createRecordingLogger().logger,
    );
  });

  teardown(() => sandbox.restore());

  const errorCount = () => window.shown.filter(({ kind }) => kind === "error").length;

  test("a created profile reports the third step, once", async () => {
    await commands["tunnelfy.createProfile"]();

    assert.strictEqual(createProfile.callCount, 1);
    assert.deepStrictEqual(reached.args, [["profile"]]);
  });

  for (const [command, step] of [
    ["tunnelfy.createProfile", "profile"],
    ["tunnelfy.createTunnel", "tunnel"],
  ]) {
    test(`${command} reports its step while its message is still open`, async () => {
      let close!: () => void;
      const open = new Promise<undefined>((resolve) => (close = () => resolve(undefined)));
      const shown = new Promise<void>((resolveShown) => {
        (vscode.window.showInformationMessage as sinon.SinonStub).callsFake(() => {
          resolveShown();
          return open;
        });
      });

      const running = commands[command]();
      await shown;
      const reportedWhileOpen = [...reached.args];
      close();
      await running;

      assert.deepStrictEqual(reportedWhileOpen, [[step]]);
    });
  }

  const closedProfileBoxes: Array<[string, () => void, () => sinon.SinonStub]> = [
    ["name box", () => inputBox.onCall(0).resolves(undefined), () => inputBox],
    ["API key box", () => inputBox.onCall(1).resolves(undefined), () => inputBox],
    ["account list", () => quickPick.resolves(undefined), () => quickPick],
  ];
  for (const [what, close, asked] of closedProfileBoxes) {
    test(`a profile whose ${what} is closed reports nothing`, async () => {
      close();

      await commands["tunnelfy.createProfile"]();

      assert.ok(asked().called, `the ${what} was never shown`);
      assert.strictEqual(createProfile.callCount, 0);
      assert.deepStrictEqual(reached.args, []);
    });
  }

  const profileFailures: Array<[string, () => void]> = [
    ["the accounts cannot be listed", () => listAccounts.rejects(new Error("made-up failure"))],
    ["the key has no account", () => listAccounts.resolves([])],
    ["the profile cannot be stored", () => createProfile.rejects(new Error("made-up failure"))],
  ];
  for (const [what, fail] of profileFailures) {
    test(`when ${what}, no profile step is reported`, async () => {
      fail();

      await commands["tunnelfy.createProfile"]();

      assert.strictEqual(errorCount(), 1);
      assert.deepStrictEqual(reached.args, []);
    });
  }

  test("a created permanent tunnel reports the fourth step, once", async () => {
    await commands["tunnelfy.createTunnel"]();

    assert.strictEqual(createTunnel.callCount, 1);
    assert.deepStrictEqual(reached.args, [["tunnel"]]);
  });

  const closedTunnelBoxes: Array<[string, () => void, () => sinon.SinonStub]> = [
    ["name box", () => inputBox.resolves(undefined), () => inputBox],
    ["management list", () => quickPick.resolves(undefined), () => quickPick],
  ];
  for (const [what, close, asked] of closedTunnelBoxes) {
    test(`a permanent tunnel whose ${what} is closed reports nothing`, async () => {
      close();

      await commands["tunnelfy.createTunnel"]();

      assert.ok(asked().called, `the ${what} was never shown`);
      assert.strictEqual(createTunnel.callCount, 0);
      assert.deepStrictEqual(reached.args, []);
    });
  }

  test("a permanent tunnel that cannot be created reports nothing", async () => {
    createTunnel.rejects(new Error("made-up failure"));

    await commands["tunnelfy.createTunnel"]();

    assert.strictEqual(errorCount(), 1);
    assert.deepStrictEqual(reached.args, []);
  });

  const closedServiceBoxes: Array<[string, unknown[], () => void, () => sinon.SinonStub]> = [
    ["port box", ["tunnel-id", "web", "docker"], () => inputBox.resolves(undefined), () => inputBox],
    ["type list", ["tunnel-id", "web"], () => quickPick.resolves(undefined), () => quickPick],
    ["tunnel list", [], () => quickPick.resolves(undefined), () => quickPick],
    ["port box after the tunnel list", [], () => inputBox.resolves(undefined), () => inputBox],
    ["type list after the tunnel list", [], () => quickPick.onCall(1).resolves(undefined), () => quickPick],
  ];
  for (const [what, args, close, asked] of closedServiceBoxes) {
    test(`service files whose ${what} is closed report nothing`, async () => {
      close();

      await commands["tunnelfy.generateService"](...args);

      assert.ok(asked().called, `the ${what} was never shown`);
      assert.strictEqual(generateServiceFile.callCount, 0);
      assert.deepStrictEqual(reached.args, []);
    });
  }

  test("service files with no tunnel to choose report nothing", async () => {
    listTunnels.resolves([]);

    await commands["tunnelfy.generateService"]();

    assert.strictEqual(window.shown.length, 1);
    assert.deepStrictEqual(reached.args, []);
  });

  test("service files that cannot be made report nothing", async () => {
    generateServiceFile.rejects(new Error("made-up failure"));

    await commands["tunnelfy.generateService"]("tunnel-id", "web", "docker");

    assert.strictEqual(errorCount(), 1);
    assert.deepStrictEqual(reached.args, []);
  });
});

// From the command to the screen, over the real manager and API service, with no profile chosen.
// The words are written out here, so that a change of them is seen.
suite("A button pressed before what it needs says what comes first", () => {
  let sandbox: sinon.SinonSandbox;
  let window: FakeWindow;
  let fetch: sinon.SinonStub;
  let api: CloudflareApiService;
  let manager: TunnelManager;
  let registry: TunnelProcessRegistry;
  let commands: Record<string, (...args: unknown[]) => Promise<unknown>>;
  let folder: string;

  setup(() => {
    sandbox = sinon.createSandbox();
    window = fakeWindow(sandbox);
    commands = {};
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      commands[id] = handler;
      return { dispose: () => undefined };
    }) as never);
    sandbox.stub(vscode.window, "showInputBox").resolves("web");
    sandbox.stub(vscode.window, "showQuickPick").callsFake((async (items: any[]) => items[0]) as never);
    fetch = sandbox.stub(globalThis, "fetch").rejects(new Error("no request is expected"));
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-"));

    const context = {
      subscriptions: [],
      globalStoragePath: folder,
      globalState: new TestMemento(),
    } as unknown as vscode.ExtensionContext;
    const profiles = { getActiveProfile: async () => null } as any;
    const { logger } = createRecordingLogger();
    api = new CloudflareApiService(context, profiles);
    registry = new TunnelProcessRegistry({ memento: new TestMemento(), logger, spawn: createFakeSpawn().spawn });
    manager = new TunnelManager(context, logger, api, profiles, registry);
    registerTunnelCommands(context, manager, api, {} as any, profiles, {} as any, {} as any, logger);
  });

  teardown(() => {
    sandbox.restore();
    registry.dispose();
    manager.dispose();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const noProfile =
    "No active profile found. Create one with Tunnelfy: Create Profile, or choose one in the Profiles view.";

  const shown = () => window.shown.map(({ kind, message }) => [kind, message]);

  test("Create Tunnel without a profile says how to create or choose one", async () => {
    await commands["tunnelfy.createTunnel"]();

    // The whole reason is there: nothing took it for a secret
    assert.deepStrictEqual(shown(), [["error", `Failed to create tunnel: ${noProfile}`]]);
    assert.strictEqual(fetch.callCount, 0);
  });

  test("a request that needs the API key says the same without a profile", async () => {
    await assert.rejects(api.listZones(), { message: noProfile });
    assert.strictEqual(fetch.callCount, 0);
  });

  test("Generate Service with no tunnel to choose names the command that makes one", async () => {
    await commands["tunnelfy.generateService"]();

    assert.deepStrictEqual(shown(), [
      [
        "info",
        "No tunnels available. Create one with Tunnelfy: Create Tunnel. If no profile is active, create or choose one first.",
      ],
    ]);
    assert.strictEqual(fetch.callCount, 0);
  });
});
