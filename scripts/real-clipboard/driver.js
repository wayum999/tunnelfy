/**
 * Does a copied token really leave the clipboard when a real VS Code window closes? This runs
 * outside VS Code, on macOS and Windows: it loads helper.ts into a window of its own and reads the
 * system clipboard with its own calls. .github/workflows/real-clipboard.yml runs it; see
 * _DEV/DEVELOPMENT_README.md. It uses the machine's clipboard. Every token in it is made up.
 *
 * Nothing is skipped: a system it cannot run on, or a scenario that does not run, is a failure.
 */
const assert = require("assert");
const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const esbuild = require("esbuild");
const { downloadAndUnzipVSCode } = require("@vscode/test-electron");

const ROOT = path.resolve(__dirname, "..", "..");
const WINDOWS = process.platform === "win32";
/** The 30 seconds after which Tunnelfy clears the clipboard by itself */
const TIMEOUT_MS = 30000;
/** Written down, so that a scenario that is lost by mistake is a failure */
const EXPECTED_SCENARIOS = WINDOWS ? 10 : 8;

const say = (line) => console.log(`real-clipboard: ${line}`);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A made-up token of the shape Cloudflare issues */
const madeUpToken = (name) =>
  Buffer.from(JSON.stringify({ a: "made-up-account", t: name, s: "made-up-secret" })).toString("base64");

/** Says what is held in words that are safe in a public log */
const describe = (held, token) => (held === "" ? "empty" : held === token ? "the token" : "other text");

function run(file, args, input = "") {
  const options = { input, encoding: "utf8", timeout: 60000, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] };
  return childProcess.execFileSync(file, args, options);
}

const powershell = (script, input) =>
  run("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], input);

/** Another program can hold the clipboard for a moment. That must not read as an empty one. */
function readHeld() {
  const script = "$ErrorActionPreference = 'Stop'; $held = Get-Clipboard -Raw; if ($held) { [Console]::Out.Write($held) }";
  for (let left = 4; ; left--) {
    try {
      return powershell(script);
    } catch (error) {
      if (left === 0) {
        throw error;
      }
    }
  }
}

/** The system clipboard, as any other program sees it */
const clipboard = WINDOWS
  ? {
      read: readHeld,
      // Set-Clipboard refuses an empty text, and takes $null to empty the clipboard
      write: (text) =>
        powershell(text ? "Set-Clipboard -Value ([Console]::In.ReadToEnd())" : "Set-Clipboard -Value $null", text),
    }
  : {
      read: () => run("/usr/bin/pbpaste", []),
      write: (text) => run("/usr/bin/pbcopy", [], text),
    };

async function until(what, timeoutMs, check) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined && value !== false) {
      return value;
    }
    if (Date.now() > end) {
      throw new Error(`no ${what} within ${timeoutMs} ms`);
    }
    await pause(200);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const bundle = (entry, outfile) =>
  esbuild.buildSync({
    entryPoints: [entry],
    outfile,
    bundle: true,
    external: ["vscode"],
    format: "cjs",
    platform: "node",
    target: ["node16"],
    logLevel: "warning",
  });

/** The extension of the run: Tunnelfy's own manifest, with helper.ts as its program */
function buildExtension(work) {
  const folder = path.join(work, "extension");
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  manifest.main = "./dist/helper.js";
  manifest.activationEvents = ["onStartupFinished"];
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify(manifest));
  fs.cpSync(path.join(ROOT, "images"), path.join(folder, "images"), { recursive: true });
  bundle(path.join(__dirname, "helper.ts"), path.join(folder, "dist", "helper.js"));
  return folder;
}

