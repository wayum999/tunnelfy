import * as assert from "assert";
import * as path from "path";
// The raw module objects, so the wrappers see every call made through child_process and https
import childProcess = require("child_process");
import https = require("https");

/**
 * The default test run must never start a real cloudflared tunnel (12.2) and never ask GitHub
 * for anything (12.1). This file wraps child_process.spawn, https.request, https.get and fetch
 * for the whole run and fails the run's final hook if any spawn of a cloudflared executable with
 * a `tunnel` subcommand happened, or any request to a GitHub host was attempted. Such a request
 * is also stopped before it leaves. Real-network tests are opt-in through
 * TUNNELFY_NETWORK_TESTS=1, which disables both checks.
 */
const tunnelSpawns: string[] = [];
const githubRequests: string[] = [];
const originalSpawn = childProcess.spawn;
const originalRequest = https.request;
const originalGet = https.get;
const originalFetch = globalThis.fetch;
const networkTestsEnabled = process.env.TUNNELFY_NETWORK_TESTS === "1";
let stopGitHubRequests = !networkTestsEnabled;

function isCloudflaredTunnel(command: unknown, args: unknown): boolean {
  return (
    /^cloudflared(\.exe)?$/i.test(path.basename(String(command))) &&
    Array.isArray(args) &&
    args[0] === "tunnel"
  );
}

function isGitHubHost(host: string): boolean {
  return /(^|\.)(github\.com|githubusercontent\.com)\.?(:\d+)?$/i.test(host);
}

/** The host Node would connect to for `https.request(url, options)` or `https.request(options)`. */
function requestedHost(input: unknown, options: unknown): string {
  const fromUrl =
    typeof input === "string" || input instanceof URL ? { hostname: new URL(input).hostname } : input;
  const merged: any = { ...(fromUrl as object), ...(typeof options === "object" ? options : {}) };
  return String(merged.hostname || merged.host || "");
}

function attempt(host: string): void {
  if (!isGitHubHost(host)) {
    return;
  }
  githubRequests.push(host);
  if (stopGitHubRequests) {
    throw new Error(`offline guard: a test asked ${host} for something`);
  }
}

function guarded(original: (...args: any[]) => any) {
  return function (this: unknown, ...args: any[]) {
    attempt(requestedHost(args[0], args[1]));
    return original.apply(this, args);
  };
}

suiteSetup(() => {
  (childProcess as any).spawn = function (this: unknown, command: unknown, args: unknown, ...rest: unknown[]) {
    if (isCloudflaredTunnel(command, args)) {
      tunnelSpawns.push(`${path.basename(String(command))} ${(args as string[]).join(" ")}`);
    }
    return (originalSpawn as any).call(this, command, args, ...rest);
  };
  (https as any).request = guarded(originalRequest);
  (https as any).get = guarded(originalGet);
  (globalThis as any).fetch = async (input: any, init?: unknown) => {
    attempt(new URL(input?.url ?? input).hostname);
    return originalFetch(input, init as any);
  };
});

suiteTeardown(() => {
  (childProcess as any).spawn = originalSpawn;
  (https as any).request = originalRequest;
  (https as any).get = originalGet;
  (globalThis as any).fetch = originalFetch;
  if (!networkTestsEnabled) {
    assert.deepStrictEqual(tunnelSpawns, [], "the default test run started a real cloudflared tunnel");
    assert.deepStrictEqual(githubRequests, [], "the default test run made a request to GitHub");
  }
});

suite("Offline guard", () => {
  test("the guard records a cloudflared tunnel spawn", async () => {
    const before = tunnelSpawns.length;
    // A path that cannot exist, so nothing actually runs
    const child = childProcess.spawn(path.join(__dirname, "no-such-dir", "cloudflared"), ["tunnel", "--help"]);
    await new Promise<void>((resolve) => {
      child.once("error", () => resolve());
      child.once("spawn", () => resolve());
    });
    assert.strictEqual(tunnelSpawns.length, before + 1, "guard did not see the spawn");
    tunnelSpawns.splice(before, 1);
  });

  test("the guard records a request to GitHub and does not send it", async () => {
    const before = githubRequests.length;
    const stopping = stopGitHubRequests;
    stopGitHubRequests = true;
    // Neither a name lookup nor an already aborted fetch can reach the network, guard or no guard
    const unsendable = {
      lookup: (_host: unknown, _options: unknown, done: (error: Error) => void) => done(new Error("unsendable")),
    };
    const send = (make: () => { on: (event: "error", listener: () => void) => unknown }) => () => {
      make().on("error", () => {});
    };
    try {
      assert.throws(
        send(() => https.request("https://github.com/cloudflare/cloudflared", unsendable as any)),
        /offline guard/,
        "https.request was not stopped",
      );
      assert.throws(
        send(() => https.get({ host: "api.github.com", path: "/", ...(unsendable as any) })),
        /offline guard/,
        "https.get was not stopped",
      );
      await assert.rejects(
        fetch("https://objects.githubusercontent.com/", { signal: AbortSignal.abort() }),
        /offline guard/,
        "fetch was not stopped",
      );
      assert.deepStrictEqual(githubRequests.slice(before), [
        "github.com",
        "api.github.com",
        "objects.githubusercontent.com",
      ]);
    } finally {
      githubRequests.splice(before);
      stopGitHubRequests = stopping;
    }
  });

  test("only GitHub's hosts count", () => {
    for (const host of ["github.com", "API.GitHub.com", "github.com.", "release-assets.githubusercontent.com"]) {
      assert.ok(isGitHubHost(host), host);
    }
    for (const host of ["api.cloudflare.com", "notgithub.com", "github.com.example.org", "localhost", ""]) {
      assert.ok(!isGitHubHost(host), host);
    }
  });
});
