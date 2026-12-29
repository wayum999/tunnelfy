import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import * as sinon from "sinon";
import {
  waitForExtensionActivation,
  assertCommandAvailable,
  clearWorkspace,
  TestExtensionContext,
} from "./testUtils";
import { ProfileManager } from "../../services/profileManager";
import {
  activate,
  deactivate,
  startReconcile,
  stopOwnedTunnels,
  DEACTIVATE_STOP_TIMEOUT_MS,
} from "../../extension";
import { Logger } from "../../utils/logger";
import { createRecordingLogger, tick } from "./fakeProcess";
import { resetWalkthroughProgress } from "../../services/walkthroughProgress";
import { TunnelManager } from "../../services/cloudflared";
import { TunnelTreeDataProvider } from "../../views/tunnelTreeView";

// Helper function to wait between operations
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

suite("Tunnelfy Extension Test Suite", () => {
  let profileManager: ProfileManager;
  let mockContext: vscode.ExtensionContext;

  // Create mock profile manager
  const createMockProfileManager = (
    context: vscode.ExtensionContext,
  ): ProfileManager => {
    const profiles = new Map<
      string,
      { name: string; apiKey: string; accountId: string }
    >();
    let activeProfile: string | null = null;

    return {
      createProfile: async (
        name: string,
        apiKey: string,
        accountId: string,
      ): Promise<void> => {
        if (!name || !name.trim()) {
          throw new Error("Profile name cannot be empty");
        }
        if (!apiKey || !apiKey.trim()) {
          throw new Error("API key cannot be empty");
        }
        if (!accountId || !accountId.trim()) {
          throw new Error("Account ID cannot be empty");
        }
        if (profiles.has(name)) {
          throw new Error(`Profile '${name}' already exists`);
        }
        profiles.set(name, { name, apiKey, accountId });
        if (!activeProfile) {
          activeProfile = name;
        }
      },

      getActiveProfile: async (): Promise<string | null> => {
        return activeProfile;
      },

      getProfileApiKey: async (name: string): Promise<string | null> => {
        return profiles.get(name)?.apiKey || null;
      },

      getProfileAccountId: async (name: string): Promise<string | null> => {
        return profiles.get(name)?.accountId || null;
      },

      setActiveProfile: async (name: string): Promise<void> => {
        if (!profiles.has(name)) {
          throw new Error(`Profile '${name}' does not exist`);
        }
        activeProfile = name;
      },

      deleteProfile: async (name: string): Promise<void> => {
        if (!profiles.has(name)) {
          throw new Error(`Profile '${name}' does not exist`);
        }
        profiles.delete(name);
        if (activeProfile === name) {
          activeProfile = null;
        }
      },

      listProfiles: (): string[] => {
        return Array.from(profiles.keys());
      },

      updateProfileApiKey: async (
        name: string,
        apiKey: string,
      ): Promise<void> => {
        const profile = profiles.get(name);
        if (!profile) {
          throw new Error(`Profile '${name}' does not exist`);
        }
        if (!apiKey || !apiKey.trim()) {
          throw new Error("API key cannot be empty");
        }
        profiles.set(name, { ...profile, apiKey });
      },
    } as ProfileManager;
  };

  suiteSetup(async () => {
    await clearWorkspace();

    // Create mock extension context
    mockContext = {
      subscriptions: [],
      extensionPath: __dirname,
      globalStoragePath: __dirname,
      storagePath: __dirname,
      logPath: __dirname,
      asAbsolutePath: (path: string) => path,
      workspaceState: {
        get: () => undefined,
        update: () => Promise.resolve(),
      },
      globalState: {
        get: (key: string) => {
          if (key === "cloudflare.profiles") return {};
          if (key === "cloudflare.activeProfile") return null;
          return undefined;
        },
        update: () => Promise.resolve(),
      },
      extensionUri: vscode.Uri.file(__dirname),
      environmentVariableCollection: undefined,
      extensionMode: vscode.ExtensionMode.Test,
      storageUri: vscode.Uri.file(__dirname),
      globalStorageUri: vscode.Uri.file(__dirname),
      logUri: vscode.Uri.file(__dirname),
      secrets: {
        get: () => Promise.resolve(""),
        store: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      },
      extension: {
        id: "test",
        extensionUri: vscode.Uri.file(__dirname),
        extensionPath: __dirname,
        isActive: true,
        packageJSON: {},
        exports: undefined,
        activate: () => Promise.resolve(),
        extensionKind: vscode.ExtensionKind.Workspace,
      },
      languageModelAccessInformation: undefined,
    } as unknown as vscode.ExtensionContext;

    profileManager = createMockProfileManager(mockContext);
    vscode.window.showInformationMessage("Starting tests...");
  });

  test("Extension should be present", async () => {
    const extension = await waitForExtensionActivation();
    assert.ok(extension, "Extension should be available");
  });

  test("All commands should be registered", async function () {
    this.timeout(20000); // Increase timeout to 20 seconds

    // Wait for extension activation first
    console.log("Waiting for extension activation...");
    const extension = await waitForExtensionActivation();
    assert.ok(extension, "Extension should be available");
    await wait(2000); // Give it time to register commands

    // List of expected commands
    const expectedCommands = [
      "tunnelfy.copyToken",
      "tunnelfy.createTunnel",
      "tunnelfy.deleteTunnel",
      "tunnelfy.startTunnel",
      "tunnelfy.stopTunnel",
      "tunnelfy.refreshTunnels",
      "tunnelfy.createProfile",
      "tunnelfy.changeApiKey",
      "tunnelfy.deleteProfile",
      "tunnelfy.setActiveProfile",
      "tunnelfy.createQuickTunnel",
      "tunnelfy.stopQuickTunnel",
      "tunnelfy.copyQuickTunnelUrl",
      "tunnelfy.openQuickTunnel",
      "tunnelfy.showQuickTunnelQr",
      "tunnelfy.refreshProfiles",
      "tunnelfy.refreshQuickTunnels",
      "tunnelfy.openWalkthrough",
    ];

    // Wait for commands to be registered
    let attempts = 0;
    const maxAttempts = 15;
    let allCommandsFound = false;
    let lastMissingCommands: string[] = [];

    while (attempts < maxAttempts && !allCommandsFound) {
      const commands = await vscode.commands.getCommands();
      console.log(`Attempt ${attempts + 1}: Checking commands...`);

      // Check if all expected commands are registered
      lastMissingCommands = expectedCommands.filter(
        (cmd) => !commands.includes(cmd),
      );
      allCommandsFound = lastMissingCommands.length === 0;

      if (!allCommandsFound) {
        console.log(`Missing commands: ${lastMissingCommands.join(", ")}`);
        await wait(1000);
        attempts++;
      } else {
        console.log("All commands found!");
      }
    }

    // If we still haven't found all commands, log the final state
    if (!allCommandsFound) {
      const commands = await vscode.commands.getCommands();
      console.log(
        "Final command list:",
        commands.filter((cmd) => cmd.startsWith("tunnelfy.")),
      );
      console.log("Missing commands:", lastMissingCommands);
    }

    // Get final list of commands
    const commands = await vscode.commands.getCommands();

    // Verify each command
    for (const cmd of expectedCommands) {
      assert.ok(commands.includes(cmd), `Command ${cmd} should be registered`);
    }
  });

  test("Profile management with API keys", async () => {
    // Create a test profile
    const testProfileName = "test-profile";
    const testApiKey = "test-api-key";
    const testAccountId = "test-account-id";

    await profileManager.createProfile(
      testProfileName,
      testApiKey,
      testAccountId,
    );

    // Verify profile was created
    const profiles = profileManager.listProfiles();
    assert.ok(profiles.includes(testProfileName), "Profile should be created");

    // Verify API key is stored securely
    const storedApiKey = await profileManager.getProfileApiKey(testProfileName);
    assert.strictEqual(
      storedApiKey,
      testApiKey,
      "API key should be stored correctly",
    );

    // Set active profile
    await profileManager.setActiveProfile(testProfileName);
    const activeProfile = await profileManager.getActiveProfile();
    assert.strictEqual(
      activeProfile,
      testProfileName,
      "Profile should be active",
    );

    // Delete the profile
    await profileManager.deleteProfile(testProfileName);
    const updatedProfiles = profileManager.listProfiles();
    assert.ok(
      !updatedProfiles.includes(testProfileName),
      "Profile should be deleted",
    );

    // Verify API key was deleted
    const deletedApiKey =
      await profileManager.getProfileApiKey(testProfileName);
    assert.strictEqual(deletedApiKey, null, "API key should be deleted");
  });

  test("Profile creation validation", async () => {
    // Test invalid profile name
    await assert.rejects(
      async () =>
        await profileManager.createProfile(
          "",
          "test-api-key",
          "test-account-id",
        ),
      /Profile name cannot be empty/,
      "Should reject empty profile name",
    );

    // Test invalid API key
    await assert.rejects(
      async () =>
        await profileManager.createProfile(
          "test-profile",
          "",
          "test-account-id",
        ),
      /API key cannot be empty/,
      "Should reject empty API key",
    );

    // Test duplicate profile name
    const testProfileName = "test-profile-2";
    await profileManager.createProfile(
      testProfileName,
      "test-api-key",
      "test-account-id",
    );
    await assert.rejects(
      async () =>
        await profileManager.createProfile(
          testProfileName,
          "another-api-key",
          "test-account-id",
        ),
      /Profile.*already exists/,
      "Should reject duplicate profile name",
    );

    // Clean up
    await profileManager.deleteProfile(testProfileName);
  });

  test("deactivate returns a Promise (7.1)", async () => {
    const result = deactivate();
    assert.ok(result instanceof Promise, "deactivate must return a Promise VS Code can await");
    await result;
  });

  test("stopOwnedTunnels asks for every owned tunnel to stop within the deactivation bound (7.1, 7.2)", async () => {
    const calls: number[] = [];
    await stopOwnedTunnels({
      stopAllOwned: async (timeoutMs?: number) => {
        calls.push(timeoutMs ?? -1);
        return [];
      },
    });
    assert.deepStrictEqual(calls, [DEACTIVATE_STOP_TIMEOUT_MS]);
    assert.ok(DEACTIVATE_STOP_TIMEOUT_MS <= 3000, "deactivation bound above 3 s");
  });

  test("stopOwnedTunnels resolves at the bound even if the stop never settles", async () => {
    const started = Date.now();
    await stopOwnedTunnels({ stopAllOwned: () => new Promise(() => {}) }, 100);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `deactivate waited ${elapsed} ms`);
    // A rejecting stop is swallowed, not thrown at VS Code
    await stopOwnedTunnels({ stopAllOwned: () => Promise.reject(new Error("boom")) }, 100);
    await stopOwnedTunnels(undefined);
  });

  test("stopOwnedTunnels logs a warning when the deactivation backstop fires, and only then", async () => {
    const { logger, lines } = createRecordingLogger();
    await stopOwnedTunnels({ stopAllOwned: () => new Promise(() => {}) }, 50, logger as Logger);
    const backstop = lines.filter((l) => l.level === "warn" && l.message.includes("did not settle within 300 ms"));
    assert.strictEqual(backstop.length, 1, `lines: ${JSON.stringify(lines)}`);

    lines.length = 0;
    await stopOwnedTunnels({ stopAllOwned: async () => [] }, 50, logger as Logger);
    assert.deepStrictEqual(lines, [], "warned although every stop settled");
  });

  test("activation starts reconcile without awaiting it, and logs its failure (2.1)", async () => {
    const { logger, lines } = createRecordingLogger();
    let resolveReconcile!: () => void;
    const pending = new Promise<void>((resolve) => { resolveReconcile = resolve; });
    const returned = startReconcile({ reconcileOwned: () => pending }, logger as Logger);
    assert.strictEqual(returned, undefined, "startReconcile must not hand back something to await");
    resolveReconcile();

    startReconcile({ reconcileOwned: () => Promise.reject(new Error("probe failed")) }, logger as Logger);
    await wait(10);
    assert.ok(lines.some((l) => l.level === "warn" && l.message.includes("probe failed")));
  });

  suiteTeardown(() => {
    vscode.window.showInformationMessage("Extension tests complete!");
  });
});

