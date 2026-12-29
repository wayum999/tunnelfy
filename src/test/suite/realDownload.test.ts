/**
 * The real download on a real system: cloudflared comes from GitHub and opens a public quick
 * tunnel. .github/workflows/real-download.yml runs this file alone, and it is skipped unless
 * TUNNELFY_REAL_DOWNLOAD=1. Once it is asked for, anything missing is a failure, never a skip.
 */
import * as assert from "assert";
import * as cp from "child_process";
import * as fs from "fs";
import * as http from "http";
import { AddressInfo } from "net";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import * as vscode from "vscode";
import { CloudflaredService } from "../../services/cloudflared/CloudflaredService";
import { TunnelManager } from "../../services/cloudflared/TunnelManager";
import { LogComponent, Logger } from "../../utils/logger";
import { TestMemento } from "./testUtils";

/** All that the tunnel can reach: nothing from the machine */
const PAGE = "tunnelfy real download check\n";

/** The job's log is the evidence, and the job fails unless it ends with PASSED */
const say = (line: string) => console.log(`real-download: ${line}`);

/** So that a failure on a runner can be explained from its log */
function consoleLogger(): Logger {
  const line = (level: string) => (_component: LogComponent, message: string) =>
    console.log(`[${level}] ${message}`);
  return { debug: () => {}, info: line("info"), warn: line("warn"), error: line("error") } as unknown as Logger;
}

(process.env.TUNNELFY_REAL_DOWNLOAD === "1" ? suite : suite.skip)("Real download", () => {
  let root: string;
  let page: http.Server;
  let service: CloudflaredService | undefined;
  let manager: TunnelManager | undefined;

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tunnelfy-real-"));
    page = http.createServer((_request, response) => response.end(PAGE));
  });

  // Also after a failed assertion or a timeout: no tunnel and no page are left behind
  teardown(async function () {
    this.timeout(60_000);
    const stops = (await manager?.stopAllOwned()) ?? [];
    if (stops.length > 0) {
      say(`clean-up stopped what the test had left: ${JSON.stringify(stops)}`);
    }
    manager?.dispose();
    service?.dispose();
    page.closeAllConnections();
    page.close();
    // The stop is still being written to the tunnel's log, which lives in the folder
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Windows holds a program's file for a moment after it has ended
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    assert.deepStrictEqual(
      stops.filter((stop) => stop.outcome === "failed"),
      [],
      "a tunnel was left running",
    );
  });

  test("downloads cloudflared, checks it, runs it, starts a quick tunnel and stops it", async function () {
    this.timeout(5 * 60_000);
    say(`system ${process.platform}, processor ${process.arch}`);
    assert.strictEqual(
      process.env.TUNNELFY_NETWORK_TESTS,
      "1",
      "TUNNELFY_NETWORK_TESTS=1 is needed: the download and the tunnel use the real network",
    );

    const logger = consoleLogger();
    const storageDir = path.join(root, "storage");
    // No PATH and no known folders, so nothing of the machine's own can be found
    const cloudflared = new CloudflaredService({ storageDir, logger, env: {}, knownFolders: [] });
    service = cloudflared;
    const offer = cloudflared.offer;
    assert.ok(offer, `there is no build for ${process.platform}-${process.arch}`);
    assert.strictEqual((await cloudflared.find()).kind, "missing", "cloudflared was there already");

    // Returns only once the checksum matched and the file reported its version
    const copy = await cloudflared.download();
    assert.strictEqual(copy.version, offer.version);
    say(`downloaded version ${copy.version}, ${offer.bytes} bytes, checksum matched`);

    /** As for every start, the lookup checks the stored copy again before its path goes out */
    const locate = async () => {
      const found = await cloudflared.find();
      assert.ok(found.kind === "found" && found.source === "download", `the lookup said ${found.kind}`);
      return found.path;
    };
    const { stdout } = await promisify(cp.execFile)(await locate(), ["--version"], { windowsHide: true });
    assert.ok(stdout.includes(offer.version), `the file reports another version: ${stdout}`);
    say(`the file reports: ${stdout.trim()}`);

    const context = {
      globalStoragePath: storageDir,
      globalState: new TestMemento(),
      subscriptions: [],
    } as unknown as vscode.ExtensionContext;
    // A quick tunnel needs no API key and no profile
    manager = new TunnelManager(context, logger, undefined as never, undefined as never, undefined, {
      locate,
      quickTunnelUrlTimeoutMs: 60_000,
    });
    await new Promise<void>((resolve) => page.listen(0, "127.0.0.1", resolve));
    const { port } = page.address() as AddressInfo;

    const tunnel = await manager.createQuickTunnel(`http://127.0.0.1:${port}`);
    assert.ok(tunnel, "no tunnel");
    // cloudflared names this host in its error messages; it is no tunnel's address
    assert.notStrictEqual(
      new URL(tunnel.tunnelUrl).hostname,
      "api.trycloudflare.com",
      "cloudflared reported no tunnel address",
    );
    say(`quick tunnel started at ${tunnel.tunnelUrl}`);

    const stopped = await manager.stopQuickTunnel(tunnel.tunnelId);
    say(`stop result: ${JSON.stringify(stopped)}`);
    assert.strictEqual(stopped.outcome, "stopped");
    say("PASSED");
  });
});
