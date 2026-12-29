import * as assert from "assert";
import * as sinon from "sinon";
import {
  TunnelProcessRegistry,
  TunnelAlreadyRunningError,
  MAX_HOST_PROBE_ATTEMPTS,
  OWNED_TUNNELS_KEY,
  OwnedTunnelRecord,
  RegistryEvent,
  StartRequest,
} from "../../services/cloudflared/TunnelProcessRegistry";
import { ProbeResult } from "../../services/cloudflared/processIdentity";
import { TestMemento } from "./testUtils";
import {
  createFakeKill,
  createFakeSpawn,
  createRecordingLogger,
  FakeChild,
  FakeKill,
  FakeSpawn,
  LoggedLine,
  tick,
  wait,
} from "./fakeProcess";

const SECRET = "secret-tunnel-token-value";
/** Simulated extension-host pids and start times, one per VS Code window */
const HOST_PID = 4242;
const HOST_START = new Date(2026, 8, 24, 8, 0, 0).getTime();
const HOST_B_PID = 4343;
const HOST_B_START = new Date(2026, 8, 24, 8, 30, 0).getTime();

suite("TunnelProcessRegistry Test Suite", () => {
  let memento: TestMemento;
  let spawn: FakeSpawn;
  let kill: FakeKill;
  let lines: LoggedLine[];
  let events: RegistryEvent[];
  let probeAnswers: Map<number, ProbeResult | ProbeResult[]>;
  let probeCalls: number[];
  let clock: number;
  let registry: TunnelProcessRegistry;

  const probe = async (pid: number): Promise<ProbeResult> => {
    probeCalls.push(pid);
    const answer = probeAnswers.get(pid);
    if (Array.isArray(answer)) {
      return answer.length > 1 ? answer.shift()! : answer[0];
    }
    return answer ?? { state: "dead" };
  };

  function makeRegistry(
    overrides: { platform?: NodeJS.Platform; probe?: typeof probe; ownerPid?: number; now?: () => number } = {},
  ) {
    const { logger, lines: logged } = createRecordingLogger();
    lines = logged;
    const reg = new TunnelProcessRegistry({
      memento,
      logger,
      spawn: spawn.spawn,
      kill: kill.kill,
      probe: overrides.probe ?? probe,
      platform: overrides.platform ?? "linux",
      pollIntervalMs: 5,
      ownerPid: overrides.ownerPid ?? HOST_PID,
      now: overrides.now,
    });
    reg.onDidChange((event) => events.push(event));
    return reg;
  }

  function request(tunnelId: string, extra: Partial<StartRequest> = {}): StartRequest {
    return {
      tunnelId,
      kind: "named",
      target: "http://localhost:8080",
      command: "/usr/local/bin/cloudflared",
      args: ["tunnel", "--url", "http://localhost:8080", "run"],
      env: { PATH: "/usr/bin", TUNNEL_TOKEN: SECRET },
      onOutput: () => {},
      ...extra,
    };
  }

  function persisted(): OwnedTunnelRecord[] {
    return memento.get<OwnedTunnelRecord[]>(OWNED_TUNNELS_KEY) ?? [];
  }

  function childFor(tunnelId: string): FakeChild {
    const record = registry.list().find((r) => r.tunnelId === tunnelId);
    const child = spawn.children.find((c) => c.pid === record?.pid);
    assert.ok(child, `no child for ${tunnelId}`);
    return child;
  }

  setup(() => {
    memento = new TestMemento();
    spawn = createFakeSpawn();
    kill = createFakeKill(() => spawn.children);
    events = [];
    probeAnswers = new Map();
    probeAnswers.set(HOST_PID, { state: "alive", executable: "code", startTimeMs: HOST_START });
    probeCalls = [];
    clock = Date.now();
    registry = makeRegistry();
  });

  teardown(() => registry.dispose());

  suite("start and record (1.1-1.5, 6.1, 8.1, 9.1, 9.2)", () => {
    test("records and persists the tunnel and its owning window on spawn, never the env or token", async () => {
      const owned = await registry.start(request("t1"));
      await registry.flush();

      assert.strictEqual(spawn.children.length, 1);
      const child = spawn.children[0];
      assert.deepStrictEqual(child.options.stdio, ["ignore", "pipe", "pipe"]);
      assert.strictEqual(child.options.env?.TUNNEL_TOKEN, SECRET, "env must reach the child");
      assert.ok(!child.args.includes(SECRET), "token on argv");

      assert.ok(owned.record.startedAt >= clock && owned.record.startedAt <= Date.now(), "startedAt not taken at spawn");
      assert.deepStrictEqual(owned.record, {
        tunnelId: "t1",
        pid: child.pid,
        startedAt: owned.record.startedAt,
        kind: "named",
        target: "http://localhost:8080",
        ownerPid: HOST_PID,
        ownerStartedAt: HOST_START,
      });
      assert.deepStrictEqual(persisted(), [owned.record]);
      assert.ok(!JSON.stringify(persisted()).includes(SECRET), "token persisted");
      assert.ok(!lines.some((l) => l.message.includes(SECRET)), "token logged");
      assert.strictEqual(registry.isOwned("t1"), true);
      assert.strictEqual(registry.isAdopted("t1"), false);
      assert.deepStrictEqual(events.map((e) => e.type), ["start"]);
    });

    test("records the target without its password, and starts the child as asked (TUNNEL-117)", async () => {
      const target = "http://admin:made-up-recorded@localhost:8080";
      const args = ["tunnel", "--url", target, "run"];

      const owned = await registry.start(request("t1", { target, args }));
      await registry.flush();

      const clean = "http://[redacted]@localhost:8080";
      assert.deepStrictEqual(spawn.children[0].args, args);
      assert.strictEqual(owned.record.target, clean);
      assert.deepStrictEqual(registry.list().map((r) => r.target), [clean]);
      assert.deepStrictEqual(persisted().map((r) => r.target), [clean]);
      assert.ok(!JSON.stringify([persisted(), events, lines]).includes("made-up-recorded"));
    });

    test("forwards stdout and stderr chunks to onOutput", async () => {
      const chunks: string[] = [];
      await registry.start(request("t1", { onOutput: (chunk, source) => chunks.push(`${source}:${chunk}`) }));
      const child = spawn.children[0];
      child.write("hello", "stdout");
      child.write("oops", "stderr");
      assert.deepStrictEqual(chunks, ["stdout:hello", "stderr:oops"]);
    });

    test("exit removes the record from memory and globalState and fires stop", async () => {
      const exits: Array<number | null> = [];
      await registry.start(request("t1", { onExit: (code) => exits.push(code) }));
      spawn.children[0].exit(1);
      await registry.flush();

      assert.strictEqual(registry.isOwned("t1"), false);
      assert.deepStrictEqual(persisted(), []);
      assert.deepStrictEqual(events.map((e) => e.type), ["start", "stop"]);
      assert.deepStrictEqual(exits, [1]);
    });

    test("an error before spawn rejects, records nothing and fires error", async () => {
      spawn.queue.push("error");
      await assert.rejects(registry.start(request("t1")), /ENOENT/);
      await registry.flush();
      assert.strictEqual(registry.isOwned("t1"), false);
      assert.strictEqual(memento.get(OWNED_TUNNELS_KEY), undefined);
      assert.deepStrictEqual(events.map((e) => e.type), ["error"]);
    });

    test("a spawn with no pid, or a throwing spawn, records nothing", async () => {
      spawn.queue.push("no-pid", "throw");
      await assert.rejects(registry.start(request("t1")), /without a pid/);
      await assert.rejects(registry.start(request("t1")), /EACCES/);
      await registry.flush();
      assert.strictEqual(registry.isOwned("t1"), false);
      assert.strictEqual(memento.get(OWNED_TUNNELS_KEY), undefined);
      assert.deepStrictEqual(events.map((e) => e.type), ["error", "error"]);
      // The id is free again after a failed start
      await registry.start(request("t1"));
      assert.strictEqual(registry.isOwned("t1"), true);
    });

    test("reserve throws synchronously for a reserved or owned id, and release frees it", async () => {
      const release = registry.reserve("t1");
      assert.throws(() => registry.reserve("t1"), TunnelAlreadyRunningError);
      release();
      release(); // idempotent
      const again = registry.reserve("t1");
      again();

      await registry.start(request("t2"));
      assert.throws(() => registry.reserve("t2"), /already running or starting/);
      await assert.rejects(registry.start(request("t2")), TunnelAlreadyRunningError);
      assert.strictEqual(spawn.children.length, 1);
    });

    test("a second start while the first is in flight spawns once", async () => {
      const first = registry.start(request("t1"));
      await assert.rejects(registry.start(request("t1")), TunnelAlreadyRunningError);
      await first;
      assert.strictEqual(spawn.children.length, 1);
    });

    test("load discards malformed entries and warns without their contents", async () => {
      const good: OwnedTunnelRecord = {
        tunnelId: "good", pid: 101, startedAt: 1000, kind: "quick", target: "http://localhost:1",
      };
      await memento.update(OWNED_TUNNELS_KEY, [
        good,
        { tunnelId: "leaky-id-value", pid: -4, startedAt: 1, kind: "named", target: "x" },
        { tunnelId: "t", pid: 5, startedAt: 1, kind: "weird", target: "x" },
        { ...good, tunnelId: "extra", token: SECRET },
        "garbage",
        null,
      ]);
      const loaded = await registry.load();
      assert.deepStrictEqual(loaded.map((r) => r.tunnelId), ["good", "extra"]);
      assert.ok(!JSON.stringify(persisted()).includes(SECRET), "extra fields kept");
      assert.deepStrictEqual(persisted().map((r) => r.tunnelId), ["good", "extra"]);
      const warning = lines.find((l) => l.level === "warn");
      assert.ok(warning && /Discarded 4 malformed/.test(warning.message), "no warning");
      assert.ok(!lines.some((l) => l.message.includes("leaky-id-value") || l.message.includes(SECRET)));

      await memento.update(OWNED_TUNNELS_KEY, { not: "an array" });
      assert.deepStrictEqual(await registry.load(), []);
      assert.deepStrictEqual(persisted(), []);
    });
  });

  suite("stop and stopAll (3.1, 3.3, 3.4, 7.2, 7.3)", () => {
    test("not-owned sends no signal", async () => {
      const result = await registry.stop("nobody");
      assert.deepStrictEqual(result, { tunnelId: "nobody", outcome: "not-owned" });
      assert.strictEqual(kill.calls.length, 0);
    });

    test("SIGTERMs only the recorded pid and reports stopped", async () => {
      await registry.start(request("t1"));
      await registry.start(request("t2"));
      const pid = childFor("t1").pid;
      const result = await registry.stop("t1", 1000);
      await registry.flush();

      assert.strictEqual(result.outcome, "stopped");
      assert.deepStrictEqual(kill.calls, [{ pid, signal: "SIGTERM" }]);
      assert.strictEqual(registry.isOwned("t1"), false);
      assert.strictEqual(registry.isOwned("t2"), true);
      assert.deepStrictEqual(persisted().map((r) => r.tunnelId), ["t2"]);
    });

    test("force-kills a child that ignores SIGTERM", async () => {
      kill.ignore.add("SIGTERM");
      await registry.start(request("t1"));
      const result = await registry.stop("t1", 200);
      assert.strictEqual(result.outcome, "stopped");
      assert.deepStrictEqual(kill.calls.map((c) => c.signal), ["SIGTERM", "SIGKILL"]);
    });

    test("uses a plain kill on win32", async () => {
      registry.dispose();
      registry = makeRegistry({ platform: "win32" });
      await registry.start(request("t1"));
      const result = await registry.stop("t1", 500);
      assert.strictEqual(result.outcome, "stopped");
      assert.deepStrictEqual(kill.calls.map((c) => c.signal), [undefined]);
    });

    test("a kill error gives failed with the reason and keeps the record", async () => {
      await registry.start(request("t1"));
      kill.throwCode = "EPERM";
      const result = await registry.stop("t1", 200);
      await registry.flush();
      assert.deepStrictEqual(result, { tunnelId: "t1", outcome: "failed", reason: "kill-error: EPERM" });
      assert.strictEqual(registry.isOwned("t1"), true);
      assert.strictEqual(persisted().length, 1);
    });

    test("a child that survives SIGKILL stays recorded (7.3)", async () => {
      kill.ignore.add("SIGTERM");
      kill.ignore.add("SIGKILL");
      await registry.start(request("t1"));
      const result = await registry.stop("t1", 100);
      await registry.flush();
      assert.deepStrictEqual(result, { tunnelId: "t1", outcome: "failed", reason: "still-running-after-kill" });
      assert.strictEqual(persisted().length, 1);
    });

    test("stopAll stops every tunnel concurrently under one deadline", async () => {
      kill.ignore.add("SIGTERM");
      kill.ignore.add("SIGKILL");
      for (const id of ["a", "b", "c"]) {
        await registry.start(request(id));
      }
      const started = Date.now();
      const results = await registry.stopAll(300);
      const elapsed = Date.now() - started;
      await registry.flush();

      // Every tunnel is asked to stop before any stop has to escalate
      assert.deepStrictEqual(
        kill.calls.slice(0, 3).map((c) => c.signal),
        ["SIGTERM", "SIGTERM", "SIGTERM"],
        "a stop waited for another",
      );
      assert.ok(elapsed < 600, `stopAll took ${elapsed} ms, expected one 300 ms deadline, not three`);
      assert.deepStrictEqual(results.map((r) => r.outcome), ["failed", "failed", "failed"]);
      assert.strictEqual(persisted().length, 3, "unconfirmed records must stay persisted");
    });

    test("stopAll reports stopped for children that exit", async () => {
      for (const id of ["a", "b", "c"]) {
        await registry.start(request(id));
      }
      const results = await registry.stopAll(1000);
      await registry.flush();
      assert.deepStrictEqual(results.map((r) => r.outcome), ["stopped", "stopped", "stopped"]);
      assert.deepStrictEqual(persisted(), []);
    });
  });

  suite("reconcile and adopted records (2.1-2.4, 2.6, 3.2)", () => {
    const START = new Date(2026, 8, 24, 12, 0, 0).getTime();

    async function seed(...records: Array<Partial<OwnedTunnelRecord>>): Promise<void> {
      await memento.update(
        OWNED_TUNNELS_KEY,
        records.map((r, i) => ({
          tunnelId: `old-${i}`,
          pid: 500 + i,
          startedAt: START,
          kind: "named",
          target: "http://localhost:8080",
          ...r,
        })),
      );
    }

    test("a dead pid is dropped", async () => {
      await seed({ pid: 500 });
      probeAnswers.set(500, { state: "dead" });
      await registry.reconcile();
      assert.strictEqual(registry.isOwned("old-0"), false);
      assert.deepStrictEqual(persisted(), []);
      assert.strictEqual(kill.calls.length, 0);
    });

    test("a pid reused by another program is dropped and never signalled", async () => {
      await seed({ pid: 500 });
      probeAnswers.set(500, { state: "alive", executable: "node", startTimeMs: START });
      await registry.reconcile();
      assert.strictEqual(registry.isOwned("old-0"), false);
      assert.deepStrictEqual(persisted(), []);
      assert.deepStrictEqual(await registry.stop("old-0"), { tunnelId: "old-0", outcome: "not-owned" });
      assert.strictEqual(kill.calls.length, 0);
    });

    test("a pid reused by a later cloudflared is dropped and never signalled", async () => {
      await seed({ pid: 500 });
      probeAnswers.set(500, { state: "alive", executable: "cloudflared", startTimeMs: START + 60_000 });
      await registry.reconcile();
      assert.strictEqual(registry.isOwned("old-0"), false);
      assert.deepStrictEqual(persisted(), []);
      assert.strictEqual(kill.calls.length, 0);
    });

    test("an inconclusive probe keeps no claim and sends no signal", async () => {
      await seed({ pid: 500 });
      probeAnswers.set(500, { state: "unknown" });
      await registry.reconcile();
      assert.strictEqual(registry.isOwned("old-0"), false);
      assert.deepStrictEqual(persisted(), []);
      assert.strictEqual(kill.calls.length, 0);
      assert.ok(lines.some((l) => l.level === "warn" && l.message.includes("500")));
    });

    test("a verified record is adopted, then stopped after re-verification", async () => {
      await seed({ pid: 500, kind: "quick", tunnelId: "quick-8080-1" });
      probeAnswers.set(500, [
        { state: "alive", executable: "cloudflared.exe", startTimeMs: START + 900 }, // reconcile
        { state: "alive", executable: "cloudflared", startTimeMs: START + 900 }, // stop: re-verify
        { state: "dead" }, // stop: after SIGTERM
      ]);
      await registry.reconcile();
      assert.strictEqual(registry.isOwned("quick-8080-1"), true);
      assert.strictEqual(registry.isAdopted("quick-8080-1"), true);
      assert.deepStrictEqual(events.map((e) => [e.type, e.type === "error" ? undefined : e.adopted]), [["start", true]]);

      const result = await registry.stop("quick-8080-1", 500);
      await registry.flush();
      assert.strictEqual(result.outcome, "stopped");
      assert.deepStrictEqual(kill.calls, [{ pid: 500, signal: "SIGTERM" }]);
      assert.strictEqual(registry.isOwned("quick-8080-1"), false);
      assert.deepStrictEqual(persisted(), []);
    });

    test("an adopted record that fails re-verification at stop is not signalled", async () => {
      await seed({ pid: 500 });
      probeAnswers.set(500, [
        { state: "alive", executable: "cloudflared", startTimeMs: START },
        { state: "alive", executable: "bash", startTimeMs: START + 99_000 },
      ]);
      await registry.reconcile();
      assert.strictEqual(registry.isOwned("old-0"), true);
      const result = await registry.stop("old-0", 500);
      assert.deepStrictEqual(result, { tunnelId: "old-0", outcome: "failed", reason: "identity-mismatch" });
      assert.strictEqual(kill.calls.length, 0);
      assert.strictEqual(registry.isOwned("old-0"), false);
    });

    test("an adopted record whose probe is inconclusive at stop is not signalled", async () => {
      await seed({ pid: 500 });
      probeAnswers.set(500, [
        { state: "alive", executable: "cloudflared", startTimeMs: START },
        { state: "unknown" },
      ]);
      await registry.reconcile();
      const result = await registry.stop("old-0", 300);
      assert.deepStrictEqual(result, { tunnelId: "old-0", outcome: "failed", reason: "identity-unverified" });
      assert.strictEqual(kill.calls.length, 0);
      assert.strictEqual(registry.isOwned("old-0"), true);
    });

    test("an adopted record that ignores SIGTERM is force-killed only while still verified", async () => {
      await seed({ pid: 500 });
      const alive: ProbeResult = { state: "alive", executable: "cloudflared", startTimeMs: START };
      const signalled: string[] = [];
      kill.kill = (pid, signal) => {
        kill.calls.push({ pid, signal });
        signalled.push(String(signal));
      };
      registry.dispose();
      registry = makeRegistry({
        probe: async (pid) => {
          probeCalls.push(pid);
          return signalled.includes("SIGKILL") ? { state: "dead" } : alive;
        },
      });
      await registry.reconcile();
      const result = await registry.stop("old-0", 200);
      assert.strictEqual(result.outcome, "stopped");
      assert.deepStrictEqual(kill.calls.map((c) => [c.pid, c.signal]), [[500, "SIGTERM"], [500, "SIGKILL"]]);
    });

    test("an adopted record whose post-SIGTERM re-check is a mismatch is never force-killed", async () => {
      await seed({ pid: 500 });
      const alive: ProbeResult = { state: "alive", executable: "cloudflared", startTimeMs: START };
      const reused: ProbeResult = { state: "alive", executable: "bash", startTimeMs: START + 99_000 };
      kill.ignore.add("SIGTERM");
      probeAnswers.set(500, [alive, alive, reused]); // reconcile, stop re-verify, post-SIGTERM poll
      await registry.reconcile();
      const result = await registry.stop("old-0", 200);
      await registry.flush();
      assert.deepStrictEqual(result, { tunnelId: "old-0", outcome: "stopped" });
      assert.deepStrictEqual(kill.calls, [{ pid: 500, signal: "SIGTERM" }], "SIGKILL sent to a reused pid");
      assert.strictEqual(registry.isOwned("old-0"), false);
    });

    test("an adopted record whose post-SIGTERM re-check is inconclusive is never force-killed", async () => {
      await seed({ pid: 500 });
      const alive: ProbeResult = { state: "alive", executable: "cloudflared", startTimeMs: START };
      kill.ignore.add("SIGTERM");
      probeAnswers.set(500, [alive, alive, { state: "unknown" }]); // then unknown on every poll
      await registry.reconcile();
      const result = await registry.stop("old-0", 200);
      assert.deepStrictEqual(result, { tunnelId: "old-0", outcome: "failed", reason: "identity-unverified" });
      assert.deepStrictEqual(kill.calls, [{ pid: 500, signal: "SIGTERM" }], "SIGKILL sent to an unverified pid");
      assert.strictEqual(registry.isOwned("old-0"), true);
    });

    test("a probe that throws is logged with the pid and the root error", async () => {
      await seed({ pid: 500 });
      registry.dispose();
      registry = makeRegistry({
        probe: async (pid) => {
          if (pid === HOST_PID) {
            return { state: "alive", executable: "code", startTimeMs: HOST_START };
          }
          throw new Error("probe exploded");
        },
      });
      await registry.reconcile();
      assert.ok(
        lines.some((l) => l.level === "warn" && l.message.includes("pid 500") && l.message.includes("probe exploded")),
        "root error not logged",
      );
    });

    test("reconcile never throws, even when the probe does", async () => {
      await seed({ pid: 500 });
      registry.dispose();
      registry = makeRegistry({ probe: async () => { throw new Error("probe exploded"); } });
      await registry.reconcile();
      assert.strictEqual(registry.isOwned("old-0"), false);
      assert.strictEqual(kill.calls.length, 0);
    });

    test("records this session owns are left alone by reconcile", async () => {
      await registry.start(request("t1"));
      await registry.flush();
      await registry.reconcile();
      await tick();
      assert.strictEqual(registry.isOwned("t1"), true);
      assert.strictEqual(persisted().length, 1);
      assert.ok(!probeCalls.includes(childFor("t1").pid!), "own child probed");
      await wait(1);
    });
  });

  suite("per-window ownership in a shared globalState (design amendment 2026-09-26)", () => {
    const START = new Date(2026, 8, 24, 12, 0, 0).getTime();
    let hostB: TunnelProcessRegistry;
    let hostBLines: LoggedLine[];

    /** Window A (HOST_PID) starts a tunnel; the probe reports its child as the live cloudflared. */
    async function hostAStarts(tunnelId = "t1"): Promise<OwnedTunnelRecord> {
      await registry.start(request(tunnelId));
      await registry.flush();
      const record = persisted().find((r) => r.tunnelId === tunnelId)!;
      probeAnswers.set(record.pid, { state: "alive", executable: "cloudflared", startTimeMs: record.startedAt });
      kill.ignore.add("SIGTERM");
      kill.ignore.add("SIGKILL");
      return record;
    }

    function makeHostB(): TunnelProcessRegistry {
      const aLines = lines;
      const reg = makeRegistry({ ownerPid: HOST_B_PID });
      hostBLines = lines;
      lines = aLines;
      return reg;
    }

    setup(() => {
      probeAnswers.set(HOST_B_PID, { state: "alive", executable: "code", startTimeMs: HOST_B_START });
      hostB = makeHostB();
    });

    teardown(() => hostB.dispose());

    test("window B does not adopt, list or stop window A's live tunnel", async () => {
      const record = await hostAStarts();
      await hostB.reconcile();
      await hostB.flush();
      assert.strictEqual(hostB.isOwned("t1"), false, "adopted another window's live tunnel");
      assert.deepStrictEqual(hostB.list(), []);
      assert.deepStrictEqual(await hostB.stop("t1"), { tunnelId: "t1", outcome: "not-owned" });
      assert.deepStrictEqual(persisted(), [record], "another window's record was rewritten or dropped");
      assert.ok(!probeCalls.includes(record.pid), "window B probed a tunnel it does not own");
      assert.strictEqual(kill.calls.length, 0);
    });

    test("window B's stopAll sends no signal to window A's child", async () => {
      const record = await hostAStarts();
      await hostB.reconcile();
      assert.deepStrictEqual(await hostB.stopAll(200), []);
      assert.strictEqual(kill.calls.length, 0, "window B signalled window A's child");
      assert.strictEqual(registry.isOwned("t1"), true);
      assert.deepStrictEqual(persisted(), [record]);
    });

    test("window B adopts the tunnel once window A is gone, and records itself as owner", async () => {
      const record = await hostAStarts();
      await hostB.reconcile();
      assert.strictEqual(hostB.isOwned("t1"), false);

      probeAnswers.set(HOST_PID, { state: "dead" });
      await hostB.reconcile();
      await hostB.flush();
      assert.strictEqual(hostB.isAdopted("t1"), true, "orphaned tunnel not adopted");
      const rewritten = { ...record, ownerPid: HOST_B_PID, ownerStartedAt: HOST_B_START };
      assert.deepStrictEqual(persisted(), [rewritten]);
      assert.deepStrictEqual(hostB.list(), [rewritten]);
      assert.strictEqual(kill.calls.length, 0);
    });

    test("a window whose pid was reused by a later process no longer owns its tunnel", async () => {
      await hostAStarts();
      probeAnswers.set(HOST_PID, { state: "alive", executable: "code", startTimeMs: HOST_START + 3_600_000 });
      await hostB.reconcile();
      assert.strictEqual(hostB.isAdopted("t1"), true);
    });

    test("a legacy record with no owner is still adopted", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [
        { tunnelId: "legacy", pid: 600, startedAt: START, kind: "named", target: "http://localhost:8080" },
      ]);
      probeAnswers.set(600, { state: "alive", executable: "cloudflared", startTimeMs: START });
      await hostB.reconcile();
      await hostB.flush();
      assert.strictEqual(hostB.isAdopted("legacy"), true, "legacy record not adopted");
      assert.deepStrictEqual(persisted(), [
        {
          tunnelId: "legacy",
          pid: 600,
          startedAt: START,
          kind: "named",
          target: "http://localhost:8080",
          ownerPid: HOST_B_PID,
          ownerStartedAt: HOST_B_START,
        },
      ]);
    });

    // Records that earlier versions wrote, with the password in them
    const oldRecord = (tunnelId: string, pid: number, owner: Partial<OwnedTunnelRecord> = {}) => ({
      tunnelId, pid, startedAt: START, kind: "named" as const,
      target: "http://admin:made-up-old@localhost:8080", ...owner,
    });

    test("an adopted record from an earlier version is shown and saved without its password (TUNNEL-117)", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [oldRecord("legacy", 600)]);
      probeAnswers.set(600, { state: "alive", executable: "cloudflared", startTimeMs: START });

      await hostB.reconcile();
      await hostB.flush();

      assert.strictEqual(hostB.isAdopted("legacy"), true);
      assert.deepStrictEqual(hostB.list().map((r) => r.target), ["http://[redacted]@localhost:8080"]);
      assert.deepStrictEqual(persisted().map((r) => r.target), ["http://[redacted]@localhost:8080"]);
    });

    test("an earlier version's password is removed from another window's record too (TUNNEL-117)", async () => {
      const record = oldRecord("t1", 700, { ownerPid: HOST_PID, ownerStartedAt: HOST_START });
      await memento.update(OWNED_TUNNELS_KEY, [record]);

      await hostB.reconcile();
      await hostB.flush();

      assert.strictEqual(hostB.isOwned("t1"), false);
      assert.deepStrictEqual(persisted(), [{ ...record, target: "http://[redacted]@localhost:8080" }]);
    });

    for (const [neighbour, others] of [
      ["a record without one", []],
      ["entries that are no records", [null, { ...oldRecord("no-pid", 703), pid: "703" }]],
    ] as const) {
      test(`a password is removed when its record stands next to ${neighbour} (TUNNEL-117)`, async () => {
        const clean = { ...oldRecord("clean", 701, { ownerPid: HOST_PID }), target: "http://localhost:3000" };
        const old = oldRecord("old", 702, { ownerPid: HOST_PID });
        await memento.update(OWNED_TUNNELS_KEY, [...others, clean, old]);

        const loaded = await hostB.load();

        const expected = [clean, { ...old, target: "http://[redacted]@localhost:8080" }];
        assert.deepStrictEqual(loaded, expected);
        assert.deepStrictEqual(persisted(), expected);
        assert.ok(!JSON.stringify(hostBLines).includes("made-up-old"), JSON.stringify(hostBLines));
      });
    }

    test("records without a password are not written again at the next start (TUNNEL-117)", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [oldRecord("t1", 700, { ownerPid: HOST_PID })]);
      await hostB.load();
      const update = sinon.spy(memento, "update");

      const next = makeHostB();
      await next.load();
      next.dispose();

      assert.strictEqual(update.callCount, 0);
    });

    test("the clean-up keeps a record that is added while it runs (TUNNEL-117)", async () => {
      const old = oldRecord("old", 702, { ownerPid: HOST_PID });
      const added = { ...oldRecord("added", 704, { ownerPid: HOST_PID }), target: "http://localhost:3000" };
      await memento.update(OWNED_TUNNELS_KEY, [old]);

      const loading = hostB.load();
      await memento.update(OWNED_TUNNELS_KEY, [old, added]);
      await loading;

      assert.deepStrictEqual(persisted().map((r) => r.tunnelId), ["old", "added"]);
    });

    test("an owner probe that is inconclusive leaves the record alone and unclaimed", async () => {
      const record = await hostAStarts();
      probeAnswers.set(HOST_PID, { state: "unknown" });
      await hostB.reconcile();
      await hostB.flush();
      assert.strictEqual(hostB.isOwned("t1"), false, "claimed a tunnel whose owner is undecidable");
      assert.deepStrictEqual(await hostB.stopAll(200), []);
      assert.strictEqual(kill.calls.length, 0);
      assert.deepStrictEqual(persisted(), [record], "record of an undecidable owner was dropped");
      assert.ok(hostBLines.some((l) => l.level === "warn" && l.message.includes(`pid ${HOST_PID}`)));
    });

    test("an owner recorded by pid alone is undecidable while that pid is alive", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [
        { tunnelId: "t9", pid: 700, startedAt: START, kind: "named", target: "x", ownerPid: HOST_PID },
      ]);
      probeAnswers.set(700, { state: "alive", executable: "cloudflared", startTimeMs: START });
      await hostB.reconcile();
      assert.strictEqual(hostB.isOwned("t9"), false);
      assert.strictEqual(persisted().length, 1);
    });

    test("window B starting the same tunnel id keeps window A's record", async () => {
      const record = await hostAStarts();
      await hostB.start(request("t1"));
      await hostB.flush();
      const records = persisted();
      assert.strictEqual(records.length, 2);
      assert.deepStrictEqual(records[0], record);
      assert.strictEqual(records[1].ownerPid, HOST_B_PID);
    });
  });

  suite("ownership edge cases (TUNNEL-89)", () => {
    const START = new Date(2026, 8, 24, 12, 0, 0).getTime();
    /** A window that has since closed */
    const DEAD_OWNER_PID = 4141;
    const DEAD_OWNER_START = new Date(2026, 8, 24, 7, 0, 0).getTime();
    const HOST_C_PID = 4444;
    const HOST_C_START = new Date(2026, 8, 24, 9, 0, 0).getTime();
    const extra: TunnelProcessRegistry[] = [];

    function orphan(tunnelId: string, pid: number): OwnedTunnelRecord {
      return {
        tunnelId,
        pid,
        startedAt: START,
        kind: "named",
        target: "http://localhost:8080",
        ownerPid: DEAD_OWNER_PID,
        ownerStartedAt: DEAD_OWNER_START,
      };
    }

    /** Another window on the same globalState, with its own log */
    function makeWindow(ownerPid: number): { reg: TunnelProcessRegistry; lines: LoggedLine[] } {
      const saved = lines;
      const reg = makeRegistry({ ownerPid });
      const windowLines = lines;
      lines = saved;
      extra.push(reg);
      return { reg, lines: windowLines };
    }

    setup(() => {
      probeAnswers.set(DEAD_OWNER_PID, { state: "dead" });
      probeAnswers.set(HOST_B_PID, { state: "alive", executable: "code", startTimeMs: HOST_B_START });
      probeAnswers.set(HOST_C_PID, { state: "alive", executable: "code", startTimeMs: HOST_C_START });
    });

    teardown(() => {
      extra.splice(0).forEach((reg) => reg.dispose());
    });

    test("(1) two verified orphans with one tunnel id are both tracked and both stopped", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [orphan("t1", 500), orphan("t1", 501)]);
      for (const pid of [500, 501]) {
        probeAnswers.set(pid, [
          { state: "alive", executable: "cloudflared", startTimeMs: START }, // reconcile
          { state: "alive", executable: "cloudflared", startTimeMs: START }, // stop: re-verify
          { state: "dead" }, // stop: after SIGTERM
        ]);
      }
      await registry.reconcile();
      await registry.flush();

      assert.deepStrictEqual(
        registry.list().map((r) => r.pid).sort(),
        [500, 501],
        "a verified live orphan with a duplicate tunnel id was dropped untracked",
      );
      assert.deepStrictEqual(
        persisted().map((r) => [r.pid, r.ownerPid]).sort(),
        [[500, HOST_PID], [501, HOST_PID]],
      );
      assert.deepStrictEqual(events.filter((e) => e.type === "start").length, 2);
      assert.strictEqual(kill.calls.length, 0);

      const result = await registry.stop("t1", 500);
      await registry.flush();
      assert.deepStrictEqual(result, { tunnelId: "t1", outcome: "stopped" });
      assert.deepStrictEqual(
        kill.calls.map((c) => [c.pid, c.signal]).sort(),
        [[500, "SIGTERM"], [501, "SIGTERM"]],
        "both processes of the tunnel id must be stopped",
      );
      assert.strictEqual(registry.isOwned("t1"), false);
      assert.deepStrictEqual(persisted(), []);
      assert.deepStrictEqual(events.filter((e) => e.type === "stop").length, 1, "stop announced once, after the last process");
    });

    test("(1) stopping a tunnel id reports the failure of any of its processes", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [orphan("t1", 500), orphan("t1", 501)]);
      probeAnswers.set(500, [
        { state: "alive", executable: "cloudflared", startTimeMs: START },
        { state: "alive", executable: "cloudflared", startTimeMs: START },
        { state: "dead" },
      ]);
      probeAnswers.set(501, [
        { state: "alive", executable: "cloudflared", startTimeMs: START },
        { state: "unknown" },
      ]);
      await registry.reconcile();
      const result = await registry.stop("t1", 300);
      assert.deepStrictEqual(result, { tunnelId: "t1", outcome: "failed", reason: "identity-unverified" });
      assert.deepStrictEqual(kill.calls, [{ pid: 500, signal: "SIGTERM" }], "signalled an unverified pid");
      assert.deepStrictEqual(registry.list().map((r) => r.pid), [501], "the unverified process must stay tracked");
      assert.strictEqual(events.filter((e) => e.type === "stop").length, 0);
    });

    test("(1) an orphan sharing the id of a tunnel this window started is adopted, not dropped", async () => {
      await registry.start(request("t1"));
      await registry.flush();
      const own = persisted()[0];
      await memento.update(OWNED_TUNNELS_KEY, [own, orphan("t1", 500)]);
      probeAnswers.set(500, { state: "alive", executable: "cloudflared", startTimeMs: START });
      await registry.reconcile();
      await registry.flush();
      assert.deepStrictEqual(registry.list().map((r) => r.pid).sort(), [own.pid, 500].sort());
      assert.strictEqual(persisted().length, 2);
      assert.strictEqual(registry.isAdopted("t1"), true, "an id with an adopted process reads as adopted");
    });

    test("(1) a process of the id adopted while a stop is in flight is stopped too", async () => {
      // A clock that moves 1 ms each time it is read: a slow machine cannot run the stop's
      // time out, and a stop that polls a process that never dies still reaches its deadline
      let time = START;
      registry.dispose();
      registry = makeRegistry({ now: () => time++ });
      kill.ignore.add("SIGTERM"); // the spawned child holds the stop open until SIGKILL
      await registry.start(request("t1"));
      await registry.flush();
      const own = persisted()[0];
      await memento.update(OWNED_TUNNELS_KEY, [own, orphan("t1", 500)]);
      probeAnswers.set(500, [
        { state: "alive", executable: "cloudflared", startTimeMs: START }, // reconcile
        { state: "alive", executable: "cloudflared", startTimeMs: START }, // stop: re-verify
        { state: "dead" }, // stop: after SIGTERM
      ]);

      const stopping = registry.stop("t1", 400);
      await registry.reconcile(); // adopts pid 500 mid-stop
      assert.deepStrictEqual(registry.list().map((r) => r.pid).sort(), [own.pid, 500].sort(), "not adopted mid-stop");
      const again = registry.stop("t1", 400);
      const [result, shared] = await Promise.all([stopping, again]);
      await registry.flush();

      const stillRunning = registry.isOwned("t1");
      assert.ok(
        (result.outcome === "stopped" && !stillRunning) || (result.outcome === "failed" && stillRunning),
        `stop reported ${result.outcome} while the id is ${stillRunning ? "still" : "no longer"} tracked`,
      );
      assert.deepStrictEqual(result, { tunnelId: "t1", outcome: "stopped" });
      assert.deepStrictEqual(shared, result);
      assert.ok(kill.calls.some((c) => c.pid === 500 && c.signal === "SIGTERM"), "the late process was not stopped");
      assert.ok(!kill.calls.some((c) => c.pid === 500 && c.signal === "SIGKILL"));
      assert.deepStrictEqual(persisted(), []);
      assert.strictEqual(events.filter((e) => e.type === "stop").length, 1);
    });

    test("(1) a process adopted mid-stop after the deadline is reported, never signalled", async () => {
      // The registry reads this clock, so the stop's time runs out when the test says so,
      // not when a timer happens to fire (Node can fire one just before its delay is up).
      // It also moves 1 ms each time it is read, so a stop that polls still ends
      let time = START;
      registry.dispose();
      registry = makeRegistry({ now: () => time++ });
      kill.ignore.add("SIGTERM");
      kill.ignore.add("SIGKILL"); // the spawned child outlives the whole budget
      await registry.start(request("t1"));
      await registry.flush();
      const own = persisted()[0];
      await memento.update(OWNED_TUNNELS_KEY, [own, orphan("t1", 500)]);
      probeAnswers.set(500, { state: "alive", executable: "cloudflared", startTimeMs: START });

      const stopping = registry.stop("t1", 60);
      await registry.reconcile(); // adopts pid 500 mid-stop
      assert.deepStrictEqual(registry.list().map((r) => r.pid).sort(), [own.pid, 500].sort(), "not adopted mid-stop");
      time += 60; // the stop's whole budget is now used up
      const result = await stopping;
      assert.strictEqual(result.outcome, "failed");
      assert.strictEqual(registry.isOwned("t1"), true);
      assert.ok(!kill.calls.some((c) => c.pid === 500), "signalled a process after the stop's time ran out");
      assert.ok(lines.some((l) => l.level === "warn" && l.message.includes("pid 500") && l.message.includes("not signalled")));
    });

    test("(1) starting a tunnel id keeps an unchecked orphan record of the same id", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [orphan("t1", 500)]);
      await registry.start(request("t1"));
      await registry.flush();
      assert.deepStrictEqual(persisted().map((r) => r.pid).sort(), [500, childFor("t1").pid!].sort());
    });

    test("(2) two windows reconciling the same orphan end with exactly one owner", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [orphan("t1", 500)]);
      probeAnswers.set(500, { state: "alive", executable: "cloudflared", startTimeMs: START });
      const b = makeWindow(HOST_B_PID);
      const c = makeWindow(HOST_C_PID);

      await Promise.all([b.reg.reconcile(), c.reg.reconcile()]);
      await Promise.all([b.reg.flush(), c.reg.flush()]);

      const owners = [b.reg, c.reg].filter((reg) => reg.isOwned("t1"));
      assert.strictEqual(owners.length, 1, `expected exactly one owner, got ${owners.length}`);
      const records = persisted();
      assert.strictEqual(records.length, 1);
      const winner = owners[0] === b.reg ? HOST_B_PID : HOST_C_PID;
      assert.strictEqual(records[0].ownerPid, winner, "the persisted owner is not the window that adopted");
      const loserLines = owners[0] === b.reg ? c.lines : b.lines;
      assert.ok(loserLines.some((l) => l.message.includes("claimed by another window first")), "loser did not log");
      assert.strictEqual(kill.calls.length, 0);
    });

    test("(2) a record another window claims between this window's check and its drop survives", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [orphan("t1", 500)]);
      probeAnswers.set(500, { state: "alive", executable: "cloudflared", startTimeMs: START });
      // Window B's identity probe of pid 500 is held open, then comes back inconclusive
      let probed!: () => void;
      const probeStarted = new Promise<void>((resolve) => { probed = resolve; });
      let answer!: (result: ProbeResult) => void;
      const held = new Promise<ProbeResult>((resolve) => { answer = resolve; });
      const saved = lines;
      const b = makeRegistry({
        ownerPid: HOST_B_PID,
        probe: async (pid) => {
          if (pid === 500) {
            probed();
            return held;
          }
          return probe(pid);
        },
      });
      lines = saved;
      extra.push(b);
      const c = makeWindow(HOST_C_PID);

      const bReconcile = b.reconcile();
      await probeStarted; // B has read the record under the dead owner
      await c.reg.reconcile(); // C verifies it and claims it
      await c.reg.flush();
      assert.strictEqual(c.reg.isAdopted("t1"), true);
      answer({ state: "unknown" }); // B judges the record droppable
      await bReconcile;
      await b.flush();

      assert.strictEqual(b.isOwned("t1"), false);
      assert.deepStrictEqual(
        persisted().map((r) => [r.pid, r.ownerPid]),
        [[500, HOST_C_PID]],
        "a record re-owned by another window was dropped, leaving its live process untracked",
      );
      assert.strictEqual(kill.calls.length, 0);
    });

    test("(2) a failed ownership write claims nothing", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [orphan("t1", 500)]);
      probeAnswers.set(500, { state: "alive", executable: "cloudflared", startTimeMs: START });
      memento.update = () => Promise.reject(new Error("storage full"));
      await registry.reconcile();
      assert.strictEqual(registry.isOwned("t1"), false);
      assert.ok(lines.some((l) => l.level === "warn" && l.message.includes("could not be saved")));
    });

    test("(2) a failed write that only drops stale records says so", async () => {
      await memento.update(OWNED_TUNNELS_KEY, [orphan("t1", 500)]);
      probeAnswers.set(500, { state: "dead" });
      memento.update = () => Promise.reject(new Error("storage full"));
      await registry.reconcile();
      assert.ok(lines.some((l) => l.level === "warn" && l.message.includes("Not dropping 1 stale tunnel record")));
    });

    test("(3) a failed host probe is retried, and a success afterwards lets adoption proceed", async () => {
      probeAnswers.set(HOST_PID, [
        { state: "unknown" }, // first use (start): recorded by pid alone
        { state: "alive", executable: "code", startTimeMs: HOST_START }, // retried on the next use
      ]);
      await registry.start(request("t1"));
      await registry.flush();
      const pidOnly = persisted()[0];
      assert.strictEqual(pidOnly.ownerPid, HOST_PID);
      assert.strictEqual(pidOnly.ownerStartedAt, undefined);
      probeAnswers.set(pidOnly.pid, { state: "alive", executable: "cloudflared", startTimeMs: pidOnly.startedAt });

      // While this window's start time is unknown, another window stays hands off
      const b = makeWindow(HOST_B_PID);
      await b.reg.reconcile();
      assert.strictEqual(b.reg.isOwned("t1"), false, "claimed a record of an undecidable owner");

      const hostProbes = () => probeCalls.filter((pid) => pid === HOST_PID).length;
      const before = hostProbes();
      await registry.reconcile();
      await registry.flush();
      assert.strictEqual(hostProbes(), before + 1, "host probe not retried");
      assert.strictEqual(persisted()[0].ownerStartedAt, HOST_START, "start time not backfilled");
      assert.strictEqual(registry.list()[0].ownerStartedAt, HOST_START);

      // This window closes and a long-lived process reuses its pid: adoption can now proceed
      probeAnswers.set(HOST_PID, { state: "alive", executable: "node", startTimeMs: HOST_START + 3_600_000 });
      const c = makeWindow(HOST_C_PID);
      await c.reg.reconcile();
      await c.reg.flush();
      assert.strictEqual(c.reg.isAdopted("t1"), true, "orphan of a pid-reused owner not adopted");
      assert.strictEqual(persisted()[0].ownerPid, HOST_C_PID);
      assert.strictEqual(kill.calls.length, 0);
    });

    test("(3) the host probe is retried at most MAX_HOST_PROBE_ATTEMPTS times", async () => {
      probeAnswers.set(HOST_PID, { state: "unknown" });
      for (let i = 0; i < MAX_HOST_PROBE_ATTEMPTS + 2; i++) {
        await registry.reconcile();
      }
      assert.strictEqual(probeCalls.filter((pid) => pid === HOST_PID).length, MAX_HOST_PROBE_ATTEMPTS);
      assert.ok(lines.some((l) => l.level === "warn" && l.message.includes("from now on")));
    });
  });
});
