import * as assert from "assert";
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import http = require("http");
import https = require("https");
import { QuickTunnelTreeDataProvider, QuickTunnelTreeItem } from "../../views/quickTunnelTreeView";
import {
  TunnelManager,
  TunnelEvent,
  TunnelEventType,
  CloudflaredNotFoundError,
  QuickTunnelConnection,
} from "../../services/cloudflared";
import { CloudflaredService } from "../../services/cloudflared/CloudflaredService";
import { CloudflareApiService } from "../../services/cloudflareApi";
import { ProfileManager } from "../../services/profileManager";
import { Logger, LogComponent } from "../../utils/logger";
import * as sinon from "sinon";
import { TunnelProcessRegistry } from "../../services/cloudflared/TunnelProcessRegistry";
import { Messages } from "../../utils/messages";
import { TestMemento } from "./testUtils";
import {
  createFakeKill,
  createFakeSpawn,
  FakeChild,
  FakeKill,
  FakeSpawn,
  tick,
} from "./fakeProcess";

// Helper function to wait between operations
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Helper function to retry on rate limit
async function retryOnRateLimit<T>(
  operation: () => Promise<T>,
  maxRetries = 3,
  delayMs = 1000,
): Promise<T> {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await operation();
    } catch (error) {
      if (i === maxRetries - 1) throw error;
      if (
        error instanceof Error &&
        (error.message.includes("rate limit") ||
          error.message.includes("too many requests"))
      ) {
        await wait(delayMs * Math.pow(2, i)); // Exponential backoff
        continue;
      }
      throw error;
    }
  }
  throw new Error("Max retries reached");
}

// Helper function to type check tunnel events
function isTunnelEvent(event: any): event is TunnelEvent {
  return (
    event &&
    typeof event === "object" &&
    "type" in event &&
    "tunnelId" in event &&
    typeof event.type === "string" &&
    typeof event.tunnelId === "string"
  );
}