/** A program that answers like cloudflared and stays running; no tunnel is opened */
function buildStub(work) {
  const folder = path.join(work, "bin");
  fs.mkdirSync(folder);
  const address = "https://made-up-stub-words.trycloudflare.com";
  if (WINDOWS) {
    const source = [
      "public class Stub { public static void Main(string[] args) {",
      'if (args.Length > 0 && args[0] == "--version") { System.Console.WriteLine("cloudflared version 0.0.0-stub"); return; }',
      `System.Console.Error.WriteLine("INF ${address}");`,
      'System.Console.Error.WriteLine("INF Registered tunnel connection");',
      "System.Console.Error.Flush(); System.Threading.Thread.Sleep(600000); } }",
    ].join("\n");
    powershell(
      "Add-Type -TypeDefinition ([Console]::In.ReadToEnd()) -OutputType ConsoleApplication " +
        `-OutputAssembly '${path.join(folder, "cloudflared.exe")}'`,
      source,
    );
  } else {
    const script = [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "cloudflared version 0.0.0-stub"; exit 0; fi',
      `echo "INF ${address}" >&2`,
      'echo "INF Registered tunnel connection" >&2',
      "exec sleep 600",
    ].join("\n");
    fs.writeFileSync(path.join(folder, "cloudflared"), script, { mode: 0o755 });
  }
  return folder;
}

async function downloadVSCode() {
  const downloaded = await downloadAndUnzipVSCode("stable");
  if (fs.existsSync(downloaded)) {
    return downloaded;
  }
  // VS Code 1.110 renamed the program on macOS, which the pinned @vscode/test-electron misses
  const renamed = path.join(path.dirname(downloaded), "Code");
  assert.ok(fs.existsSync(renamed), "the program of VS Code was not found");
  return renamed;
}

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

/** The folder of one scenario: what its window is to do, and the settings of its VS Code */
function prepare(setup, name, plan) {
  const work = path.join(setup.work, name);
  const userData = path.join(work, "u");
  fs.mkdirSync(path.join(userData, "User"), { recursive: true });
  fs.writeFileSync(
    path.join(userData, "User", "settings.json"),
    JSON.stringify({
      "telemetry.telemetryLevel": "off",
      "update.mode": "none",
      "window.restoreWindows": "none",
      "window.confirmBeforeClose": "never",
    }),
  );
  const token = madeUpToken(name);
  fs.writeFileSync(path.join(work, "plan.json"), JSON.stringify({ token, clearAtClose: true, ...plan }));
  clipboard.write("made-up text from before");
  return { work, token, helperLog: path.join(work, "helper.log") };
}

function openWindow(setup, work) {
  const env = { ...process.env, TUNNELFY_CLIPBOARD_RUN: work };
  delete env.ELECTRON_RUN_AS_NODE;
  const pathName = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  env[pathName] = `${setup.stub}${path.delimiter}${env[pathName]}`;
  return childProcess.spawn(
    setup.vscode,
    [
      "--no-sandbox",
      "--disable-gpu-sandbox",
      "--disable-updates",
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      "--use-inmemory-secretstorage",
      "--force-disable-user-env",
      `--user-data-dir=${path.join(work, "u")}`,
      `--extensions-dir=${path.join(work, "x")}`,
      `--extensionDevelopmentPath=${setup.extension}`,
      "--new-window",
    ],
    { env, stdio: "ignore" },
  );
}

const ended = (code) => code.exitCode !== null || code.signalCode !== null;

/** Ends what openWindow started, by the pid this run was given */
function killWindow(code) {
  if (ended(code)) {
    return;
  }
  if (WINDOWS) {
    childProcess.spawnSync("taskkill", ["/pid", String(code.pid), "/t", "/f"], { stdio: "ignore" });
  } else {
    code.kill("SIGKILL");
  }
}

function sayHelperLog(name, helperLog) {
  for (const line of read(helperLog).split("\n").filter(Boolean)) {
    say(`${name}: helper: ${line}`);
  }
}

/** Waits until the window has copied the token, and sees it on the clipboard from outside */
async function copied(name, { work, token, helperLog }) {
  const ready = await until("copy in the window", 120000, () => {
    assert.ok(!read(helperLog).includes("failed:"), "the helper failed");
    const file = path.join(work, "ready.json");
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8"));
  });
  say(`${name}: message in the window: "${ready.message}"`);
  assert.strictEqual(describe(clipboard.read(), token), "the token", "the copy did not reach the clipboard");
  return ready;
}

/**
 * Opens a window, has it copy a token, ends it before the 30 seconds are over and returns what
 * the clipboard holds afterwards. `ending` is the command of VS Code that ends the window.
 */
