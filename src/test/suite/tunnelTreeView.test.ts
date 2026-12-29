import * as assert from "assert";
import * as vscode from "vscode";
import * as sinon from "sinon";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  TunnelTreeItem,
  TunnelGroupItem,
  TunnelTreeDataProvider,
  TunnelListErrorItem,
} from "../../views/tunnelTreeView";
import { TunnelManager } from "../../services/cloudflared";
import { ProfileManager } from "../../services/profileManager";
import { Logger } from "../../utils/logger";
import { TunnelConfig } from "../../services/cloudflared/TunnelConfig";

interface MenuEntry {
  command: string;
  when?: string;
}

/** Reads the view/item/context menus from the extension's own package.json */
function readManifestItemMenus(): MenuEntry[] {
  const extension = vscode.extensions.getExtension("Willbot.tunnelfy");
  assert.ok(extension, "extension not found");
  return extension.packageJSON.contributes.menus["view/item/context"];
}

/**
 * Evaluates a menu when clause for one view and viewItem. Covers the forms the
 * manifest uses (==, =~ /regex/, &&, ||, !, parentheses) and fails on any other key.
 */
function whenClauseMatches(when: string, view: string, viewItem: string): boolean {
  const keys: Record<string, string> = { view, viewItem };
  const expression = when
    .replace(
      /\b(\w+)\s*=~\s*\/((?:\\\/|[^/])+)\/([a-z]*)/g,
      (_match, key: string, source: string, flags: string) => {
        if (!(key in keys)) {
          throw new Error(`unsupported when key "${key}" in: ${when}`);
        }
        return String(new RegExp(source, flags).test(keys[key]));
      },
    )
    .replace(
      /\b(\w+)\s*(==|!=)\s*([\w.-]+)/g,
      (_match, key: string, operator: string, value: string) => {
        if (!(key in keys)) {
          throw new Error(`unsupported when key "${key}" in: ${when}`);
        }
        return String((keys[key] === value) === (operator === "=="));
      },
    );
  if (!/^[\s()!&|]*(?:(?:true|false)[\s()!&|]*)*$/.test(expression)) {
    throw new Error(`unsupported when clause: ${when}`);
  }
  return new Function(`return (${expression});`)() as boolean;
}

