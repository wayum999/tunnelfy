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
import { TestMemento, waitForExtensionActivation } from "./testUtils";
import * as path from "path";
import { registerTunnelCommands } from "../../commands/tunnelCommands";
import { registerQuickTunnelCommands } from "../../commands/quickTunnelCommands";
import { QuickTunnelTreeDataProvider } from "../../views/quickTunnelTreeView";
import { TunnelManager } from "../../services/cloudflared";
import { TunnelProcessRegistry } from "../../services/cloudflared/TunnelProcessRegistry";
import { requireCloudflared } from "../../utils/cloudflaredUtils";
import {
  CloudflaredFixture,
  CURRENT,
  fakeWindow,
  FakeWindow,
  needsPosix,
  program,
  stubCheckCloudflaredSetting,
} from "./cloudflaredFixture";
import { createFakeSpawn, createRecordingLogger, FakeSpawn } from "./fakeProcess";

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

    setup(function () {
      needsPosix(this);
      sandbox = sinon.createSandbox();
      window = fakeWindow(sandbox);
      fixture = new CloudflaredFixture().install();
      spawn = createFakeSpawn();
      const logger = createRecordingLogger().logger;
      registry = new TunnelProcessRegistry({ memento: new TestMemento(), logger, spawn: spawn.spawn });

      handlers = new Map();
      sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
        handlers.set(id, handler);
        return { dispose: () => undefined };
      }) as never);
      sandbox.stub(vscode.window, "createTreeView").returns({ dispose: () => undefined } as never);
      sandbox.stub(vscode.window, "showInputBox").callsFake(async (options) => {
        if (options?.prompt === Messages.ADDRESS_INPUT_PROMPT) {
          return "8080";
        }
        return options?.placeHolder === "myapp" ? "app" : "";
      });
      sandbox.stub(vscode.window, "showQuickPick").callsFake((async (items: any[]) => items[0]) as never);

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

    for (const [start, commandId] of [
      ["named start", "tunnelfy.startTunnel"],
      ["quick start", "tunnelfy.createQuickTunnel"],
    ]) {
      for (const checkEarly of [true, false]) {
        const when = checkEarly ? "at the early check" : "at the start itself";
        test(`a declined ${start} shows one dialog and no error, ${when}`, async () => {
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
});
