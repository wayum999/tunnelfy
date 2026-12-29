import * as assert from "assert";
import * as vscode from "vscode";
import * as sinon from "sinon";
import {
  openWalkthrough,
  resetWalkthroughProgress,
  stepReached,
  walkthroughKey,
  WALKTHROUGH_STEPS,
} from "../../services/walkthroughProgress";
import { Logger } from "../../utils/logger";
import { tick } from "./fakeProcess";

// executeCommand is a stand-in: no walkthrough is opened and no context key is set

const done = (step: string) => ["setContext", `tunnelfy.walkthrough.done.${step}`, true];
const shown = (step: string) => ["setContext", `tunnelfy.walkthrough.shown.${step}`, true];
const OPEN = ["workbench.action.openWalkthrough", "Willbot.tunnelfy#getStarted", false];

suite("Walkthrough progress", () => {
  let sandbox: sinon.SinonSandbox;
  let execute: sinon.SinonStub;
  let warn: sinon.SinonStub;

  setup(() => {
    sandbox = sinon.createSandbox();
    execute = sandbox.stub(vscode.commands, "executeCommand").resolves(undefined);
    warn = sandbox.stub(Logger.getInstance(), "warn");
    resetWalkthroughProgress();
  });

  teardown(() => {
    sandbox.restore();
    resetWalkthroughProgress();
  });

  test("the five steps and their two keys", () => {
    assert.deepStrictEqual([...WALKTHROUGH_STEPS], ["quickTunnel", "openAddress", "profile", "tunnel", "serviceFiles"]);
    assert.strictEqual(walkthroughKey("done", "tunnel"), "tunnelfy.walkthrough.done.tunnel");
    assert.strictEqual(walkthroughKey("shown", "tunnel"), "tunnelfy.walkthrough.shown.tunnel");
  });

  test("a step reached twice sets its done key once, and no shown key", async () => {
    stepReached("profile");
    stepReached("profile");
    await tick();

    assert.deepStrictEqual(execute.args, [done("profile")]);
  });

  test("the shown keys are set only once the walkthrough has opened", async () => {
    let opened!: () => void;
    execute.withArgs("workbench.action.openWalkthrough").returns(new Promise<void>((resolve) => (opened = resolve)));
    stepReached("profile");
    stepReached("tunnel");

    const opening = openWalkthrough("Willbot.tunnelfy");
    await tick();
    assert.deepStrictEqual(execute.args, [done("profile"), done("tunnel"), OPEN], "a key was set before the open ended");

    opened();
    await opening;
    assert.deepStrictEqual(execute.args.slice(3), [shown("profile"), shown("tunnel")]);
  });

  test("opening with nothing reached sets no key", async () => {
    await openWalkthrough("Willbot.tunnelfy");

    assert.deepStrictEqual(execute.args, [OPEN]);
  });

  test("a failed open reaches the caller and sets no shown key", async () => {
    execute.withArgs("workbench.action.openWalkthrough").rejects(new Error("no walkthroughs here"));
    stepReached("profile");

    await assert.rejects(openWalkthrough("Willbot.tunnelfy"), /no walkthroughs here/);

    assert.deepStrictEqual(execute.args, [done("profile"), OPEN]);
  });

  test("a key VS Code refuses is logged, and the step is tried again", async () => {
    execute.withArgs("setContext").rejects(new Error("refused"));

    assert.doesNotThrow(() => stepReached("serviceFiles"));
    await tick();
    assert.strictEqual(warn.callCount, 1);
    assert.ok(warn.firstCall.args[1].includes("tunnelfy.walkthrough.done.serviceFiles: refused"), warn.firstCall.args[1]);

    stepReached("serviceFiles");
    await tick();
    assert.deepStrictEqual(execute.args, [done("serviceFiles"), done("serviceFiles")]);
  });

  test("a refused shown key does not fail the open", async () => {
    execute.withArgs("setContext").rejects(new Error("refused"));
    stepReached("quickTunnel");

    await openWalkthrough("Willbot.tunnelfy");

    // The done key was refused too: the step was still reached
    assert.deepStrictEqual(execute.args, [done("quickTunnel"), OPEN, shown("quickTunnel")]);
  });
});
