import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { CloudflareApiService } from "../../services/cloudflareApi";
import { TunnelLogger } from "../../services/cloudflared/TunnelLogger";
import { TunnelProcessRegistry } from "../../services/cloudflared/TunnelProcessRegistry";
import { LogComponent, Logger, LogLevel } from "../../utils/logger";
import { TestMemento } from "./testUtils";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TUNNEL_ID = "123e4567-e89b-12d3-a456-426614174000";

// Errors are raised by the runtime itself, so that the text they quote is the real one. The values
// are made up.
suite("No secret in the Output panel or the log file", () => {
  const shared = Logger as unknown as { instance?: Logger };
  let sandbox: sinon.SinonSandbox;
  let previous: Logger | undefined;
  let logger: Logger;
  let panel: string[];
  let folder: string;

  setup(() => {
    sandbox = sinon.createSandbox();
    panel = [];
    sandbox.stub(vscode.window, "createOutputChannel").returns({
      appendLine: (line: string) => panel.push(line),
      show: () => undefined,
      dispose: () => undefined,
    } as never);
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-log-"));
    previous = shared.instance;
    shared.instance = undefined;
    logger = Logger.initialize({ extensionPath: folder, subscriptions: [] } as unknown as vscode.ExtensionContext);
  });

  teardown(async () => {
    await written();
    shared.instance = previous;
    sandbox.restore();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  /** What reached the Output panel and, once it is all written out, the log file */
  async function written(): Promise<[string, string]> {
    const stream = (logger as unknown as { fileStream: fs.WriteStream }).fileStream;
    if (!stream.writableEnded) {
      await new Promise((resolve) => {
        stream.once("close", resolve);
        stream.end();
      });
    }
    return [panel.join("\n") + "\n", fs.readFileSync(path.join(folder, "logs", "extension.log"), "utf8")];
  }

  async function assertLogged(expected: Array<string | RegExp>, secrets: string[] = []): Promise<void> {
    for (const output of await written()) {
      for (const secret of secrets) {
        assert.ok(!output.includes(secret), `${secret} was logged:\n${output}`);
      }
      for (const text of expected) {
        const found = typeof text === "string" ? output.includes(text) : text.test(output);
        assert.ok(found, `missing ${String(text)}:\n${output}`);
      }
    }
  }

  async function thrownBy(action: () => unknown): Promise<Error> {
    try {
      await action();
    } catch (error) {
      return error as Error;
    }
    return assert.fail("nothing was thrown");
  }

  const apiService = () =>
    new CloudflareApiService({} as vscode.ExtensionContext, {
      getActiveProfile: async () => "profile",
      getProfileAccountId: async () => ACCOUNT_ID,
    } as any);

  const answer = (body: string, contentType: string, status = 200) =>
    sandbox.stub(globalThis, "fetch").callsFake(
      async () => new Response(body, { status, headers: { "content-type": contentType } }),
    );

  test("a log file that cannot be opened leaves the Output panel working", async () => {
    const other = path.join(folder, "other");
    // A folder with the name of the log file: opening it fails, and only after the logger is made
    fs.mkdirSync(path.join(other, "logs", "extension.log"), { recursive: true });
    shared.instance = undefined;
    const withoutFile = Logger.initialize({ extensionPath: other, subscriptions: [] } as unknown as vscode.ExtensionContext);
    const stream = (withoutFile as unknown as { fileStream: fs.WriteStream }).fileStream;

    withoutFile.info(LogComponent.COMMAND, "before the failure");
    await new Promise((resolve) => stream.once("close", resolve));
    withoutFile.info(LogComponent.COMMAND, "after the failure");

    assert.ok(panel.some((line) => line.endsWith("before the failure")));
    assert.ok(panel.some((line) => line.endsWith("after the failure")));
  });

  test("a log folder that cannot be created leaves the Output panel working", () => {
    // An ordinary file where the extension's folder should be: no folder can be made inside it
    const notAFolder = path.join(folder, "file");
    fs.writeFileSync(notAFolder, "");
    // In the extension host console.error cannot be assigned to, so stub() would not replace it
    const consoleError = sandbox.fake();
    sandbox.replaceGetter(console, "error", () => consoleError);
    shared.instance = undefined;
    const withoutFile = Logger.initialize({ extensionPath: notAFolder, subscriptions: [] } as unknown as vscode.ExtensionContext);

    withoutFile.info(LogComponent.COMMAND, "an ordinary line");
    withoutFile.error(LogComponent.COMMAND, "an error line");

    assert.ok(panel.some((line) => line.endsWith("an ordinary line")));
    assert.ok(panel.some((line) => line.endsWith("an error line")));
    assert.strictEqual((withoutFile as unknown as { fileStream: fs.WriteStream | null }).fileStream, null);
    sinon.assert.calledOnceWithMatch(consoleError, "Failed to create the log folder:");
  });

  test("a second initialize closes the first log file", async () => {
    const first = (logger as unknown as { fileStream: fs.WriteStream }).fileStream;
    Logger.initialize({ extensionPath: folder, subscriptions: [] } as unknown as vscode.ExtensionContext);

    assert.ok(first.writableEnded);
    await new Promise((resolve) => first.closed ? resolve(undefined) : first.once("close", resolve));
  });

  test("an API key that cannot be sent as a header", async () => {
    const api = apiService();
    await api.setApiKey("SECRETFIRST\nSECRETSECOND");
    // Refused before anything is sent
    const error = await thrownBy(() => api.listAccounts());
    assert.ok(error.message.includes("SECRETSECOND"), `the error does not quote it: ${error.message}`);

    await assertLogged(
      ["API request failed: /accounts", '"Bearer [redacted]" is an invalid header value', "Failed to list accounts:"],
      ["SECRETFIRST", "SECRETSECOND"],
    );
  });

  test("a token in an answer that is not JSON", async () => {
    answer('{"result":SECRETTOKEN}', "application/json");
    const api = apiService();
    await api.setApiKey("made-up-key");
    const error = await thrownBy(() => api.getTunnelToken(TUNNEL_ID));
    assert.ok(error.message.includes("SECRET"), `the error does not quote it: ${error.message}`);

    await assertLogged(
      [
        `API request failed: /accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}/token`,
        `Failed to get token for tunnel ${TUNNEL_ID}:`,
        /SyntaxError: \[reason withheld\]\n\s+at /,
      ],
      // The second is the one character V8 names
      ["SECRET", "'S'"],
    );
  });

  test("a token the child process environment refuses", async () => {
    const registry = new TunnelProcessRegistry({ memento: new TestMemento(), logger });
    // Refused before anything is started
    const error = await thrownBy(() =>
      registry.start({
        tunnelId: TUNNEL_ID,
        kind: "named",
        target: "http://localhost:8080",
        command: process.execPath,
        args: [],
        env: { TUNNEL_TOKEN: "SECRETTOKEN\u0000" },
        onOutput: () => undefined,
      }),
    );
    registry.dispose();
    assert.ok(error.message.includes("SECRETTOKEN"), `the error does not quote it: ${error.message}`);
    // As the callers of the registry log it again
    logger.error(LogComponent.TUNNEL, `Failed to run tunnel: ${error}`, error);

    await assertLogged(
      [
        `Failed to start cloudflared for tunnel ${TUNNEL_ID}:`,
        "Failed to run tunnel: TypeError",
        "without null bytes [redacted]",
        "[ERR_INVALID_ARG_VALUE]",
        /\n\s+at /,
      ],
      ["SECRETTOKEN"],
    );
  });

  test("an answer without a JSON content type is described, not quoted", async () => {
    const body = "<p>SECRETTOKEN</p>";
    answer(body, "text/html", 403);
    const api = apiService();
    await api.setApiKey("made-up-key");
    await assert.rejects(api.getTunnelToken(TUNNEL_ID));

    await assertLogged(
      [`Received non-JSON response: status 403, content type text/html, ${body.length} characters\n`],
      ["SECRETTOKEN"],
    );
  });

  test("a parse error that a wrapper copied or carries", async () => {
    const cause = await thrownBy(() => JSON.parse('{"result":XQZTOKEN}'));
    assert.ok(cause.message.includes("XQZ"), `the error does not quote it: ${cause.message}`);

    logger.error(LogComponent.API, `In the message: ${cause}`);
    logger.error(LogComponent.API, "In the wrapper's text:", new Error(`Could not read the answer: ${cause}`));
    logger.error(LogComponent.API, "In part:", new Error(`Half of it: ${cause.message.slice(0, 40)}`, { cause }));
    logger.error(LogComponent.API, "As the cause:", new Error("Could not write", { cause }));
    logger.error(LogComponent.API, "As a plain string:", String(cause));
    // Cut short of the words that give it away, so only the name is left to go by
    logger.error(LogComponent.API, "By its name:", new SyntaxError(cause.message.slice(0, 40)));

    await assertLogged(
      [
        "In the message: SyntaxError: [reason withheld]",
        /In the wrapper's text: Error: Could not read the answer: SyntaxError: \[reason withheld\]\n\s+at /,
        /In part: Error: Half of it: \[reason withheld\]\n\s+at /,
        /As the cause: Error: Could not write\n\s+at /,
        /\n\[cause\] SyntaxError: \[reason withheld\]\n\s+at /,
        "As a plain string: SyntaxError: [reason withheld]\n",
        "By its name: SyntaxError: [reason withheld]\n",
      ],
      ["XQZ", "'X'"],
    );
  });

  test("every level and every kind of argument", async () => {
    logger.setLogLevel(LogLevel.DEBUG);
    const quoting = "Bearer SECRETBEARER";
    logger.debug(LogComponent.API, `debug ${quoting}`);
    logger.info(LogComponent.API, `info ${quoting}`);
    logger.warn(LogComponent.API, `warn ${quoting}`);
    logger.error(LogComponent.API, `error ${quoting}`);
    logger.error(LogComponent.API, "a string:", "eyJSECRETSTRING");
    logger.error(LogComponent.API, "an object:", {
      header: quoting,
      nested: { url: "http://me:SECRETPASS@localhost:8080", error: new Error(quoting) },
    });
    logger.error(LogComponent.API, "a cause:", new Error("outer", { cause: new Error(quoting) }));
    logger.error(LogComponent.API, "a cause that is text:", new Error("outer", { cause: quoting }));

    await assertLogged(
      [
        "debug Bearer [redacted]",
        "info Bearer [redacted]",
        "warn Bearer [redacted]",
        "error Bearer [redacted]",
        "a string: [redacted]",
        '"header":"Bearer [redacted]"',
        '"url":"http://[redacted]@localhost:8080"',
        '"error":"Error: Bearer [redacted]',
        "[cause] Error: Bearer [redacted]",
        "[cause] Bearer [redacted]",
      ],
      ["SECRET"],
    );
  });

  test("an object that refers to itself does not break logging", async () => {
    const loop: Record<string, unknown> = { header: "Bearer SECRETBEARER" };
    loop.self = loop;

    logger.error(LogComponent.API, "a loop:", loop);

    await assertLogged(["a loop: [value that cannot be written]"], ["SECRET"]);
  });

  test("only the secret part is replaced, and ids and public addresses stay", async () => {
    const address = "https://rural-hearings-concentrations-distributed.trycloudflare.com";
    const where = `/accounts/${ACCOUNT_ID}/cfd_tunnel/${TUNNEL_ID}`;
    logger.info(
      LogComponent.API,
      `refused eyJhIjoiU0VDUkVUIn0= and ${"k".repeat(37)} at http://me:SECRETPASS@localhost:8080 ` +
        `for ${where}, seen at ${address}`,
    );

    await assertLogged(
      [`refused [redacted] and [redacted] at http://[redacted]@localhost:8080 for ${where}, seen at ${address}\n`],
      ["eyJ", "kkkk", "SECRETPASS"],
    );
  });

  test("an ordinary error is still logged with its reason, its stack and its cause", async () => {
    const cause = await thrownBy(() => fs.readFileSync(path.join(folder, "missing")));
    const error = new Error("Could not load the configuration", { cause });
    // Where it was thrown; the folders in front of it may be long enough to be replaced
    const frame = error.stack!.split("\n")[1];
    const place = frame.slice(frame.lastIndexOf("logger.test.js"));
    logger.error(LogComponent.TUNNEL, "Failed to start:", error);
    logger.error(LogComponent.TUNNEL, "Details:", { port: 8080 });

    await assertLogged([
      /Failed to start: Error: Could not load the configuration\n\s+at /,
      place,
      "\n[cause] Error [ENOENT]: ENOENT: no such file or directory",
      'Details: {"port":8080}\n',
    ]);
  });

  test("a tunnel's own log file has no password from its target URL", async () => {
    const tunnelLogger = new TunnelLogger(logger, folder);
    await tunnelLogger.logTunnelEvent(TUNNEL_ID, "started", { targetUrl: "http://me:SECRETPASS@localhost:8080" });
    await tunnelLogger.closeStream(TUNNEL_ID);
    await tunnelLogger.dispose();

    const file = fs.readFileSync(path.join(folder, "logs", "tunnels", `${TUNNEL_ID}.log`), "utf8");
    assert.ok(file.includes('"targetUrl":"http://[redacted]@localhost:8080"'), file);
    assert.ok(!file.includes("SECRETPASS"), file);
  });
});