async function closeWindow(setup, name, options) {
  const { inBetween, tunnel = false, powershellDelayMs = 0, ending = "workbench.action.closeWindow" } = options;
  const prepared = prepare(setup, name, { ...options, ending });
  const { work, token, helperLog } = prepared;
  const code = openWindow(setup, work);
  let ready;
  try {
    ready = await copied(name, prepared);
    if (tunnel) {
      assert.ok(ready.childPid && alive(ready.childPid), "there is no running child process");
    }
    if (inBetween !== undefined) {
      clipboard.write(inBetween);
    }
    fs.writeFileSync(path.join(work, "close"), "");

    await until("end of the window's extension host", 60000, () => !alive(ready.pid));
    const goneAfter = Date.now() - ready.copiedAt;
    assert.ok(goneAfter < TIMEOUT_MS, `the window closed only ${goneAfter} ms after the copy`);
    say(`${name}: extension host gone ${goneAfter} ms after the copy`);
    assert.match(read(helperLog), /deactivate started/, "the shutdown code did not run");

    if (ending === "workbench.action.quit") {
      await until("end of VS Code", 30000, () => ended(code));
      say(`${name}: VS Code has ended`);
    }
    if (ending === "workbench.action.reloadWindow") {
      await until("return of the window", 60000, () => read(helperLog).includes("the window is back"));
      assert.ok(!ended(code), "VS Code ended instead of loading the window again");
    }

    // A tool may still be at work, though nothing that started it is left
    const cleared = inBetween ?? token;
    let held = clipboard.read();
    if (powershellDelayMs) {
      assert.strictEqual(describe(held, cleared), "the token", "the window did not leave before PowerShell was done");
    }
    for (const end = Date.now() + 25000; held === cleared && Date.now() < end; ) {
      await pause(500);
      held = clipboard.read();
    }
    if (tunnel) {
      assert.match(read(helperLog), /stopped \["stopped"\]/, "the shutdown did not stop the child process");
      await until("end of the child process", 10000, () => !alive(ready.childPid));
      say(`${name}: the child process was stopped by the shutdown`);
    }
    if (powershellDelayMs) {
      assert.match(read(helperLog), /powershell delayed/, "PowerShell was not delayed");
    }
    say(`${name}: clipboard afterwards: ${describe(held, token)}, ${Date.now() - ready.copiedAt} ms after the copy`);
    return { held, token };
  } finally {
    sayHelperLog(name, helperLog);
    if (ready?.childPid && alive(ready.childPid)) {
      process.kill(ready.childPid);
    }
    killWindow(code);
    await pause(2000);
  }
}

/**
 * Has a window copy a token and kills VS Code, so that no code runs at the end. Starts VS Code
 * again with the same user data and returns what the clipboard holds after that. This is the one
 * way to see that the stored time outlives a crash and that a starting window reaches the clipboard.
 */
async function crashAndStartAgain(setup, name) {
  const prepared = prepare(setup, name, {});
  const { work, token, helperLog } = prepared;
  let code = openWindow(setup, work);
  try {
    const ready = await copied(name, prepared);
    // The extension host first: it runs the shutdown code when it sees the rest of VS Code go
    process.kill(ready.pid, "SIGKILL");
    killWindow(code);
    await until("end of VS Code", 30000, () => ended(code) && !alive(ready.pid));
    await pause(2000);
    assert.doesNotMatch(read(helperLog), /deactivate started/, "the shutdown code ran, so this was no crash");
    assert.strictEqual(describe(clipboard.read(), token), "the token", "the token was gone before the next start");

    fs.writeFileSync(path.join(work, "again"), "");
    code = openWindow(setup, work);
    await until("next start of Tunnelfy", 120000, () => {
      assert.ok(!read(helperLog).includes("failed:"), "the helper failed");
      return read(helperLog).includes("started again");
    });
    say(`${name}: Tunnelfy started again ${Date.now() - ready.copiedAt} ms after the copy`);
    let held = clipboard.read();
    for (const end = Date.now() + TIMEOUT_MS + 15000; held === token && Date.now() < end; ) {
      await pause(500);
      held = clipboard.read();
    }
    say(`${name}: clipboard afterwards: ${describe(held, token)}, ${Date.now() - ready.copiedAt} ms after the copy`);
    return { held, token };
  } finally {
    sayHelperLog(name, helperLog);
    killWindow(code);
    await pause(2000);
  }
}