suite("Get Started: the stored profile and the link", () => {
  let sandbox: sinon.SinonSandbox;
  let context: TestExtensionContext | undefined;
  let folder: string | undefined;

  setup(() => {
    sandbox = sinon.createSandbox();
    resetWalkthroughProgress();
  });

  teardown(async () => {
    if (context) {
      // The shared logger's output channel outlives this activation
      const logger = Logger.getInstance() as unknown as { outputChannel: unknown; fileStream: fs.WriteStream | null };
      context.subscriptions.filter((item) => item !== logger.outputChannel).forEach((item) => item.dispose());
      context = undefined;
      await deactivate();
      // Its log file does not: it is opened late, and must be closed before its folder is removed
      const stream = logger.fileStream;
      logger.fileStream = null;
      if (stream && !stream.closed) {
        await new Promise((resolve) => {
          stream.once("close", resolve);
          stream.end();
        });
      }
    }
    if (folder) {
      fs.rmSync(folder, { recursive: true, force: true });
      folder = undefined;
    }
    sandbox.restore();
    resetWalkthroughProgress();
  });

  /** Activates with stand-ins for what the running extension already holds */
  const activateWith = async (profiles: Record<string, { name: string }>) => {
    const nothing = () => ({ dispose: () => undefined, show: () => undefined });
    const handlers = new Map<string, () => Promise<void>>();
    sandbox.stub(vscode.window, "registerTreeDataProvider").callsFake(nothing as never);
    sandbox.stub(vscode.window, "createTreeView").callsFake(nothing as never);
    sandbox.stub(vscode.window, "createStatusBarItem").callsFake(nothing as never);
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<void>) => {
      handlers.set(id, handler);
      return nothing();
    }) as never);
    const execute = sandbox.stub(vscode.commands, "executeCommand").resolves(undefined);

    context = new TestExtensionContext();
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-walkthrough-"));
    context.extensionPath = folder;
    context.globalStorageUri = vscode.Uri.file(context.extensionPath);
    await context.globalState.update("cloudflare.profiles", profiles);
    const readSecret = sandbox.spy(context.secrets, "get");
    const store = sandbox.spy(context.globalState, "update");
    const listTunnels = sandbox.stub(TunnelManager.prototype, "listTunnels").resolves([]);
    const refreshList = sandbox.stub(TunnelTreeDataProvider.prototype, "refresh");
    await activate(context);
    await tick();

    const walkthroughCalls = () =>
      execute.args.filter((args) => /walkthrough/i.test(`${args[0]} ${String(args[1])}`));
    return { handlers, execute, walkthroughCalls, readSecret, store, listTunnels, refreshList };
  };

  test("a stored profile is a result of step 3 from the start, and the link reads no secret", async () => {
    const { handlers, execute, walkthroughCalls, readSecret, store, listTunnels, refreshList } = await activateWith({
      made: { name: "made" },
    });
    const done = ["setContext", "tunnelfy.walkthrough.done.profile", true];
    assert.deepStrictEqual(walkthroughCalls(), [done]);
    // Activation reads the audit log of token copies, which holds neither a token nor a key
    const keys = readSecret.args.map(([key]) => key);
    assert.ok(!keys.some((key) => /^cloudflare\.(apikey|account)\./.test(key)), `read ${keys}`);
    assert.ok(!store.args.some(([key]) => /walkthrough/i.test(key)), `stored ${store.args.map(([key]) => key)}`);
    readSecret.resetHistory();
    store.resetHistory();
    execute.resetHistory();

    await handlers.get("tunnelfy.openWalkthrough")!();

    // Every command it runs: none of them loads the tunnel list
    assert.deepStrictEqual(execute.args, [
      ["workbench.action.openWalkthrough", "test-extension#getStarted", false],
      ["setContext", "tunnelfy.walkthrough.shown.profile", true],
    ]);
    assert.strictEqual(readSecret.callCount, 0, "the link read a secret");
    assert.strictEqual(store.callCount, 0, "the link stored something");
    assert.deepStrictEqual([listTunnels.callCount, refreshList.callCount], [0, 0], "the link loaded the tunnel list");
  });

  test("with no stored profile nothing is reported", async () => {
    const { walkthroughCalls } = await activateWith({});

    assert.deepStrictEqual(walkthroughCalls(), []);
  });

  // Through the command of the running extension, so that its own wiring is what is tried
  test("a walkthrough that cannot be opened is said so", async () => {
    await waitForExtensionActivation();
    const showError = sandbox.stub(vscode.window, "showErrorMessage").resolves(undefined);
    const execute = sandbox.stub(vscode.commands, "executeCommand").callThrough();
    const open = execute.withArgs("workbench.action.openWalkthrough").rejects(new Error("no walkthroughs here"));

    await vscode.commands.executeCommand("tunnelfy.openWalkthrough");

    assert.deepStrictEqual(open.args, [["workbench.action.openWalkthrough", "Willbot.tunnelfy#getStarted", false]]);
    assert.deepStrictEqual(showError.args, [["The Get Started page could not be opened."]]);
  });
});
