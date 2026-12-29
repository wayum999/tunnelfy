import * as assert from "assert";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { pickAddress } from "../../commands/portPicker";
import { registerQuickTunnelCommands } from "../../commands/quickTunnelCommands";
import * as listeningPorts from "../../services/listeningPorts";
import * as cloudflaredUtils from "../../utils/cloudflaredUtils";
import { Logger } from "../../utils/logger";
import { Messages } from "../../utils/messages";
import { FakeQuickPick, fakeQuickPicks } from "./fakeQuickPick";
import { tick, wait } from "./fakeProcess";

const FOUND = [{ port: 3000, program: "node" }, { port: 5173 }, { port: 8080, program: "python3" }];

/** What the box lists */
const listed = (box: FakeQuickPick) => box.items.map(({ label, description }) => [label, description]);

const FOUND_LISTED = [["3000", "node"], ["5173", undefined], ["8080", "python3"]];

suite("The box for a port or address (TUNNEL-101)", () => {
  let sandbox: sinon.SinonSandbox;
  let boxes: FakeQuickPick[];
  let finish: (found: listeningPorts.ListeningPort[]) => void;
  let fail: (error: Error) => void;
  /** What the box resolved to, once it has */
  let answers: unknown[];
  let box: FakeQuickPick;

  setup(async () => {
    sandbox = sinon.createSandbox();
    boxes = fakeQuickPicks(sandbox);
    answers = [];
    const search = new Promise<listeningPorts.ListeningPort[]>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    void pickAddress(search).then((answer) => answers.push(answer));
    box = boxes[0];
  });

  teardown(() => sandbox.restore());

  async function searchFinds(found = FOUND): Promise<void> {
    finish(found);
    await tick();
  }

  test("it opens at once, busy, and takes typing before the search ends", async () => {
    assert.ok(box.shown);
    assert.ok(box.busy);
    assert.ok(box.ignoreFocusOut);
    assert.ok(box.matchOnDescription);
    assert.strictEqual(box.title, "Which port or address should the tunnel serve?");
    assert.strictEqual(box.placeholder, "Type a port or an address (8080, http://127.0.0.1:3000), or pick one");
    assert.deepStrictEqual(listed(box), []);

    box.type("9000");
    box.enter();
    await tick();

    assert.deepStrictEqual(answers, [9000]);
    assert.ok(box.disposed);
  });

  test("the found ports are listed with their programs once the search ends", async () => {
    await searchFinds();

    assert.ok(!box.busy);
    assert.deepStrictEqual(listed(box), FOUND_LISTED);
  });

  test("a picked port is what typing its number would give", async () => {
    await searchFinds();

    box.activeItems = [box.items[1]];
    box.enter();
    await tick();

    assert.deepStrictEqual(answers, [5173]);
  });

  test("a typed port is the first item and the active one, also when a found port contains it", async () => {
    await searchFinds();

    box.type("80");

    assert.deepStrictEqual(listed(box), [["80", "Use this port"], ...FOUND_LISTED]);
    assert.strictEqual(box.activeItems[0], box.items[0]);
    assert.ok(box.items[0].alwaysShow);
    box.enter();
    await tick();
    assert.deepStrictEqual(answers, [80]);
  });

  test("a typed value stays first and active when the ports arrive after it", async () => {
    box.type("80");

    await searchFinds();

    assert.deepStrictEqual(listed(box), [["80", "Use this port"], ...FOUND_LISTED]);
    assert.strictEqual(box.activeItems[0], box.items[0]);
  });

  test("a typed address is read by the rule for typed text", async () => {
    await searchFinds();

    box.type(" 127.0.0.1:8080 ");

    assert.deepStrictEqual(listed(box)[0], ["127.0.0.1:8080", "Use this address"]);
    box.enter();
    await tick();
    assert.deepStrictEqual(answers, ["http://127.0.0.1:8080"]);
  });

  test("Enter on a value that is not valid does nothing and leaves the box open", async () => {
    await searchFinds();

    for (const typed of ["22/tcp", "3000abc", "8080/admin", "127.0.0.1", "8080:80", "localhost:5173/@vite/client"]) {
      box.type(typed);

      assert.deepStrictEqual(listed(box)[0], [Messages.ADDRESS_INPUT_VALIDATION_ERROR, undefined], typed);
      assert.ok(box.items[0].alwaysShow);
      box.enter();
      await tick();
      assert.deepStrictEqual(answers, [], typed);
      assert.ok(!box.disposed, typed);
    }
  });

  test("text that names a listed port or program only filters the list", async () => {
    await searchFinds();

    for (const typed of ["Node", "pyth"]) {
      box.type(typed);

      assert.deepStrictEqual(listed(box), FOUND_LISTED, typed);
    }
    box.activeItems = [box.items[0]];
    box.enter();
    await tick();
    assert.deepStrictEqual(answers, [3000]);
  });

  test("an empty box has no first item of its own, and Enter on nothing creates nothing", async () => {
    box.type("80");
    box.type("  ");
    box.enter();
    await tick();

    assert.deepStrictEqual(listed(box), []);
    assert.deepStrictEqual(answers, []);
  });

  test("Enter that arrives before the list for the last keys takes the text, not the old item", async () => {
    await searchFinds();
    // The item that was active for the empty box, with the text already further on
    const [old] = box.items;
    box.value = "80";

    box.selectedItems = [old];
    box.activeItems = [old];
    box.enter();
    await tick();

    assert.deepStrictEqual(answers, [80]);
  });

  test("a failed search leaves a box that takes typed values", async () => {
    fail(new Error("made up"));
    await tick();

    assert.ok(!box.busy);
    assert.deepStrictEqual(listed(box), []);
    box.type("8080");
    box.enter();
    await tick();
    assert.deepStrictEqual(answers, [8080]);
  });

  test("closing the box gives nothing, and a search that ends later changes nothing", async () => {
    box.hide();
    await tick();

    await searchFinds();

    assert.deepStrictEqual(answers, [undefined]);
    assert.ok(box.disposed);
    assert.ok(box.busy, "the closed box was changed");
    assert.deepStrictEqual(listed(box), []);
  });
});