suite("Quick Tunnels Test Suite", () => {
  let tunnelManager: TunnelManager;
  let eventEmitted: TunnelEvent | null = null;
  let sharedTunnel: { tunnelId: string; port: number; url?: string; tunnelUrl?: string } | null =
    null;

  const mockContext = {
    extensionPath: __dirname,
    subscriptions: [],
    workspaceState: {
      get: () => undefined,
      update: () => Promise.resolve(),
    },
    globalState: {
      get: () => undefined,
      update: () => Promise.resolve(),
    },
    extensionUri: vscode.Uri.file(__dirname),
    asAbsolutePath: (relativePath: string) =>
      path.join(__dirname, relativePath),
    storagePath: path.join(__dirname, "storage"),
    globalStoragePath: path.join(__dirname, "globalStorage"),
    logPath: path.join(__dirname, "logs"),
  } as unknown as vscode.ExtensionContext;

  const mockLogger: Logger = {
    info: (component: LogComponent, message: string) => {},
    error: (component: LogComponent, message: string) => {},
    debug: (component: LogComponent, message: string) => {},
    warn: (component: LogComponent, message: string) => {},
  } as unknown as Logger;

  const mockProfileManager: ProfileManager = {
    getActiveProfile: async () => "test-profile",
    getProfileAccountId: async () => "test-account",
    isActiveProfile: async (name: string) => name === "test-profile",
    listProfiles: () => ["test-profile"],
    getProfileApiKey: async () => "test-api-key",
    createProfile: async () => {},
    updateProfileApiKey: async () => {},
    setActiveProfile: async (name: string) => {},
    deleteProfile: async () => {},
  } as unknown as ProfileManager;

  // Set up mock API service with proper profile handling
  const mockApiService = {
    createTunnel: async () => {
      throw new Error("Should not be called for quick tunnels");
    },
    deleteTunnel: async () => {
      throw new Error("Should not be called for quick tunnels");
    },
    listTunnels: async () => [],
    getTunnelToken: async () => {
      throw new Error("Should not be called for quick tunnels");
    },
    getTunnelInfo: async () => {
      throw new Error("Should not be called for quick tunnels");
    },
    setApiKey: async () => {},
    listAccounts: async () => [
      {
        id: "test-account",
        name: "Test Account",
      },
    ],
  } as unknown as CloudflareApiService;

  // For the opt-in tests that really start cloudflared: the shipped lookup, which downloads nothing
  const locate = async (): Promise<string> => {
    const service = new CloudflaredService({ storageDir: mockContext.globalStoragePath, logger: mockLogger });
    const found = await service.find();
    if (found.kind !== "found") {
      throw new CloudflaredNotFoundError();
    }
    return found.path;
  };

  setup(async function () {
    eventEmitted = null;
    tunnelManager = new TunnelManager(
      mockContext,
      mockLogger,
      mockApiService,
      mockProfileManager,
      undefined,
      { locate },
    );
    tunnelManager.onTunnelEvent((event) => {
      eventEmitted = event;
    });
  });

  teardown(async function () {
    this.timeout(10000);
    await tunnelManager.stopAllOwned();
  });

  // Also for a tunnel adopted from an earlier window, whose address nothing has been told about
  test("the row's tooltip shows the local address without its password (TUNNEL-101)", () => {
    for (const password of ["made-up-row", "made up row"]) {
      const address = `http://admin:${password}@localhost:8080`;
      const item = new QuickTunnelTreeItem("quick-8080-1", 8080, "running", address, "https://a.trycloudflare.com");

      const tooltip = (item.tooltip as vscode.MarkdownString).value;

      assert.ok(tooltip.includes("http://[redacted]@localhost:8080"), tooltip);
      assert.ok(!tooltip.includes(password) && !tooltip.includes("admin"), tooltip);
    }
  });

  test("the tooltip names no target for a stored address that is cut apart (TUNNEL-117)", () => {
    const stored = [
      "http://localhost:3000/pkg@1.0",
      "http://localhost:8080/?email=a@example.com",
      "http://localhost:8080/x@localhost:3000",
    ];
    const lines = stored.map((address) => {
      const item = new QuickTunnelTreeItem("quick-8080-1", 8080, "running", address, "https://a.trycloudflare.com");
      return (item.tooltip as vscode.MarkdownString).value.split("\n").find((line) => line.startsWith("**Local URL**"));
    });

    assert.deepStrictEqual(lines, stored.map(() => "**Local URL**: [http://[redacted]](http://[redacted])"));
  });

  // Group validation tests that don't need actual tunnel creation
  suite("Validation Tests", () => {
    test("should validate port numbers", async function () {
      this.timeout(3000); // Increase timeout
      // These tests don't create actual tunnels
      await assert.rejects(
        () => tunnelManager.createQuickTunnel(-1),
        /invalid port/i,
        "Should reject negative port numbers",
      );

      await assert.rejects(
        () => tunnelManager.createQuickTunnel(0),
        /invalid port/i,
        "Should reject port 0",
      );

      await assert.rejects(
        () => tunnelManager.createQuickTunnel(65536),
        /invalid port/i,
        "Should reject ports above 65535",
      );
    });
  });

  // Every behaviour of a quick-tunnel attempt, against a fake cloudflared: no real
  // process starts and nothing contacts Cloudflare (12.1, 12.2).
  suite("Attempt lifecycle with a fake cloudflared", () => {
    const URL_A = "https://alpha-bravo.trycloudflare.com";
    const URL_LATE = "https://late-arrival.trycloudflare.com";
    // What cloudflared 2026.12.2 logs, at information level, when a connection stands (logConnected
    // in connection/observer.go) and when one is given up (connection/control.go)
    const CONNECTED = "2026-12-28T10:00:00Z INF Registered tunnel connection connIndex=0 protocol=quic\n";
    const UNREGISTERED = "2026-12-28T10:00:00Z INF Unregistered tunnel connection connIndex=0\n";
    let spawn: FakeSpawn;
    let kill: FakeKill;
    let registry: TunnelProcessRegistry;
    let manager: TunnelManager;
    let events: TunnelEvent[];
    let infos: string[];
    let errors: unknown[];

    async function nextChild(index: number): Promise<FakeChild> {
      for (let i = 0; i < 500 && spawn.children.length <= index; i++) {
        await wait(10);
      }
      assert.ok(spawn.children[index], `child ${index} never spawned`);
      // Let the registry see the spawn event and record the child
      await wait(5);
      return spawn.children[index];
    }

    const SERVICE_URL = "https://api.trycloudflare.com";
    // What cloudflared 2026.12.2 writes to stderr before it exits with code 1 when its request
    // to the service fails (cmd/cloudflared/tunnel/quick_tunnel.go wraps the Go HTTP error)
    const failedRequest = (cause: string) =>
      `failed to request quick Tunnel: Post "${SERVICE_URL}/tunnel": ${cause}\n`;
    const NO_SUCH_HOST = failedRequest("dial tcp: lookup api.trycloudflare.com: no such host");

    /** cloudflared prints these chunks and exits; resolves to how the start ended */
    async function printAndExit(...chunks: string[]): Promise<{ outcome: string; child: FakeChild }> {
      const pending = manager.createQuickTunnel(8080).then(
        (result) => `announced ${result?.tunnelUrl}`,
        (error: Error) => error.message,
      );
      const child = await nextChild(0);
      for (const chunk of chunks) {
        child.write(chunk, "stderr");
        // A real process leaves time between its output and its exit
        await wait(5);
      }
      child.exit(1);
      return { outcome: await pending, child };
    }

    async function assertConnectionFailure({ outcome, child }: { outcome: string; child: FakeChild }) {
      assert.strictEqual(outcome, "Failed to connect to Cloudflare");
      assert.deepStrictEqual(errors, [Messages.QUICK_TUNNEL_CONNECTION_ERROR]);
      assert.deepStrictEqual(events.filter((e) => e.type === "start"), [], "start event fired");
      assert.ok(!infos.some((m) => m.includes(SERVICE_URL)), "service address shown as a tunnel");
      assert.deepStrictEqual(await manager.getQuickTunnels(), []);
      assert.deepStrictEqual(manager.listOwnedTunnels(), []);
      assert.strictEqual(child.exitCode, 1, "child still running");
    }

    /** The quick tunnels listed after a restart, for children whose earlier session left these logs */
    async function listAdopted(logs: Record<string, string>) {
      const startedAt = new Date(2026, 8, 24, 9, 0, 0).getTime();
      const records = Object.keys(logs).map((file, index) => {
        const tunnelId = file.split(".")[0];
        const target = `http://localhost:${tunnelId.split("-")[1]}`;
        return { tunnelId, pid: 700 + index, startedAt, kind: "quick", target };
      });
      const memento = new TestMemento();
      await memento.update("tunnelfy.ownedTunnels", records);
      const adoptingRegistry = new TunnelProcessRegistry({
        memento,
        logger: mockLogger,
        spawn: spawn.spawn,
        kill: kill.kill,
        probe: async () => ({ state: "alive", executable: "cloudflared", startTimeMs: startedAt }),
      });
      const adoptingManager = new TunnelManager(
        mockContext,
        mockLogger,
        mockApiService,
        mockProfileManager,
        adoptingRegistry,
      );
      const logDir = path.join(mockContext.globalStoragePath, "logs", "tunnels");
      const files = Object.keys(logs).map((file) => path.join(logDir, file));
      try {
        await Promise.all(Object.values(logs).map((text, i) => fs.promises.writeFile(files[i], text)));
        await adoptingManager.reconcileOwned();
        assert.strictEqual(adoptingManager.listOwnedTunnels("quick").length, records.length);
        const listed = await adoptingManager.getQuickTunnels();
        return listed.map((t) => [t.tunnelId, t.port, t.url, t.tunnelUrl]);
      } finally {
        await Promise.all(files.map((file) => fs.promises.rm(file, { force: true })));
        adoptingRegistry.dispose();
      }
    }

    async function startHealthy(
      port: number,
    ): Promise<{ tunnelId: string; child: FakeChild; connected: Promise<QuickTunnelConnection> }> {
      const index = spawn.children.length;
      const pending = manager.createQuickTunnel(port);
      const child = await nextChild(index);
      child.write(`INF |  ${URL_A}  |`, "stderr");
      const result = await pending;
      assert.ok(result);
      return { tunnelId: result.tunnelId, child, connected: result.connected };
    }

    setup(() => {
      spawn = createFakeSpawn();
      kill = createFakeKill(() => spawn.children);
      registry = new TunnelProcessRegistry({
        memento: new TestMemento(),
        logger: mockLogger,
        spawn: spawn.spawn,
        kill: kill.kill,
        probe: async () => ({ state: "dead" }),
      });
      // node stands in for cloudflared only for the `--version` check; spawn is faked
      sinon.stub(TunnelManager.prototype as any, "findCloudflaredPath").resolves(process.execPath);
      infos = [];
      errors = [];
      sinon.stub(Messages, "showInfo").callsFake(async (message: string) => {
        infos.push(message);
        return undefined;
      });
      sinon.stub(Messages, "showError").callsFake(async (message: unknown) => {
        errors.push(message);
        return undefined;
      });
      manager = new TunnelManager(
        mockContext,
        mockLogger,
        mockApiService,
        mockProfileManager,
        registry,
        { quickTunnelUrlTimeoutMs: 200 },
      );
      events = [];
      manager.onTunnelEvent((event) => events.push(event));
    });

    teardown(async function () {
      this.timeout(10000);
      kill.ignore.clear();
      await manager.stopAllOwned(500);
      sinon.restore();
      registry.dispose();
    });

    test("a found URL announces the tunnel once and lists it", async () => {
      const { tunnelId, child, connected } = await startHealthy(8080);
      assert.ok(tunnelId.startsWith("quick-8080-"));
      assert.deepStrictEqual(events.map((e) => e.type), ["start"]);
      child.write(CONNECTED, "stderr");
      await connected;
      await tick();
      // Saying so is the caller's part, which knows about the clipboard
      assert.deepStrictEqual(infos.filter((m) => m.includes(URL_A)), []);
      const listed = await manager.getQuickTunnels();
      assert.deepStrictEqual(listed.map((t) => [t.tunnelId, t.port, t.tunnelUrl]), [[tunnelId, 8080, URL_A]]);
    });

    test("starts cloudflared with self-update off (TUNNEL-104)", async () => {
      const { child } = await startHealthy(8080);
      assert.deepStrictEqual(child.args, ["tunnel", "--no-autoupdate", "--url", "http://localhost:8080"]);
    });

    test("a URL timeout stops the attempt's own child before the error reaches the caller (4.1)", async function () {
      this.timeout(10000);
      const pending = manager.createQuickTunnel(8080);
      const child = await nextChild(0);
      await assert.rejects(pending, /Timed out waiting for quick tunnel URL/);
      assert.deepStrictEqual(kill.calls, [{ pid: child.pid, signal: "SIGTERM" }]);
      assert.notStrictEqual(child.signalCode, null, "child still running");
      assert.deepStrictEqual(manager.listOwnedTunnels(), []);
      assert.ok(!events.some((e) => e.type === "start"), "failed attempt announced");
    });

    test("a URL after failure creates no record, no start event and no running message (4.2, 4.3)", async function () {
      this.timeout(15000);
      const setIntervalSpy = sinon.spy(global, "setInterval");
      const clearIntervalSpy = sinon.spy(global, "clearInterval");
      // The child ignores every signal, so it is still around to print a late URL
      kill.ignore.add("SIGTERM");
      kill.ignore.add("SIGKILL");
      const pending = manager.createQuickTunnel(8080);
      const child = await nextChild(0);
      await assert.rejects(pending, /Timed out/);

      child.write(`INF |  ${URL_LATE}  |`, "stderr");
      await wait(250);
      assert.ok(!events.some((e) => e.type === "start"), "late URL fired start");
      assert.ok(!infos.some((m) => m.includes(URL_LATE)), "late URL announced");
      assert.deepStrictEqual(await manager.getQuickTunnels(), [], "late URL listed");

      const pollIntervals = setIntervalSpy.getCalls().filter((call) => call.args[1] === 100);
      assert.strictEqual(pollIntervals.length, 1, "URL poll not started exactly once");
      const cleared = clearIntervalSpy.getCalls().map((call) => call.args[0]);
      assert.ok(cleared.includes(pollIntervals[0].returnValue), "URL poll interval not cleared on settle");
    });

    test("an exit before the URL rejects with the specific error, after the child is gone", async () => {
      const pending = manager.createQuickTunnel(8080);
      const child = await nextChild(0);
      child.write("ERR 429 Too Many Requests", "stderr");
      child.exit(1);
      await assert.rejects(pending, /Rate limit exceeded/);
      assert.deepStrictEqual(errors, [Messages.QUICK_TUNNEL_RATE_LIMIT]);
      assert.deepStrictEqual(manager.listOwnedTunnels(), []);
      assert.strictEqual(kill.calls.length, 0, "an exited child was signalled");
    });

    test("a spawn error rejects and leaves nothing owned (8.1)", async () => {
      spawn.queue.push("error");
      await assert.rejects(manager.createQuickTunnel(8080), /ENOENT/);
      assert.deepStrictEqual(manager.listOwnedTunnels(), []);
      assert.strictEqual(kill.calls.length, 0);
    });

    test("a failed attempt leaves a healthy tunnel on the same port alone (5.1)", async function () {
      this.timeout(10000);
      const healthy = await startHealthy(8080);
      const pending = manager.createQuickTunnel(8080);
      const failing = await nextChild(1);
      await assert.rejects(pending, /Timed out/);

      assert.deepStrictEqual(kill.calls.map((c) => c.pid), [failing.pid], "a pid other than the attempt's was signalled");
      assert.strictEqual(healthy.child.signalCode, null);
      assert.deepStrictEqual(manager.listOwnedTunnels().map((r) => r.tunnelId), [healthy.tunnelId]);
      assert.deepStrictEqual((await manager.getQuickTunnels()).map((t) => t.tunnelId), [healthy.tunnelId]);
    });

    // A spawn that fails leaves no process, so no registry event ends the wait for it
    for (const behaviour of ["error", "throw"] as const) {
      test(`a start that fails (spawn ${behaviour}) leaves no wait for its connection (TUNNEL-101)`, async () => {
        spawn.queue.push(behaviour);

        await assert.rejects(manager.createQuickTunnel(8080));

        assert.strictEqual((manager as any).connectionWaits.size, 0);
      });
    }

    test("two quick tunnels on one port are stopped independently by id (5.2)", async () => {
      const first = await startHealthy(8080);
      const second = await startHealthy(8080);
      assert.notStrictEqual(first.tunnelId, second.tunnelId);

      const result = await manager.stopQuickTunnel(first.tunnelId);
      assert.strictEqual(result.outcome, "stopped");
      assert.deepStrictEqual(kill.calls.map((c) => c.pid), [first.child.pid]);
      assert.deepStrictEqual((await manager.getQuickTunnels()).map((t) => t.tunnelId), [second.tunnelId]);
      assert.deepStrictEqual(await manager.stopQuickTunnel("quick-8080-0"), {
        tunnelId: "quick-8080-0",
        outcome: "not-owned",
      });
    });

    test("two attempts on one port in the same millisecond get distinct ids", async function () {
      this.timeout(10000);
      sinon.stub(Date, "now").returns(1790000000000);
      const healthy = await startHealthy(8080);
      const pending = manager.createQuickTunnel(8080);
      const failing = await nextChild(1);
      await assert.rejects(pending, /Timed out/);
      const ids = manager.listOwnedTunnels().map((r) => r.tunnelId);
      assert.deepStrictEqual(ids, [healthy.tunnelId], "the failed attempt's cleanup reached the healthy tunnel");
      assert.deepStrictEqual(kill.calls.map((c) => c.pid), [failing.pid]);
    });

    test("a quick tunnel that exits in the same tick as its URL is not announced", async () => {
      const pending = manager.createQuickTunnel(8080);
      const child = await nextChild(0);
      child.write(`INF |  ${URL_A}  |`, "stderr");
      child.exit(1);
      await assert.rejects(pending, /exited right after reporting its URL/);
      assert.ok(!events.some((e) => e.type === "start"), "dead tunnel announced");
      assert.ok(!infos.some((m) => m.includes(URL_A)), "dead tunnel shown as running");
      assert.deepStrictEqual(await manager.getQuickTunnels(), []);
    });

    test("an adopted quick tunnel is listed with the URL from an earlier session's log", async () => {
      // The URL is only in a rotated file; the second tunnel's log has none
      const listed = await listAdopted({
        "quick-7070-1.2.log": "INF |  https://from-last-session.trycloudflare.com  |\n",
        "quick-7171-2.log": "INF starting\n",
      });
      assert.deepStrictEqual(listed, [
        ["quick-7070-1", 7070, "http://localhost:7070", "https://from-last-session.trycloudflare.com"],
      ]);
    });

    test("an adopted quick tunnel whose log holds only the service address is not listed (TUNNEL-107)", async () => {
      assert.deepStrictEqual(await listAdopted({ "quick-7272-3.log": NO_SUCH_HOST }), []);
    });

    test("an adopted quick tunnel is listed with the real address that follows the service address (TUNNEL-107)", async () => {
      const listed = await listAdopted({ "quick-7373-4.log": `${NO_SUCH_HOST}INF |  ${URL_A}  |\n` });
      assert.deepStrictEqual(listed, [["quick-7373-4", 7373, "http://localhost:7373", URL_A]]);
    });

    test("a failed request is a connection failure, not a tunnel at the service address (TUNNEL-107)", async () => {
      await assertConnectionFailure(await printAndExit(NO_SUCH_HOST));
    });

    test("the same when the line arrives split in the middle of the address (TUNNEL-107)", async () => {
      const at = NO_SUCH_HOST.indexOf("api.trycloudflare.com") + "api.try".length;
      await assertConnectionFailure(await printAndExit(NO_SUCH_HOST.slice(0, at), NO_SUCH_HOST.slice(at)));
    });

    for (const [name, cause] of [
      ["a timeout", "dial tcp 104.16.230.132:443: i/o timeout"],
      ["a certificate error", "tls: failed to verify certificate: x509: certificate signed by unknown authority"],
    ]) {
      test(`a request that fails with ${name} shows the connection failure (TUNNEL-107)`, async () => {
        await assertConnectionFailure(await printAndExit(failedRequest(cause)));
      });
    }

    test("a request that hangs until cloudflared gives up shows the connection failure", async () => {
      // cloudflared gives its request 15 seconds (httpTimeout in quick_tunnel.go), and counts
      // from a little later than Tunnelfy does
      const shipped = new TunnelManager(mockContext, mockLogger, mockApiService, mockProfileManager, registry);
      const clock = sinon.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      });
      try {
        const pending = shipped.createQuickTunnel(8080).then(
          () => "announced",
          (error: Error) => error.message,
        );
        for (let i = 0; i < 100 && shipped.listOwnedTunnels().length === 0; i++) {
          await tick();
        }
        await tick();
        clock.tick(16_000);
        spawn.children[0].write(failedRequest("context deadline exceeded"), "stderr");
        spawn.children[0].exit(1);

        assert.strictEqual(await pending, "Failed to connect to Cloudflare");
      } finally {
        clock.restore();
        shipped.dispose();
      }
      assert.deepStrictEqual(errors, [Messages.QUICK_TUNNEL_CONNECTION_ERROR]);
    });

    test("a failed request that was rate limited keeps the rate limit message (TUNNEL-107)", async () => {
      const { outcome } = await printAndExit(failedRequest("429 Too Many Requests"));
      assert.strictEqual(outcome, "Rate limit exceeded for quick tunnels");
      assert.deepStrictEqual(errors, [Messages.QUICK_TUNNEL_RATE_LIMIT]);
    });

    test("a real address after the service address is the one announced (TUNNEL-107)", async () => {
      const pending = manager.createQuickTunnel(8080);
      const child = await nextChild(0);
      child.write(`INF Requesting ${SERVICE_URL}/tunnel\nINF |  ${URL_A}  |\n`, "stderr");
      assert.strictEqual((await pending)?.tunnelUrl, URL_A);
      assert.deepStrictEqual((await manager.getQuickTunnels()).map((t) => t.tunnelUrl), [URL_A]);
    });

    test("an address whose name only begins with api is a tunnel address (TUNNEL-107)", async () => {
      const address = "https://api-something.trycloudflare.com";
      const pending = manager.createQuickTunnel(8080);
      const child = await nextChild(0);
      child.write(`INF |  ${address}  |\n`, "stderr");
      assert.strictEqual((await pending)?.tunnelUrl, address);
    });

    suite("the wait for the connection (TUNNEL-101)", () => {
      /** How the wait has ended so far */
      function watch(connected: Promise<QuickTunnelConnection>): () => Promise<string> {
        let ended = "waiting";
        void connected.then((how) => {
          ended = how;
        });
        return async () => {
          await tick();
          return ended;
        };
      }

      test("the caller has the address at once, and the wait ends with the connection", async () => {
        const { child, connected, tunnelId } = await startHealthy(8080);
        const state = watch(connected);

        assert.strictEqual(await state(), "waiting");
        assert.deepStrictEqual((await manager.getQuickTunnels()).map((t) => t.tunnelId), [tunnelId]);
        child.write(CONNECTED, "stderr");

        assert.strictEqual(await state(), "connected");
      });

      test("the line counts when it arrived before the address was read", async () => {
        const pending = manager.createQuickTunnel(8080);
        const child = await nextChild(0);
        child.write(CONNECTED, "stderr");
        child.write(`INF |  ${URL_A}  |\n`, "stderr");

        const result = await pending;

        assert.strictEqual(await watch(result!.connected)(), "connected");
      });

      test("the line counts when it arrives in two pieces, cut anywhere", async () => {
        const { child, connected } = await startHealthy(8080);
        const other = await startHealthy(8080);
        const states = [watch(connected), watch(other.connected)];

        // A piece of the other stream arrives in between
        child.write(CONNECTED.slice(0, CONNECTED.indexOf("tunnel")), "stderr");
        child.write("INF something else\n", "stdout");
        child.write(CONNECTED.slice(CONNECTED.indexOf("tunnel")), "stderr");
        for (const character of CONNECTED) {
          other.child.write(character, "stdout");
        }

        for (const state of states) {
          assert.strictEqual(await state(), "connected");
        }
      });

      test("a connection that is given up is not one that stands", async () => {
        const { child, connected } = await startHealthy(8080);
        const state = watch(connected);

        child.write(UNREGISTERED, "stderr");
        child.write(UNREGISTERED.slice(0, UNREGISTERED.indexOf("registered")), "stderr");
        child.write(UNREGISTERED.slice(UNREGISTERED.indexOf("registered")), "stderr");

        assert.strictEqual(await state(), "waiting");
      });

      test("the wait ends after 30 seconds, and a later connection does not change that", async () => {
        const shipped = new TunnelManager(mockContext, mockLogger, mockApiService, mockProfileManager, registry);
        const clock = sinon.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
        });
        try {
          const pending = shipped.createQuickTunnel(8080);
          for (let i = 0; i < 100 && shipped.listOwnedTunnels().length === 0; i++) {
            await tick();
          }
          await tick();
          const child = spawn.children[0];
          child.write(`INF |  ${URL_A}  |\n`, "stderr");
          const state = watch((await pending)!.connected);

          clock.tick(29_999);
          assert.strictEqual(await state(), "waiting");
          clock.tick(1);
          assert.strictEqual(await state(), "timeout");
          child.write(CONNECTED, "stderr");
          assert.strictEqual(await state(), "timeout");
        } finally {
          clock.restore();
          await shipped.stopAllOwned(500);
          shipped.dispose();
        }
      });

      for (const [how, stop] of [
        ["by the user", (tunnelId: string) => manager.stopQuickTunnel(tunnelId)],
        ["with every other tunnel", () => manager.stopAllOwned(500)],
      ] as const) {
        test(`a tunnel stopped ${how} while waiting ends the wait as stopped`, async () => {
          const { child, connected, tunnelId } = await startHealthy(8080);
          const state = watch(connected);

          await stop(tunnelId);
          child.write(CONNECTED, "stderr");

          assert.strictEqual(await state(), "stopped");
          assert.strictEqual(manager.quickTunnelState(tunnelId), "stopped");
        });

        test(`a tunnel stopped ${how} after it connected counts as stopped, not as exited`, async () => {
          const { child, connected, tunnelId } = await startHealthy(8080);
          child.write(CONNECTED, "stderr");
          await connected;
          assert.strictEqual(manager.quickTunnelState(tunnelId), "running");

          const stopping = stop(tunnelId);

          // Already while the process is being ended
          assert.strictEqual(manager.quickTunnelState(tunnelId), "stopped");
          await stopping;
          assert.strictEqual(manager.quickTunnelState(tunnelId), "stopped");
        });
      }

      test("a tunnel whose cloudflared exits while waiting ends the wait as exited", async () => {
        const { child, connected, tunnelId } = await startHealthy(8080);
        const state = watch(connected);

        child.exit(0);
        child.write(CONNECTED, "stderr");

        assert.strictEqual(await state(), "exited");
        assert.strictEqual(manager.quickTunnelState(tunnelId), "exited");
      });

      test("disposing the manager ends the wait as stopped and clears its timer", async () => {
        const setTimeoutSpy = sinon.spy(global, "setTimeout");
        const clearTimeoutSpy = sinon.spy(global, "clearTimeout");
        const { child, connected, tunnelId } = await startHealthy(8080);
        const state = watch(connected);
        const limits = setTimeoutSpy.getCalls().filter((call) => call.args[1] === 30000);
        assert.strictEqual(limits.length, 1, "the wait was not limited exactly once");

        manager.dispose();
        child.write(CONNECTED, "stderr");

        assert.strictEqual(await state(), "stopped");
        assert.strictEqual(manager.quickTunnelState(tunnelId), "stopped");
        assert.ok(clearTimeoutSpy.getCalls().some((call) => call.args[0] === limits[0].returnValue));
      });

      test("no request is made to the address", async () => {
        const requests = [
          sinon.spy(globalThis, "fetch"),
          sinon.spy(https, "request"),
          sinon.spy(https, "get"),
          sinon.spy(http, "request"),
          sinon.spy(http, "get"),
        ];
        const { child, connected } = await startHealthy(8080);

        child.write(CONNECTED, "stderr");
        await connected;

        assert.deepStrictEqual(requests.map((spy) => spy.callCount), [0, 0, 0, 0, 0]);
      });

      test("the view hands on what the manager made of the tunnel", async () => {
        sinon.stub(vscode.window, "createTreeView").returns({ dispose: () => undefined } as never);
        const view = new QuickTunnelTreeDataProvider(manager);
        try {
          const pending = view.addQuickTunnel(8080, "web");
          const child = await nextChild(0);
          child.write(`INF |  ${URL_A}  |\n`, "stderr");

          const result = await pending;

          assert.strictEqual(result?.tunnelUrl, URL_A);
          assert.strictEqual(result?.name, "web");
          child.write(CONNECTED, "stderr");
          assert.strictEqual(await result?.connected, "connected");
        } finally {
          view.dispose();
        }
      });
    });

    test("a quick tunnel that exits on its own fires stop and leaves the list (6.1)", async () => {
      const { tunnelId, child } = await startHealthy(8080);
      child.exit(0);
      assert.ok(events.some((e) => e.type === "stop" && e.tunnelId === tunnelId), "no stop event");
      assert.deepStrictEqual(await manager.getQuickTunnels(), []);
      assert.deepStrictEqual(manager.listOwnedTunnels(), []);
    });
  });

  // Group tunnel operation tests.
  // These open real public quick tunnels against Cloudflare, so they only run
  // when TUNNELFY_NETWORK_TESTS=1 is set; CI leaves it unset.
  suite("Tunnel Operations", () => {
    setup(async function () {
      if (process.env.TUNNELFY_NETWORK_TESTS !== "1") {
        this.skip();
      }
      this.timeout(60000); // Increase timeout
      // Ensure cleanup before each test
      await tunnelManager.stopAllOwned();
      await wait(5000); // Wait longer for cleanup

      // Create a shared tunnel for tests that need it
      if (!sharedTunnel) {
        const port = 8080;
        let attempts = 0;
        const maxAttempts = 3;

        while (attempts < maxAttempts) {
          try {
            const result = await retryOnRateLimit(
              async () => {
                const tunnel = await tunnelManager.createQuickTunnel(port);
                await wait(2000); // Wait longer for tunnel to be fully established
                return tunnel;
              },
              5,
              10000,
            ); // More retries, longer delay
            if (!result) {
              throw new Error("Quick tunnel was not created");
            }
            sharedTunnel = { port, ...result };
            await wait(5000); // Additional wait after creation
            break;
          } catch (error: unknown) {
            attempts++;
            console.error(
              `Failed to create shared tunnel (attempt ${attempts}/${maxAttempts}):`,
              error,
            );
            if (attempts === maxAttempts) {
              if (
                error instanceof Error &&
                error.message.includes("rate limit")
              ) {
                this.skip(); // Skip test if we hit rate limit after all retries
              } else {
                throw error;
              }
            }
            await wait(10000); // Wait longer between attempts
          }
        }
      }
    });

    test("should create and verify quick tunnel", async function () {
      this.timeout(20000); // Increase timeout
      if (!sharedTunnel) {
        this.skip(); // Skip if we couldn't create the shared tunnel
      }

      // Reset event tracking
      eventEmitted = null;

      // Create a new tunnel for this test
      const port = 8083;
      const tunnel = await tunnelManager.createQuickTunnel(port);

      // Wait for event with timeout
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error("Timeout waiting for tunnel event"));
        }, 3000);

        const checkEvent = setInterval(() => {
          if (!eventEmitted) return;
          const event = eventEmitted as TunnelEvent;
          if (
            event.type === "start" &&
            event.tunnelId.startsWith(`quick-${port}-`)
          ) {
            clearTimeout(timeout);
            clearInterval(checkEvent);
            resolve();
          }
        }, 100);
      });

      // Verify tunnel properties
      assert.ok(tunnel, "Tunnel should be created");
      assert.strictEqual(typeof tunnel.url, "string");
      assert.strictEqual(tunnel.url, `http://localhost:${port}`);
      assert.ok(tunnel.tunnelUrl?.startsWith("https://"));
      assert.ok(tunnel.tunnelUrl?.endsWith(".trycloudflare.com"));

      // Verify event was emitted
      assert.ok(eventEmitted, "Event should be emitted");
      const event = eventEmitted as TunnelEvent;
      assert.strictEqual(event.type, "start", "Event should be start");
      assert.ok(
        event.tunnelId.startsWith(`quick-${port}-`),
        "Event should reference correct tunnel",
      );

      // Cleanup
      await tunnelManager.stopQuickTunnel(tunnel.tunnelId);
      await wait(1000);
    });
  });

  // Cleanup tests

  suiteTeardown(async () => {
    // Ensure cleanup
    if (sharedTunnel) {
      await tunnelManager.stopQuickTunnel(sharedTunnel.tunnelId);
      sharedTunnel = null;
    }
    await tunnelManager.stopAllOwned();
  });
});
