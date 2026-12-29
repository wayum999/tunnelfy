import * as assert from "assert";
import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import {
  TunnelConfig,
  TunnelConfigData,
} from "../../services/cloudflared/TunnelConfig";
import { Logger } from "../../utils/logger";

suite("TunnelConfig Test Suite", () => {
  let tunnelConfig: TunnelConfig;
  let testWorkspaceDir: string;
  let configDir: string;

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

  const mockLogger = {
    info: () => {},
    error: () => {},
    debug: () => {},
    warn: () => {},
  } as unknown as Logger;

  const sampleConfig: TunnelConfigData = {
    accountId: "test-account",
    tunnelId: "test-tunnel",
    tunnelName: "Test Tunnel",
    credentials: {
      accountTag: "test-tag",
    },
    ingress: [
      {
        hostname: "test.example.com",
        service: "http://localhost:8080",
      },
    ],
  };

  setup(() => {
    testWorkspaceDir = path.join(__dirname, "test-workspace");
    configDir = path.join(testWorkspaceDir, ".tunnelfy", "configs");
    tunnelConfig = new TunnelConfig(mockContext, mockLogger, testWorkspaceDir);

    // Create test directory structure
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true });
    }
  });

  teardown(() => {
    // Clean up test directory
    if (fs.existsSync(testWorkspaceDir)) {
      fs.rmSync(testWorkspaceDir, { recursive: true, force: true });
    }
  });

  test("saveTunnelConfig should save config to file", async () => {
    await tunnelConfig.saveTunnelConfig("test-tunnel", sampleConfig);
    const configPath = path.join(configDir, "test-tunnel.json");
    assert.strictEqual(fs.existsSync(configPath), true);

    const savedConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.deepStrictEqual(savedConfig, sampleConfig);
  });

  test("loadTunnelConfig should load config from file", async () => {
    await tunnelConfig.saveTunnelConfig("test-tunnel", sampleConfig);
    const loadedConfig = await tunnelConfig.loadTunnelConfig("test-tunnel");
    assert.deepStrictEqual(loadedConfig, sampleConfig);
  });

  test("loadTunnelConfig should return null for non-existent config", async () => {
    const loadedConfig = await tunnelConfig.loadTunnelConfig("non-existent");
    assert.strictEqual(loadedConfig, null);
  });

  test("deleteTunnelConfig should remove config file", async () => {
    await tunnelConfig.saveTunnelConfig("test-tunnel", sampleConfig);
    const configPath = path.join(configDir, "test-tunnel.json");
    assert.strictEqual(fs.existsSync(configPath), true);

    await tunnelConfig.deleteTunnelConfig("test-tunnel");
    assert.strictEqual(fs.existsSync(configPath), false);
  });

  test("listTunnelConfigs should return list of config files", async () => {
    await tunnelConfig.saveTunnelConfig("tunnel1", sampleConfig);
    await tunnelConfig.saveTunnelConfig("tunnel2", sampleConfig);

    const configs = await tunnelConfig.listTunnelConfigs();
    assert.deepStrictEqual(configs.sort(), ["tunnel1", "tunnel2"]);
  });

  test("updateTunnelConfig should partially update config", async () => {
    await tunnelConfig.saveTunnelConfig("test-tunnel", sampleConfig);

    const updates = {
      tunnelName: "Updated Tunnel",
      ingress: [
        {
          hostname: "updated.example.com",
          service: "http://localhost:9090",
        },
      ],
    };

    await tunnelConfig.updateTunnelConfig("test-tunnel", updates);
    const updatedConfig = await tunnelConfig.loadTunnelConfig("test-tunnel");

    assert.strictEqual(updatedConfig?.tunnelName, "Updated Tunnel");
    assert.deepStrictEqual(updatedConfig?.ingress, updates.ingress);
    assert.strictEqual(updatedConfig?.accountId, sampleConfig.accountId);
  });

  test("validateConfig should validate required fields", async () => {
    const validConfig = { ...sampleConfig };
    assert.strictEqual(await tunnelConfig.validateConfig(validConfig), true);

    const invalidConfig = { ...sampleConfig } as any;
    delete invalidConfig.accountId;
    assert.strictEqual(await tunnelConfig.validateConfig(invalidConfig), false);
  });

  test("validateConfig should validate ingress rules", async () => {
    const validConfig = { ...sampleConfig };
    assert.strictEqual(await tunnelConfig.validateConfig(validConfig), true);

    const invalidConfig = {
      ...sampleConfig,
      ingress: [
        {
          hostname: "test.example.com",
          service: "", // Empty service should be invalid
        },
      ],
    };
    assert.strictEqual(await tunnelConfig.validateConfig(invalidConfig), false);
  });

  test("saveTunnelConfig never writes a tunnel secret, even when handed one", async () => {
    const withSecret = {
      ...sampleConfig,
      credentials: { accountTag: "test-tag", tunnelSecret: "fake-secret-value" },
    } as unknown as TunnelConfigData;

    await tunnelConfig.saveTunnelConfig("test-tunnel", withSecret);

    const raw = fs.readFileSync(path.join(configDir, "test-tunnel.json"), "utf8");
    assert.ok(!raw.includes("tunnelSecret"), "tunnelSecret key written to disk");
    assert.ok(!raw.includes("fake-secret-value"), "secret value written to disk");
    // The caller's object is not mutated
    assert.strictEqual((withSecret.credentials as any).tunnelSecret, "fake-secret-value");
  });

  test("loadTunnelConfig strips a legacy tunnelSecret and rewrites the file", async () => {
    const configPath = path.join(configDir, "legacy.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        ...sampleConfig,
        credentials: { accountTag: "test-tag", tunnelSecret: "fake-legacy-secret" },
      }),
    );

    const loaded = await tunnelConfig.loadTunnelConfig("legacy");

    assert.deepStrictEqual(loaded?.credentials, { accountTag: "test-tag" });
    const raw = fs.readFileSync(configPath, "utf8");
    assert.ok(!raw.includes("tunnelSecret"), "legacy secret still on disk after load");
  });

  test("constructing TunnelConfig scrubs legacy secrets from every stored config", () => {
    const legacyA = path.join(configDir, "legacy-a.json");
    const legacyB = path.join(configDir, "legacy-b.json");
    for (const file of [legacyA, legacyB]) {
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...sampleConfig,
          credentials: { accountTag: "test-tag", tunnelSecret: "fake-legacy-secret" },
        }),
      );
    }
    const unparsable = path.join(configDir, "broken.json");
    fs.writeFileSync(unparsable, "{not json");

    new TunnelConfig(mockContext, mockLogger, testWorkspaceDir);

    for (const file of [legacyA, legacyB]) {
      const raw = fs.readFileSync(file, "utf8");
      assert.ok(!raw.includes("tunnelSecret"), `${path.basename(file)} still holds a secret`);
      assert.strictEqual(JSON.parse(raw).credentials.accountTag, "test-tag");
    }
    // A file it cannot parse is left alone rather than aborting the sweep
    assert.strictEqual(fs.readFileSync(unparsable, "utf8"), "{not json");
  });

  // TUNNEL-117: nothing reads the password back, so it is not written. All of them are made up.
  const configWith = (service: string): TunnelConfigData => ({
    ...sampleConfig,
    ingress: [{ hostname: "test.example.com", service }, { service: "http_status:404" }],
  });
  const servicesIn = (name: string): string[] =>
    JSON.parse(fs.readFileSync(path.join(configDir, `${name}.json`), "utf8")).ingress.map(
      (rule: { service: string }) => rule.service,
    );

  test("saveTunnelConfig never writes the password of a local address", async () => {
    const config = configWith("http://admin:made-up-saved@localhost:8080");

    await tunnelConfig.saveTunnelConfig("test-tunnel", config);

    assert.deepStrictEqual(servicesIn("test-tunnel"), ["http://[redacted]@localhost:8080", "http_status:404"]);
    // The caller's object is not mutated: the tunnel is started with the address as typed
    assert.strictEqual(config.ingress[0].service, "http://admin:made-up-saved@localhost:8080");
  });

  test("loadTunnelConfig rewrites a file that holds a password", async () => {
    const file = path.join(configDir, "old.json");
    fs.writeFileSync(file, JSON.stringify(configWith("http://admin:made-up-loaded@localhost:8080")));

    const loaded = await tunnelConfig.loadTunnelConfig("old");

    assert.strictEqual(loaded?.ingress[0].service, "http://[redacted]@localhost:8080");
    assert.strictEqual(servicesIn("old")[0], "http://[redacted]@localhost:8080");
  });

  test("constructing TunnelConfig removes passwords that earlier versions wrote", () => {
    // What is on disk, and what is left of it. The later forms are refused by the boxes now
    const stored: ReadonlyArray<readonly [string, string]> = [
      ["http://admin:made-up@localhost:8080", "http://[redacted]@localhost:8080"],
      ["http://admin:made up@localhost:8080", "http://[redacted]@localhost:8080"],
      ["http://made-up-name@localhost", "http://[redacted]@localhost"],
      ["http://a:made@up@localhost", "http://[redacted]@localhost"],
      ["http://a:made-up@localhost:5173/@vite/client", "http://[redacted]@localhost:5173/@vite/client"],
      ["http://user:12/34@localhost", "http://[redacted]@localhost"],
      ["http://user:12#34@localhost", "http://[redacted]@localhost"],
      ["http://user:12/3@4@localhost", "http://[redacted]@localhost"],
      ["http://user:12\\34@localhost", "http://[redacted]@localhost"],
      ["http://user:/made-up@localhost:8080", "http://[redacted]@localhost:8080"],
      ["tcp://user:?made/up@localhost:22", "tcp://[redacted]@localhost:22"],
      ["tcp:////user:made-up@localhost:22", "tcp:////[redacted]@localhost:22"],
      ["http:////user:made-up@localhost", "http:////[redacted]@localhost"],
      ["admin:made-up@localhost:8080", "[redacted]@localhost:8080"],
      ["admin:/made-up@localhost", "[redacted]@localhost"],
    ];
    stored.forEach(([service], index) =>
      fs.writeFileSync(path.join(configDir, `old-${index}.json`), JSON.stringify(configWith(service))),
    );

    new TunnelConfig(mockContext, mockLogger, testWorkspaceDir);

    assert.deepStrictEqual(
      stored.map(([service], index) => [service, servicesIn(`old-${index}`)[0]]),
      stored.map(([service, left]) => [service, left]),
    );
  });

  test("constructing TunnelConfig removes a token and every password from one file", () => {
    const file = path.join(configDir, "both.json");
    const { credentials, ...rest } = sampleConfig;
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...rest,
        credentials: { ...credentials, tunnelSecret: "made-up-token" },
        ingress: [
          { hostname: "a.example.com", service: "http://admin:made-up-first@localhost:8080" },
          { hostname: "b.example.com", service: "http://admin:made-up-second@localhost:8081" },
        ],
      }),
    );

    new TunnelConfig(mockContext, mockLogger, testWorkspaceDir);

    assert.ok(!fs.readFileSync(file, "utf8").includes("made-up"), fs.readFileSync(file, "utf8"));
    assert.deepStrictEqual(servicesIn("both"), ["http://[redacted]@localhost:8080", "http://[redacted]@localhost:8081"]);
  });

  test("a rule or a list of rules that is damaged does not stop the clean-up of its file", () => {
    const damaged = { "no-rule": [null, { service: "http://admin:made-up@localhost" }], "no-list": "damaged" };
    for (const [name, ingress] of Object.entries(damaged)) {
      const credentials = { accountTag: "test-tag", tunnelSecret: "made-up-token" };
      fs.writeFileSync(path.join(configDir, `${name}.json`), JSON.stringify({ ...sampleConfig, credentials, ingress }));
    }

    new TunnelConfig(mockContext, mockLogger, testWorkspaceDir);

    for (const name of Object.keys(damaged)) {
      const text = fs.readFileSync(path.join(configDir, `${name}.json`), "utf8");
      assert.ok(!text.includes("made-up"), text);
    }
  });

  test("constructing TunnelConfig does not rewrite a file without a password", () => {
    const addresses = [
      "http://localhost:8080",
      "http://localhost:5173/@vite/client",
      "localhost:5173/@vite/client",
      "http://[::1]:3000",
      "http://[redacted]@localhost:8080",
      "http_status:404",
    ];
    // Written on one line, which a rewrite would not keep
    const texts = addresses.map((service) => JSON.stringify(configWith(service)));
    texts.forEach((text, index) => fs.writeFileSync(path.join(configDir, `plain-${index}.json`), text));

    new TunnelConfig(mockContext, mockLogger, testWorkspaceDir);

    texts.forEach((text, index) =>
      assert.strictEqual(fs.readFileSync(path.join(configDir, `plain-${index}.json`), "utf8"), text),
    );
  });
});