suite("Creating a quick tunnel from the box (TUNNEL-101)", () => {
  let sandbox: sinon.SinonSandbox;
  let boxes: FakeQuickPick[];
  let search: sinon.SinonStub;
  let added: unknown[][];
  let create: () => Promise<unknown>;
  let askName: sinon.SinonStub;

  setup(() => {
    sandbox = sinon.createSandbox();
    boxes = fakeQuickPicks(sandbox);
    search = sandbox.stub(listeningPorts, "findListeningPorts").resolves(FOUND);
    added = [];
    sandbox.stub(cloudflaredUtils, "checkAndPromptCloudflared").resolves(true);
    sandbox.stub(vscode.commands, "registerCommand").callsFake(((id: string, handler: () => Promise<unknown>) => {
      if (id === "tunnelfy.createQuickTunnel") {
        create = handler;
      }
      return { dispose: () => undefined };
    }) as never);
    askName = sandbox.stub(vscode.window, "showInputBox").resolves(" web ");
    registerQuickTunnelCommands({ subscriptions: [] } as unknown as vscode.ExtensionContext, {
      addQuickTunnel: async (...args: unknown[]) => {
        added.push(args);
      },
      tunnelManager: {
        listOwnedTunnels: () => [{ pid: 4100 }, { pid: 4200 }],
        onTunnelEvent: () => ({ dispose: () => undefined }),
      },
    } as any);
  });

  teardown(() => sandbox.restore());

  async function boxShown(): Promise<FakeQuickPick> {
    for (let i = 0; i < 100 && !(boxes[0]?.items.length > 0); i++) {
      await wait(5);
    }
    return boxes[0];
  }

  test("a picked port makes the tunnel, and the search knows the tunnels' processes", async () => {
    const running = create();
    const box = await boxShown();

    box.activeItems = [box.items[2]];
    box.enter();
    await running;

    assert.deepStrictEqual(added, [[8080, "web"]]);
    assert.strictEqual(search.callCount, 1);
    assert.deepStrictEqual(search.firstCall.args[0].tunnelPids, [4100, 4200]);
  });

  test("leaving the box for the name ends the command, with no port searched for or asked", async () => {
    askName.resolves(undefined);

    await create();

    assert.deepStrictEqual([boxes.length, search.callCount, added], [0, 0, []]);
  });

  test("the search's reasons go to the log as warnings, not errors", async () => {
    const warn = sandbox.spy(Logger.getInstance(), "warn");
    const error = sandbox.spy(Logger.getInstance(), "error");
    const running = create();
    const box = await boxShown();

    search.firstCall.args[0].log("made-up reason");
    box.hide();
    await running;

    assert.ok(warn.args.some(([, message]) => message === "made-up reason"));
    assert.strictEqual(error.callCount, 0);
    assert.deepStrictEqual(added, []);
  });
});