async function main() {
  assert.ok(WINDOWS || process.platform === "darwin", `no real clipboard check on ${process.platform}`);
  // Short on macOS: VS Code puts a socket in there
  const work = fs.mkdtempSync(path.join(WINDOWS ? os.tmpdir() : "/tmp", "tfc-"));
  const setup = { work };

  const scenarios = {
    "clipboard works outside VS Code": async () => {
      clipboard.write("made-up text");
      assert.strictEqual(clipboard.read(), "made-up text");
      clipboard.write("");
      assert.strictEqual(clipboard.read(), "");
    },
    "a copied token is gone after the window closes": async () => {
      const { held, token } = await closeWindow(setup, "closed", {});
      assert.strictEqual(describe(held, token), "empty");
    },
    "an earlier copied token is cleared too": async () => {
      const earlierToken = madeUpToken("earlier");
      const { held } = await closeWindow(setup, "earlier", { earlierToken, inBetween: earlierToken });
      assert.strictEqual(describe(held, earlierToken), "empty");
    },
    "something else on the clipboard stays": async () => {
      const { held } = await closeWindow(setup, "other", { inBetween: "made-up other text" });
      assert.strictEqual(held, "made-up other text");
    },
    "a copied token is gone after the window is reloaded": async () => {
      const { held, token } = await closeWindow(setup, "reloaded", { ending: "workbench.action.reloadWindow" });
      assert.strictEqual(describe(held, token), "empty");
    },
    "a copied token is gone after VS Code is quit": async () => {
      const { held, token } = await closeWindow(setup, "quit", { ending: "workbench.action.quit" });
      assert.strictEqual(describe(held, token), "empty");
    },
    "a token left by a crash is gone after the next start": async () => {
      const { held, token } = await crashAndStartAgain(setup, "crash");
      assert.strictEqual(describe(held, token), "empty");
    },
    ...(WINDOWS && {
      "with a child process to stop, the token is gone and the child too": async () => {
        const { held, token } = await closeWindow(setup, "child", { tunnel: true });
        assert.strictEqual(describe(held, token), "empty");
      },
      "a PowerShell that is still at work when the window is gone clears": async () => {
        const { held, token } = await closeWindow(setup, "slow", { powershellDelayMs: 8000 });
        assert.strictEqual(describe(held, token), "empty");
      },
    }),
    "control: without the clear at close the check fails": async () => {
      const { held, token } = await closeWindow(setup, "control", { clearAtClose: false });
      let failure;
      try {
        assert.strictEqual(describe(held, token), "empty");
      } catch (error) {
        failure = `expected "${error.expected}", found "${error.actual}"`;
      }
      assert.ok(failure, "the check passed with the clear at close switched off");
      say(`control: the check failed as it should: ${failure}`);
      assert.strictEqual(describe(held, token), "the token");
    },
  };

  say(`system ${process.platform} ${os.release()}, processor ${process.arch}`);
  assert.strictEqual(Object.keys(scenarios).length, EXPECTED_SCENARIOS, "the number of scenarios");
  const failed = [];
  try {
    setup.stub = buildStub(work);
    setup.extension = buildExtension(work);
    setup.vscode = await downloadVSCode();
    for (const [name, scenario] of Object.entries(scenarios)) {
      try {
        await scenario();
        say(`ok: ${name}`);
      } catch (error) {
        failed.push(name);
        say(`FAILED: ${name}: ${error.message}`);
        // Nothing after it means anything on a clipboard that does not work
        if (name === Object.keys(scenarios)[0]) {
          break;
        }
      }
    }
  } finally {
    clipboard.write("");
  }
  if (failed.length > 0) {
    throw new Error(`${failed.length} of ${Object.keys(scenarios).length} failed`);
  }
  say(`PASSED: ${Object.keys(scenarios).length} of ${Object.keys(scenarios).length}`);
}

main().then(
  () => process.exit(0),
  (error) => {
    say(`FAILED: ${error.message}`);
    process.exit(1);
  },
);
