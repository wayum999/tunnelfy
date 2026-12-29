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

/** The entries the box shows: a separator only takes a place */
const entries = (box: FakeQuickPick) => box.items.filter(({ kind }) => kind !== vscode.QuickPickItemKind.Separator);

/** What the box lists */
const listed = (box: FakeQuickPick) => entries(box).map(({ label, description }) => [label, description]);

const entry = (box: FakeQuickPick, label: string) => entries(box).find((item) => item.label === label);

/** Where an entry stands, which is all VS Code's window says about a picked one */
const placeOf = (box: FakeQuickPick, label: string) => box.items.indexOf(entry(box, label));

const FOUND_LISTED = [["3000", "node"], ["5173", undefined], ["8080", "python3"]];
const PICK_LINE = ["Type a port or address, or pick one below", undefined];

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
    assert.deepStrictEqual(listed(box), [PICK_LINE, ...FOUND_LISTED]);
  });

  test("a picked port is what typing its number would give", async () => {
    await searchFinds();

    box.activeItems = [entry(box, "5173")];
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
      // The first place is taken by nothing that shows, so the ports stand where they always do
      assert.strictEqual(box.items[0].kind, vscode.QuickPickItemKind.Separator, typed);
      // A separator with a label is a line on the screen
      assert.deepStrictEqual(box.items.filter(({ kind, label }) => kind && label), [], typed);
    }
    box.activeItems = [entry(box, "3000")];
    box.enter();
    await tick();
    assert.deepStrictEqual(answers, [3000]);
  });

  test("text that only filters leaves the highlight to VS Code, and Enter takes it", async () => {
    await searchFinds();

    box.type("pyth");
    box.enter();
    await tick();

    assert.deepStrictEqual(answers, [8080]);
  });

  test("an empty box with no port listed has no line, and Enter creates nothing", async () => {
    box.type("80");
    box.type("  ");
    box.enter();
    await tick();

    assert.deepStrictEqual(listed(box), []);
    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
  });

  test("an empty box with ports shows a line first and highlighted, and Enter on it creates nothing", async () => {
    await searchFinds();

    for (const typed of ["", "80", "  "]) {
      box.type(typed);
    }
    assert.deepStrictEqual(listed(box), [PICK_LINE, ...FOUND_LISTED]);
    assert.strictEqual(box.activeItems[0], box.items[0]);
    assert.ok(box.items[0].alwaysShow);

    box.enter();
    box.enter();
    await tick();

    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
  });

  test("a port the user moves to in a filtered list is taken with one Enter", async () => {
    await searchFinds();
    box.type("80");

    box.activeItems = [entry(box, "8080")];
    box.enter();
    await tick();

    assert.deepStrictEqual(answers, [8080]);
  });

  // In these, the window still has the list from before the last change when Enter is pressed

  test("Enter before the rebuilt list, for a port that is not first, takes no other port", async () => {
    await searchFinds();
    // The window filters the list it has, and highlights the port the text names
    const highlighted = placeOf(box, "8080");

    box.type("8080");
    box.enterAt(highlighted);
    await tick();

    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
    box.enter();
    await tick();
    assert.deepStrictEqual(answers, [8080]);
  });

  test("Enter before the rebuilt list, for text that is part of a listed port, takes no listed port", async () => {
    await searchFinds();
    // For "80" the window's own filter highlights 8080, which holds the text
    const highlighted = placeOf(box, "8080");

    box.type("80");
    box.enterAt(highlighted);
    await tick();

    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
    box.enter();
    await tick();
    assert.deepStrictEqual(answers, [80]);
  });

  test("Enter from a list that is several keys old takes no port, whichever it highlights", async () => {
    await searchFinds();
    // Not the first list: every list after it has to put its ports somewhere else again
    box.type("8");
    const places = FOUND.map(({ port }) => placeOf(box, String(port)));

    for (const typed of ["80", "808", "8080"]) {
      box.type(typed);
    }
    for (const place of places) {
      box.enterAt(place);
    }
    await tick();

    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
  });

  test("Enter before the rebuilt list, for text that only filters, creates nothing", async () => {
    await searchFinds();
    box.type("x");
    // The note on the value that was not valid is highlighted
    const highlighted = box.items.indexOf(box.activeItems[0]);

    box.type("pyth");
    box.enterAt(highlighted);
    await tick();

    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
  });

  test("Enter before the line for an emptied box arrives creates nothing", async () => {
    await searchFinds();
    box.type("80");
    const highlighted = box.items.indexOf(box.activeItems[0]);

    box.type("");
    box.enterAt(highlighted);
    await tick();

    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
  });

  test("Enter as the search ends creates nothing for text that turns out to only filter", async () => {
    box.type("node");
    // Until the ports are there the text is not valid, and the note is what the window highlights
    const highlighted = box.items.indexOf(box.activeItems[0]);

    await searchFinds();
    box.enterAt(highlighted);
    await tick();

    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
  });

  test("no text and no number of ports gives a port a place that an older list gave to one", async () => {
    const texts = ["80", "", "node", "8080", "x", "", "node", "", "http://127.0.0.1:8080"];
    // As typed key by key, with every text emptied, or replaced by the next one at once
    const typed = texts.flatMap((text) => [...text].map((_key, at) => text.slice(0, at + 1)).concat(text));

    for (const count of [1, 2, 4, 40]) {
      const found = Array.from({ length: count }, (_, i) => ({ port: 8080 + i, program: "node" }));
      const taken: unknown[] = [];
      void pickAddress(Promise.resolve(found)).then((answer) => taken.push(answer));
      const many = boxes[boxes.length - 1];
      await tick();
      const older = new Set<number>();

      for (const text of typed) {
        found.forEach(({ port }) => older.add(many.items.findIndex(({ value }, at) => at > 0 && value === port)));
        many.type(text);
        older.forEach((place) => many.enterAt(place));
        await tick();
        assert.deepStrictEqual(taken, [], `${count} ports, "${text}"`);
      }
      assert.ok(!older.has(-1), "a port was not listed");
      many.hide();
    }
  });

  test("Enter while the window has no entry yet takes the text", async () => {
    box.type("9000");
    // The list for the text has not arrived
    box.enterAt(-1);
    await tick();

    assert.deepStrictEqual(answers, [9000]);
  });

  test("Enter in an empty box as the search ends takes none of the ports that arrive", async () => {
    await searchFinds();
    // The window still has the empty list
    box.enterAt(-1);
    await tick();

    assert.deepStrictEqual(answers, []);
    assert.ok(!box.disposed);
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

    box.activeItems = [entry(box, "8080")];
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