suite("TunnelTreeView Test Suite", () => {
  let tunnelTreeDataProvider: TunnelTreeDataProvider;
  let mockTunnelManager: TunnelManager;
  let mockProfileManager: sinon.SinonStubbedInstance<ProfileManager>;
  let mockEventEmitter: vscode.EventEmitter<any>;

  setup(() => {
    // Create mock event emitter
    mockEventEmitter = new vscode.EventEmitter();

    // Create mock TunnelManager with event emitter
    mockTunnelManager = {
      listTunnels: sinon.stub().resolves([
        {
          id: "tunnel1",
          name: "Tunnel 1",
          connections: [],
          remote_config: false,
          management_type: "local",
          is_running_locally: false,
          created_at: new Date().toISOString(),
          deleted_at: null,
        },
        {
          id: "tunnel2",
          name: "Tunnel 2",
          connections: [{}],
          remote_config: true,
          management_type: "remote",
          is_running_locally: true,
          created_at: new Date().toISOString(),
          deleted_at: null,
        },
      ]),
      onTunnelEvent: mockEventEmitter.event,
      getTunnelConfig: sinon.stub().resolves({
        ingress: [{ service: "http://localhost:8080" }],
      }),
    } as any;

    // Create mock ProfileManager
    mockProfileManager = sinon.createStubInstance(ProfileManager);
    mockProfileManager.getActiveProfile.resolves("test-profile");

    // Create the provider
    tunnelTreeDataProvider = new TunnelTreeDataProvider(
      mockTunnelManager,
      mockProfileManager as any,
    );
  });

  teardown(() => {
    sinon.restore();
    mockEventEmitter.dispose();
  });

  test("a stored address that is cut apart gives the tunnel list no port (TUNNEL-117)", async () => {
    const stored = [
      "http://localhost:3000/pkg@1.0",
      "http://localhost:8080/?email=a@example.com",
      "http://localhost:8080/x@localhost:3000",
    ];
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-port-"));
    try {
      const configs = path.join(folder, ".tunnelfy", "configs");
      fs.mkdirSync(configs, { recursive: true });
      // As an earlier version saved them
      stored.forEach((service, index) =>
        fs.writeFileSync(path.join(configs, `cut-${index}.json`), JSON.stringify({ ingress: [{ service }] })),
      );
      const silent = { info: () => {}, error: () => {}, debug: () => {}, warn: () => {} } as unknown as Logger;
      const config = new TunnelConfig({ subscriptions: [] } as unknown as vscode.ExtensionContext, silent, folder);
      (mockTunnelManager.getTunnelConfig as sinon.SinonStub).callsFake((id: string) => config.loadTunnelConfig(id));
      (mockTunnelManager.listTunnels as sinon.SinonStub).resolves(
        stored.map((_, index) => ({
          id: `cut-${index}`,
          name: `Cut ${index}`,
          connections: [{}],
          remote_config: false,
          is_running_locally: true,
        })),
      );

      const items = (await tunnelTreeDataProvider.getChildren(
        new TunnelGroupItem("Locally Managed", "local"),
      )) as TunnelTreeItem[];

      assert.deepStrictEqual(
        items.map((item) => [item.tunnelId, item.port]),
        stored.map((_, index) => [`cut-${index}`, undefined]),
      );
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  test("TunnelTreeItem should be created with correct properties", () => {
    const item = new TunnelTreeItem(
      "Test Tunnel",
      "test-id",
      "running",
      "local",
      false,
      8080,
    );

    assert.strictEqual(item.label, "Test Tunnel");
    assert.strictEqual(item.tunnelId, "test-id");
    assert.strictEqual(item.status, "running");
    assert.strictEqual(item.port, 8080);
    assert.strictEqual(item.contextValue, "tunnel-running");
    assert.strictEqual(item.management_type, "local");
    assert.strictEqual(item.is_running_locally, false);
    // Description format: [Local] test-id (Port 8080)
    const expectedDescription = "[Local] test-id (Port 8080)";
    assert.ok(item.description, "Description should exist");
    assert.strictEqual(item.description, expectedDescription);
  });

  test("TunnelTreeItem should show correct icon for running status", () => {
    const item = new TunnelTreeItem(
      "Test Tunnel",
      "test-id",
      "running",
      "local",
      false,
    );

    assert.ok(item.iconPath instanceof vscode.ThemeIcon);
    const icon = item.iconPath as vscode.ThemeIcon;
    assert.strictEqual(icon.id, "circle-filled");
  });

  test("TunnelTreeItem should show correct icon for stopped status", () => {
    const item = new TunnelTreeItem(
      "Test Tunnel",
      "test-id",
      "stopped",
      "local",
      false,
    );

    assert.ok(item.iconPath instanceof vscode.ThemeIcon);
    const icon = item.iconPath as vscode.ThemeIcon;
    assert.strictEqual(icon.id, "circle-outline");
  });

  test("getChildren should return special item when no active profile", async () => {
    mockProfileManager.getActiveProfile.resolves(undefined);

    // Get root level items (groups)
    const rootItems = await tunnelTreeDataProvider.getChildren();
    assert.ok(rootItems instanceof Array, "Root items should be an array");

    // Get items in each group
    const allTunnels = await Promise.all(
      rootItems.map((group) => tunnelTreeDataProvider.getChildren(group)),
    );

    // Check that each group has one "No Profile Set Up" item
    allTunnels.forEach((tunnels) => {
      assert.strictEqual(
        tunnels.length,
        1,
        "Each group should have one 'No Profile Set Up' item",
      );
      const item = tunnels[0] as TunnelTreeItem;
      assert.ok(item instanceof TunnelTreeItem, "Item should be a TunnelTreeItem");
      assert.strictEqual(item.tunnelId, "no-profile", "Item should have no-profile ID");
      assert.strictEqual(item.status, "stopped", "Item should have stopped status");
      assert.ok(item.iconPath instanceof vscode.ThemeIcon, "Item should have a ThemeIcon");
      assert.strictEqual((item.iconPath as vscode.ThemeIcon).id, "info", "Item should have info icon");
      assert.ok(
        item.label.includes("No Profile Set Up"),
        "Item should indicate no profile is set up",
      );
    });
  });

  test("an API failure shows an error item and logs it, not an empty list (TUNNEL-84)", async () => {
    (mockTunnelManager.listTunnels as sinon.SinonStub).rejects(
      new Error("Cloudflare API request timed out after 15s: GET /accounts/x/tunnels"),
    );
    const logError = sinon.spy(Logger.getInstance(), "error");

    const rootItems = await tunnelTreeDataProvider.getChildren();
    for (const group of rootItems) {
      const children = await tunnelTreeDataProvider.getChildren(group);
      assert.strictEqual(children.length, 1, "expected one error item, not []");
      const item = children[0];
      assert.ok(item instanceof TunnelListErrorItem, "not an error item");
      assert.strictEqual(item.contextValue, "tunnel-list-error");
      assert.strictEqual(
        item.label,
        "Could not load tunnels from Cloudflare: Cloudflare API request timed out after 15s: GET /accounts/x/tunnels",
      );
      assert.strictEqual((item.iconPath as vscode.ThemeIcon).id, "error");
    }
    assert.ok(
      logError.getCalls().some((call) => String(call.args[1]).includes("Failed to get tunnels")),
      "failure was not logged",
    );
    assert.strictEqual(tunnelTreeDataProvider.findTunnelById("list-error"), undefined);
  });

  test("the list-error item matches no tunnel item menu in package.json (TUNNEL-84)", () => {
    const menus = readManifestItemMenus();
    const tunnelMenus = menus.filter((entry) =>
      (entry.when ?? "").includes("view == tunnelfy-tunnels"),
    );
    assert.ok(tunnelMenus.length >= 4, "expected the tunnel item menus in package.json");
    // The evaluator must see a real tunnel item's menus, or a no-match proves nothing
    assert.ok(
      tunnelMenus.some((entry) =>
        whenClauseMatches(entry.when!, "tunnelfy-tunnels", "tunnel-stopped"),
      ),
      "no menu matched tunnel-stopped; the when evaluator is broken",
    );

    const errorItem = new TunnelListErrorItem(new Error("boom"), "local");
    for (const entry of menus) {
      for (const view of ["tunnelfy-tunnels", "tunnelfy-profiles", "tunnelfy-quick-tunnels"]) {
        assert.strictEqual(
          whenClauseMatches(entry.when ?? "true", view, errorItem.contextValue!),
          false,
          `${entry.command} is offered on the list-error item in ${view}`,
        );
      }
    }
  });

  test("getChildren should return tunnel items for active profile", async () => {
    // Get root level items (should be groups)
    const rootItems = await tunnelTreeDataProvider.getChildren();
    assert.strictEqual(rootItems.length, 2, "Should have two groups");
    assert.ok(
      rootItems[0] instanceof TunnelGroupItem,
      "First item should be a group",
    );
    assert.ok(
      rootItems[1] instanceof TunnelGroupItem,
      "Second item should be a group",
    );

    // Verify group labels
    assert.strictEqual(
      rootItems[0].label,
      "Remote-Managed Tunnels",
      "First group should be remote tunnels",
    );
    assert.strictEqual(
      rootItems[1].label,
      "Locally-Managed Tunnels",
      "Second group should be local tunnels",
    );

    // Get items in each group
    const remoteTunnels = await tunnelTreeDataProvider.getChildren(
      rootItems[0],
    );
    const localTunnels = await tunnelTreeDataProvider.getChildren(rootItems[1]);

    // Verify remote tunnels
    assert.strictEqual(
      remoteTunnels.length,
      1,
      "Should have one remote tunnel",
    );
    assert.ok(
      remoteTunnels[0] instanceof TunnelTreeItem,
      "Remote tunnel should be a TunnelTreeItem",
    );
    const remoteTunnel = remoteTunnels[0] as TunnelTreeItem;
    assert.strictEqual(
      remoteTunnel.status,
      "running",
      "Remote tunnel should be running",
    );
    assert.strictEqual(
      remoteTunnel.management_type,
      "remote",
      "Remote tunnel should have remote management type",
    );
    assert.strictEqual(
      remoteTunnel.is_running_locally,
      true,
      "Remote tunnel should be running locally",
    );

    // Verify local tunnels
    assert.strictEqual(localTunnels.length, 1, "Should have one local tunnel");
    assert.ok(
      localTunnels[0] instanceof TunnelTreeItem,
      "Local tunnel should be a TunnelTreeItem",
    );
    const localTunnel = localTunnels[0] as TunnelTreeItem;
    assert.strictEqual(
      localTunnel.status,
      "stopped",
      "Local tunnel should be stopped",
    );
    assert.strictEqual(
      localTunnel.management_type,
      "local",
      "Local tunnel should have local management type",
    );
    assert.strictEqual(
      localTunnel.is_running_locally,
      false,
      "Local tunnel should not be running locally",
    );
  });

  test("findTunnelById should return correct tunnel", async () => {
    // Get root level items (groups)
    const rootItems = await tunnelTreeDataProvider.getChildren();

    // Get items in each group to populate the provider's internal state
    await Promise.all(
      rootItems.map((group) => tunnelTreeDataProvider.getChildren(group)),
    );

    // Find the tunnel
    const tunnel = tunnelTreeDataProvider.findTunnelById("tunnel1");

    assert.ok(tunnel, "Tunnel should be found");
    assert.strictEqual(tunnel.tunnelId, "tunnel1", "Tunnel ID should match");
    assert.strictEqual(tunnel.label, "Tunnel 1", "Tunnel name should match");
    assert.strictEqual(
      tunnel.management_type,
      "local",
      "Management type should be local",
    );
    assert.strictEqual(
      tunnel.is_running_locally,
      false,
      "Should not be running locally",
    );
  });

  test("refresh should trigger tree data change event", () => {
    let eventFired = false;
    tunnelTreeDataProvider.onDidChangeTreeData(() => {
      eventFired = true;
    });

    tunnelTreeDataProvider.refresh();
    assert.ok(eventFired);
  });

  suite("ownership in contextValue and menus (11.1, 11.3)", () => {
    const ALL_VALUES = ["running", "stopped"].flatMap((status) =>
      ["", "-remote"].flatMap((remote) =>
        ["", "-owned"].map((owned) => `tunnel-${status}${remote}${owned}`),
      ),
    );

    function menuRegex(command: string): RegExp {
      const extension = vscode.extensions.getExtension("Willbot.tunnelfy");
      assert.ok(extension, "extension not found");
      const entries = extension.packageJSON.contributes.menus["view/item/context"] as Array<{
        command: string;
        when: string;
      }>;
      const entry = entries.find((e) => e.command === command);
      assert.ok(entry, `no view/item/context menu for ${command}`);
      assert.ok(entry.when.startsWith("view == tunnelfy-tunnels && "), `unexpected when: ${entry.when}`);
      const match = entry.when.match(/viewItem =~ \/(.+)\/$/);
      assert.ok(match, `when clause is not a viewItem regex: ${entry.when}`);
      return new RegExp(match[1]);
    }

    function matching(command: string): string[] {
      const regex = menuRegex(command);
      return ALL_VALUES.filter((value) => regex.test(value));
    }

    test("contextValue carries -owned only for tunnels the extension owns", () => {
      const cases: Array<[TunnelTreeItem, string]> = [
        [new TunnelTreeItem("a", "id", "running", "local", false), "tunnel-running"],
        [new TunnelTreeItem("a", "id", "running", "local", true), "tunnel-running-owned"],
        [new TunnelTreeItem("a", "id", "running", "remote", false), "tunnel-running-remote"],
        [new TunnelTreeItem("a", "id", "running", "remote", true), "tunnel-running-remote-owned"],
        [new TunnelTreeItem("a", "id", "stopped", "local", true), "tunnel-stopped-owned"],
        [new TunnelTreeItem("a", "id", "stopped", "remote", false), "tunnel-stopped-remote"],
      ];
      for (const [item, expected] of cases) {
        assert.strictEqual(item.contextValue, expected);
      }
    });

    test("Stop is offered on ownership alone, whatever Cloudflare reports, and never for an unowned item", () => {
      assert.deepStrictEqual(matching("tunnelfy.stopTunnel"), [
        "tunnel-running-owned",
        "tunnel-running-remote-owned",
        "tunnel-stopped-owned",
        "tunnel-stopped-remote-owned",
      ]);
      assert.ok(
        ALL_VALUES.filter((v) => !v.endsWith("-owned")).every((v) => !menuRegex("tunnelfy.stopTunnel").test(v)),
        "Stop offered for a tunnel the extension does not own",
      );
    });

    test("Start is offered only for stopped items the extension does not own", () => {
      assert.deepStrictEqual(matching("tunnelfy.startTunnel"), ["tunnel-stopped", "tunnel-stopped-remote"]);
      // A just-started tunnel Cloudflare has not seen yet gets Stop, not Start
      assert.ok(menuRegex("tunnelfy.stopTunnel").test("tunnel-stopped-owned"));
      assert.ok(!menuRegex("tunnelfy.startTunnel").test("tunnel-stopped-owned"));
    });

    test("the other tunnel menus still match the items they matched before", () => {
      const withoutOwned = (values: string[]) => values.filter((v) => !v.endsWith("-owned"));
      const expectations: Record<string, string[]> = {
        "tunnelfy.copyToken": ["tunnel-running", "tunnel-running-remote", "tunnel-stopped", "tunnel-stopped-remote"],
        "tunnelfy.deleteTunnel": ["tunnel-stopped", "tunnel-stopped-remote"],
      };
      for (const [command, before] of Object.entries(expectations)) {
        const now = matching(command);
        assert.deepStrictEqual(withoutOwned(now), before, `${command} changed for unowned items`);
        // ...and the same items keep matching once they carry the ownership marker
        assert.deepStrictEqual(now.filter((v) => v.endsWith("-owned")), before.map((v) => `${v}-owned`), command);
      }
    });
  });
});
