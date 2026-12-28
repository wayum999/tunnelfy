import * as assert from "assert";
import * as fs from "fs";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { CloudflaredDownloadError, CloudflaredDownloadErrorKind } from "../../services/cloudflared/cloudflaredDownload";
import { CloudflaredNotFoundError } from "../../services/cloudflared/TunnelManager";
import { checkAndPromptCloudflared, requireCloudflared } from "../../utils/cloudflaredUtils";
import { Logger } from "../../utils/logger";
import { Messages } from "../../utils/messages";
import {
  CloudflaredFixture,
  CURRENT,
  fakeWindow,
  FakeWindow,
  needsPosix,
  OLDER,
  program,
  release,
  until,
  WITHDRAWN,
} from "./cloudflaredFixture";
import { createRecordingLogger } from "./fakeProcess";

const DOWNLOAD = Messages.CLOUDFLARED_DOWNLOAD_ACTION;
const RETRY = Messages.CLOUDFLARED_RETRY_ACTION;
const INSTRUCTIONS = Messages.CLOUDFLARED_INSTALL_ACTION;
const OFFER = Messages.CLOUDFLARED_OFFER(CURRENT, program(CURRENT).length);
const DOCS = vscode.Uri.parse(Messages.CLOUDFLARED_INSTALL_DOCS).toString();

suite("cloudflared dialogs", () => {
  let sandbox: sinon.SinonSandbox;
  let window: FakeWindow;
  let fixture: CloudflaredFixture;
  let logger: Logger;
  const fixtures: CloudflaredFixture[] = [];

  setup(function () {
    needsPosix(this);
    sandbox = sinon.createSandbox();
    window = fakeWindow(sandbox);
    logger = createRecordingLogger().logger;
    fixture = use(new CloudflaredFixture());
  });

  teardown(() => {
    sandbox.restore();
    fixtures.splice(0).forEach((made) => made.dispose());
  });

  function use(made: CloudflaredFixture): CloudflaredFixture {
    fixtures.push(made);
    return made.install();
  }

  const check = (options: { force?: boolean } = {}) => checkAndPromptCloudflared(logger, options);
  const require_ = () => requireCloudflared(logger);
  const messages = () => window.shown.map((shown) => shown.message);
  const dialogs = () => window.shown.filter((shown) => shown.message === OFFER.message);
  const choose = (...answers: (string | undefined)[]) => {
    window.answer = () => answers.shift();
  };
  const refused = () => assert.rejects(require_(), CloudflaredNotFoundError);

  suite("the offer", () => {
    test("is one modal dialog with Download and Installation Instructions, and nothing else", async () => {
      assert.strictEqual(await check(), false);

      assert.deepStrictEqual(window.shown, [
        {
          kind: "warning",
          message: OFFER.message,
          detail: OFFER.detail,
          modal: true,
          buttons: [DOWNLOAD, INSTRUCTIONS],
        },
      ]);
    });

    test("makes no request until Download is chosen", async () => {
      let press!: (answer: string) => void;
      window.answer = () => new Promise<string>((resolve) => (press = resolve));
      const path = require_();
      await until(() => window.shown.length === 1, "the offer");

      assert.deepStrictEqual(fixture.urls, [], "asked before Download");
      assert.ok(!fs.existsSync(fixture.storage), "wrote before Download");
      press(DOWNLOAD);

      assert.strictEqual(await path, fixture.storedFile(CURRENT));
      assert.strictEqual(fixture.urls.length, 1);
    });

    test("Download gets the file, says so, and the action goes on", async () => {
      choose(DOWNLOAD);

      assert.strictEqual(await check(), true);

      assert.deepStrictEqual(messages(), [OFFER.message, Messages.CLOUDFLARED_DOWNLOADED(CURRENT)]);
      assert.strictEqual(window.progress.length, 1);
      assert.strictEqual(window.progress[0].cancellable, true);
      assert.deepStrictEqual(window.progress[0].messages, [
        Messages.CLOUDFLARED_DOWNLOADING(CURRENT, 0),
        Messages.CLOUDFLARED_CHECKING_FILE,
      ]);
      assert.strictEqual(fixture.statusBar.tooltip, Messages.CLOUDFLARED_FOUND_DOWNLOADED(CURRENT));
    });

    test("shows the percentage received", async () => {
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };
      choose(DOWNLOAD);
      const path = require_();
      const size = program(CURRENT).length;
      const half = Messages.CLOUDFLARED_DOWNLOADING(CURRENT, Math.floor((Math.floor(size / 2) / size) * 100));
      await until(() => window.progress[0]?.messages.includes(half) === true, "half received");

      fixture.release();

      assert.strictEqual(await path, fixture.storedFile(CURRENT));
    });

    test("Installation Instructions opens Cloudflare's page and ends the action", async () => {
      choose(INSTRUCTIONS);

      assert.strictEqual(await check(), false);

      assert.deepStrictEqual(window.opened, [DOCS]);
      assert.deepStrictEqual(messages(), [OFFER.message]);
      assert.deepStrictEqual(fixture.urls, []);
    });

    test("Cancel ends the action with no other message", async () => {
      await refused();

      assert.deepStrictEqual(messages(), [OFFER.message]);
      assert.deepStrictEqual(window.opened, []);
      assert.deepStrictEqual(fixture.urls, []);
      assert.strictEqual(fixture.statusBar.tooltip, Messages.CLOUDFLARED_NOT_INSTALLED);
      assert.strictEqual(fixture.statusBar.command, "tunnelfy.showCloudflaredInstallInstructions");
    });

    test("says there is no build, and offers only the instructions", async () => {
      fixture = use(new CloudflaredFixture({ platform: "win32", arch: "arm64" }));
      choose(INSTRUCTIONS);

      assert.strictEqual(await check(), false);

      const { message, detail } = Messages.CLOUDFLARED_NO_BUILD("Windows on ARM");
      assert.deepStrictEqual(window.shown, [
        { kind: "warning", message, detail, modal: true, buttons: [INSTRUCTIONS] },
      ]);
      assert.deepStrictEqual(window.opened, [DOCS]);
      assert.deepStrictEqual(fixture.urls, []);
    });

    test("is one dialog and one download for two actions, and both get the outcome", async () => {
      let press!: (answer: string) => void;
      window.answer = () => new Promise<string>((resolve) => (press = resolve));
      const first = require_();
      const second = require_();
      await until(() => window.shown.length > 0, "the offer");

      press(DOWNLOAD);

      const stored = fixture.storedFile(CURRENT);
      assert.deepStrictEqual(await Promise.all([first, second]), [stored, stored]);
      assert.strictEqual(dialogs().length, 1);
      assert.strictEqual(fixture.urls.length, 1);
    });

    test("is made again by the next action after one has ended", async () => {
      await refused();
      await refused();

      assert.strictEqual(dialogs().length, 2);
    });
  });

  suite("cancel and close", () => {
    setup(() => choose(DOWNLOAD));

    test("Cancel while downloading stops the request and says nothing", async () => {
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };
      const path = require_();
      await until(() => window.progress[0]?.messages.length === 2, "bytes arriving");

      window.progress[0].cancel();

      await assert.rejects(path, CloudflaredNotFoundError);
      assert.deepStrictEqual(messages(), [OFFER.message]);
      assert.ok(!fs.existsSync(fixture.storedFile(CURRENT)), "a cancelled download was stored");
      assert.deepStrictEqual(fixture.runs, []);
    });

    test("Cancel while the file is being checked hands out no path, and keeps the copy", async () => {
      fixture.duringCheck = () => window.progress[0].cancel();

      await refused();

      assert.deepStrictEqual(messages(), [OFFER.message]);
      assert.ok(fs.existsSync(fixture.storedFile(CURRENT)));
    });

    test("a Cancel pressed as the download ends hands out no path", async () => {
      const download = fixture.service.download.bind(fixture.service);
      sandbox.stub(fixture.service, "download").callsFake(async (options) => {
        const copy = await download(options);
        window.progress[0].cancel();
        return copy;
      });

      await refused();

      assert.deepStrictEqual(messages(), [OFFER.message]);
    });

    test("a window closed during the check hands out no path", async () => {
      fixture.store(CURRENT);
      fixture.duringCheck = () => fixture.service.dispose();

      await refused();

      assert.deepStrictEqual(window.shown, []);
    });

    test("a window closed as the check ends hands out no path", async () => {
      fixture.store(CURRENT);
      const find = fixture.service.find.bind(fixture.service);
      sandbox.stub(fixture.service, "find").callsFake(async () => {
        const result = await find();
        fixture.service.dispose();
        return result;
      });

      await refused();
    });
  });

  suite("a download that fails", () => {
    const failures: Array<{
      kind: CloudflaredDownloadErrorKind;
      details?: { code?: string; status?: number };
      text: (storage: string) => string;
      retry?: boolean;
    }> = [
      { kind: "mismatch", text: () => Messages.CLOUDFLARED_ERROR_MISMATCH },
      {
        kind: "connection",
        details: { code: "ECONNRESET" },
        text: () => Messages.CLOUDFLARED_ERROR_CONNECTION("ECONNRESET"),
      },
      { kind: "connection", text: () => Messages.CLOUDFLARED_ERROR_CONNECTION("unknown error") },
      { kind: "proxy", details: { status: 407 }, text: () => Messages.CLOUDFLARED_ERROR_PROXY },
      { kind: "status", details: { status: 404 }, text: () => Messages.CLOUDFLARED_ERROR_STATUS(404) },
      { kind: "redirect", text: () => Messages.CLOUDFLARED_ERROR_REDIRECT, retry: false },
      { kind: "disk-full", text: () => Messages.CLOUDFLARED_ERROR_DISK_FULL },
      { kind: "storage", text: (folder) => Messages.CLOUDFLARED_ERROR_STORAGE(folder, "unknown error") },
      { kind: "cannot-run", text: () => Messages.CLOUDFLARED_ERROR_CANNOT_RUN(CURRENT, "unknown error") },
      { kind: "store-failed", text: () => Messages.CLOUDFLARED_ERROR_STORE_FAILED("unknown error") },
      { kind: "unreadable", text: () => Messages.CLOUDFLARED_COPY_UNREADABLE("unknown error") },
      { kind: "other", text: () => Messages.CLOUDFLARED_ERROR_OTHER("unknown error") },
    ];

    for (const { kind, details, text, retry = true } of failures) {
      test(`${kind}${details?.code ? ` (${details.code})` : ""} is explained, with what can help`, async () => {
        const download = sandbox
          .stub(fixture.service, "download")
          .rejects(new CloudflaredDownloadError(kind, details));
        choose(DOWNLOAD, retry ? RETRY : INSTRUCTIONS, INSTRUCTIONS);

        await refused();

        const buttons = retry ? [RETRY, INSTRUCTIONS] : [INSTRUCTIONS];
        const failure = { kind: "error", message: text(fixture.storage), modal: false, buttons };
        assert.deepStrictEqual(window.shown.slice(1), retry ? [failure, failure] : [failure]);
        assert.ok(!/undefined/.test(failure.message), failure.message);
        assert.strictEqual(download.callCount, retry ? 2 : 1, "Try Again did not try again");
        assert.deepStrictEqual(window.opened, [DOCS]);
      });
    }

    test("says nothing more when its notification is closed", async () => {
      fixture.answer = { status: 404, body: Buffer.alloc(0) };
      choose(DOWNLOAD);

      await refused();

      assert.deepStrictEqual(messages(), [OFFER.message, Messages.CLOUDFLARED_ERROR_STATUS(404)]);
      assert.deepStrictEqual(window.opened, []);
    });

    test("and then works on Try Again carries on with the action", async () => {
      fixture.answer = { status: 503, body: Buffer.alloc(0) };
      window.answer = (shown) => {
        if (shown.modal) {
          return DOWNLOAD;
        }
        fixture.answer = { status: 200, body: program(CURRENT) };
        return RETRY;
      };

      assert.strictEqual(await require_(), fixture.storedFile(CURRENT));
      assert.strictEqual(dialogs().length, 1, "asked again what was already chosen");
    });
  });

  suite("the log of a failed download", () => {
    const FAILURE = "cloudflared download failed: connection (ECONNREFUSED)";
    const refusal = Object.assign(
      new Error('Failed to connect to proxies: ["PROXY made-up-user:made-up-word@127.0.0.1:9"]'),
      { code: "ECONNREFUSED" },
    );
    /** What the real logger writes to the Output panel and to its file */
    let panel: string[];
    let file: string[];

    setup(() => {
      panel = [];
      file = [];
      sandbox.stub(vscode.window, "createOutputChannel").returns({
        appendLine: (line: string) => panel.push(line),
        show: () => {},
      } as never);
      logger = new (Logger as unknown as { new (): Logger })();
      (logger as unknown as { fileStream: object }).fileStream = { write: (line: string) => file.push(line) };
      fixture = use(
        new CloudflaredFixture({
          httpGet: () => ({
            on: (_event, listener) => setImmediate(() => listener(refusal)),
            destroy: () => undefined,
          }),
        }),
      );
    });

    function assertOnlyKindAndCode(): void {
      for (const lines of [panel, file]) {
        assert.strictEqual(lines.filter((line) => line.trimEnd().endsWith(FAILURE)).length, 1, lines.join("\n"));
      }
      const all = [...panel, ...file, ...window.texts, ...fixture.logged.map((line) => line.message)].join("\n");
      assert.ok(!/made-up/.test(all), all);
    }

    test("gives its kind and code", async () => {
      choose(DOWNLOAD);

      await refused();

      assert.deepStrictEqual(messages(), [OFFER.message, Messages.CLOUDFLARED_ERROR_CONNECTION("ECONNREFUSED")]);
      assertOnlyKindAndCode();
    });

    test("gives the kind and code of a failed replacement", async () => {
      const older = fixture.store(OLDER);

      assert.strictEqual(await require_(), older);
      await until(() => window.shown.length > 0, "the failure");

      assertOnlyKindAndCode();
    });

    test("gives the kind and code of a withdrawn copy's failed replacement", async () => {
      fixture.store(WITHDRAWN);

      await refused();

      assertOnlyKindAndCode();
    });

    test("gives the kind and code of a failure nothing expected", async () => {
      sandbox.stub(fixture.service, "download").rejects(refusal);
      choose(DOWNLOAD);

      await refused();

      assert.ok(panel.some((line) => line.endsWith("cloudflared download failed: other (ECONNREFUSED)")));
      assert.ok(!/made-up/.test([...panel, ...file, ...window.texts].join("\n")));
    });

    test("quotes the file system when the storage folder cannot be written", async () => {
      fs.writeFileSync(fixture.storage, "in the way");
      choose(DOWNLOAD);

      await refused();

      assert.ok(panel.some((line) => /failed: storage \(ENOTDIR\): ENOTDIR: .*mkdir/.test(line)), panel.join("\n"));
    });
  });

  suite("stored copies that are not used", () => {
    test("an altered copy is reported, then the offer is made", async () => {
      fixture.store(CURRENT, Buffer.from("something else"));

      await refused();

      assert.deepStrictEqual(messages(), [Messages.CLOUDFLARED_STORED_COPY_CHANGED, OFFER.message]);
      assert.deepStrictEqual(fixture.runs, []);
    });

    test("an unreadable older copy is reported before the offer", async () => {
      fixture.unreadable.add(fixture.store(OLDER));

      await refused();

      assert.deepStrictEqual(window.shown[0], {
        kind: "warning",
        message: Messages.CLOUDFLARED_COPY_UNREADABLE("EACCES"),
        modal: false,
        buttons: [],
      });
      assert.deepStrictEqual(messages().slice(1), [OFFER.message]);
    });

    test("an older copy that would not run is reported before the offer", async () => {
      fixture.store(OLDER);
      fixture.failures.set(OLDER, "ENOEXEC");

      await refused();

      assert.deepStrictEqual(messages(), [
        Messages.CLOUDFLARED_COPY_WOULD_NOT_RUN(OLDER, "ENOEXEC"),
        OFFER.message,
      ]);
    });

    test("an altered copy is reported also when an older copy is used instead", async () => {
      fixture.store(CURRENT, Buffer.from("something else"));
      const older = fixture.store(OLDER);
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };

      assert.strictEqual(await require_(), older);

      assert.deepStrictEqual(messages(), [Messages.CLOUDFLARED_STORED_COPY_CHANGED]);
    });

    test("an unreadable copy is reported also when an older copy is used instead", async () => {
      fixture.unreadable.add(fixture.store(CURRENT));
      const older = fixture.store(OLDER);
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };

      assert.strictEqual(await require_(), older);

      assert.strictEqual(messages()[0], Messages.CLOUDFLARED_COPY_UNREADABLE("EACCES"));
    });

    test("the unreadable warning comes once per window while actions go on", async () => {
      fixture.unreadable.add(fixture.store(OLDER));

      await refused();
      await refused();

      assert.deepStrictEqual(messages(), [
        Messages.CLOUDFLARED_COPY_UNREADABLE("EACCES"),
        OFFER.message,
        OFFER.message,
      ]);
    });

    test("an unreadable current copy is reported on each action, with Try Again", async () => {
      fixture.unreadable.add(fixture.store(CURRENT));

      await refused();
      await refused();

      const failure = {
        kind: "error",
        message: Messages.CLOUDFLARED_COPY_UNREADABLE("EACCES"),
        modal: false,
        buttons: [RETRY, INSTRUCTIONS],
      };
      assert.deepStrictEqual(window.shown, [failure, failure]);
      assert.deepStrictEqual(fixture.urls, []);
    });

    test("Try Again looks at an unreadable copy again", async () => {
      const stored = fixture.store(CURRENT);
      fixture.unreadable.add(stored);
      window.answer = () => {
        fixture.unreadable.clear();
        return RETRY;
      };

      assert.strictEqual(await require_(), stored);
    });

    test("a current copy that will not run is explained, and nothing is downloaded", async () => {
      fixture.store(CURRENT);
      fixture.failures.set(CURRENT, "EACCES");

      await refused();

      assert.deepStrictEqual(window.shown, [
        {
          kind: "error",
          message: Messages.CLOUDFLARED_ERROR_CANNOT_RUN(CURRENT, "EACCES"),
          modal: false,
          buttons: [RETRY, INSTRUCTIONS],
        },
      ]);
      assert.deepStrictEqual(fixture.urls, []);
    });
  });

  suite("a failure message nobody has answered", () => {
    /** The failure messages still open, oldest first: call one to press its button */
    let open: Array<(button?: string) => void>;
    const stored = () => fixture.storedFile(CURRENT);
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const bytesArriving = (download: number) =>
      until(() => window.progress[download]?.messages.length === 2, "bytes arriving");

    /** Modal dialogs are answered in turn; every other message with buttons stays open */
    function leaveFailuresOpen(...dialogAnswers: (string | undefined | Promise<string | undefined>)[]) {
      open = [];
      window.answer = (shown) =>
        shown.modal ? dialogAnswers.shift() : new Promise<string | undefined>((press) => open.push(press));
    }

    /** An action whose download was refused by the server, with that message still open */
    async function failedDownload(): Promise<{ path: Promise<string>; ended: () => boolean }> {
      fixture.answer = { status: 503, body: Buffer.alloc(0) };
      let ended = false;
      const path = require_();
      path.then(
        () => (ended = true),
        () => (ended = true),
      );
      await until(() => open.length === 1, "the failure");
      return { path, ended: () => ended };
    }

    test("after a failed download does not hold up a later action, which asks for itself", async () => {
      leaveFailuresOpen(DOWNLOAD, undefined);
      const first = await failedDownload();

      const later = refused();
      await until(() => dialogs().length === 2, "the later action's own dialog");

      await later;
      assert.strictEqual(first.ended(), false, "the unanswered action was ended");
      open[0]();
      await assert.rejects(first.path, CloudflaredNotFoundError);
    });

    test("about an unreadable copy does not hold up a later action, which looks for itself", async () => {
      fixture.unreadable.add(fixture.store(CURRENT));
      leaveFailuresOpen();
      const first = refused();
      await until(() => open.length === 1, "the warning");

      const later = refused();
      await until(() => open.length === 2, "the later action's own warning");

      assert.deepStrictEqual(messages(), [
        Messages.CLOUDFLARED_COPY_UNREADABLE("EACCES"),
        Messages.CLOUDFLARED_COPY_UNREADABLE("EACCES"),
      ]);
      open.forEach((press) => press());
      await Promise.all([first, later]);
    });

    test("about a withdrawn copy does not hold up a later action, which downloads", async () => {
      fixture.store(WITHDRAWN);
      leaveFailuresOpen();
      const first = await failedDownload();
      fixture.answer = { status: 200, body: program(CURRENT) };

      const later = require_();
      await until(() => window.progress.length === 2, "the later download");

      assert.strictEqual(await later, stored());
      open[0]();
      await assert.rejects(first.path, CloudflaredNotFoundError);
    });

    /** What the status bar says while the one failure message is open */
    async function assertNotInstalledAtOnce(): Promise<void> {
      const first = refused();
      await until(() => open.length === 1, "the failure");
      await settle();

      assert.strictEqual(fixture.statusBar.tooltip, Messages.CLOUDFLARED_NOT_INSTALLED);
      assert.strictEqual(fixture.statusBar.command, "tunnelfy.showCloudflaredInstallInstructions");
      open[0]();
      await first;
      assert.strictEqual(fixture.statusBar.tooltip, Messages.CLOUDFLARED_NOT_INSTALLED);
    }

    test("already shows in the status bar, for a failed download", async () => {
      fixture.answer = { status: 503, body: Buffer.alloc(0) };
      leaveFailuresOpen(DOWNLOAD);

      await assertNotInstalledAtOnce();
    });

    test("already shows in the status bar, for a withdrawn copy that could not be replaced", async () => {
      fixture.store(WITHDRAWN);
      fixture.answer = { status: 503, body: Buffer.alloc(0) };
      leaveFailuresOpen();

      await assertNotInstalledAtOnce();
    });

    test("already shows in the status bar, for a copy that cannot be read or will not run", async () => {
      const stored = fixture.store(CURRENT);
      fixture.unreadable.add(stored);
      leaveFailuresOpen();
      await assertNotInstalledAtOnce();

      fixture = use(new CloudflaredFixture());
      fixture.store(CURRENT);
      fixture.failures.set(CURRENT, "EACCES");
      leaveFailuresOpen();
      await assertNotInstalledAtOnce();
    });

    test("closed late leaves the status bar with what a later action found", async () => {
      leaveFailuresOpen(DOWNLOAD);
      const first = await failedDownload();
      const own = fixture.ownCloudflared("2024.1.0");
      const later = require_();
      await until(() => fixture.runs.includes(own), "the later lookup");
      assert.strictEqual(await later, own);

      open[0]();
      await assert.rejects(first.path, CloudflaredNotFoundError);

      assert.strictEqual(fixture.statusBar.tooltip, Messages.CLOUDFLARED_FOUND_OWN("2024.1.0", own));
    });

    test("and then answered with Try Again uses a cloudflared that appeared meanwhile", async () => {
      leaveFailuresOpen(DOWNLOAD);
      const first = await failedDownload();
      const own = fixture.ownCloudflared("2024.1.0");
      fixture.answer = { status: 200, body: program(CURRENT) };

      open[0](RETRY);

      assert.strictEqual(await first.path, own);
      assert.strictEqual(fixture.urls.length, 1, "downloaded what was already there");
      assert.strictEqual(window.progress.length, 1);
      assert.strictEqual(fixture.statusBar.tooltip, Messages.CLOUDFLARED_FOUND_OWN("2024.1.0", own));
    });

    test("and then answered with Try Again uses an older copy that can be read again, and replaces it", async () => {
      const older = fixture.store(OLDER);
      fixture.unreadable.add(older);
      leaveFailuresOpen(DOWNLOAD);
      const first = await failedDownload();
      fixture.unreadable.clear();
      fixture.answer = { status: 200, body: program(CURRENT) };

      open[0](RETRY);

      assert.strictEqual(await first.path, older);
      await until(() => window.progress[1]?.done, "the replacement");
      assert.strictEqual(window.progress[1].messages[0], Messages.CLOUDFLARED_UPDATING(CURRENT, 0));
    });

    test("and then answered with Try Again joins the download a later action started", async () => {
      leaveFailuresOpen(DOWNLOAD, DOWNLOAD);
      const first = await failedDownload();
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };
      const later = require_();
      await bytesArriving(1);

      open[0](RETRY);
      await settle();
      assert.strictEqual(window.progress.length, 2, "a second download was started");
      fixture.release();

      assert.deepStrictEqual(await Promise.all([first.path, later]), [stored(), stored()]);
      assert.strictEqual(fixture.urls.length, 2);
    });

    test("and then answered with Try Again joins the dialog a later action has open", async () => {
      let press!: (button?: string) => void;
      leaveFailuresOpen(DOWNLOAD, new Promise<string | undefined>((resolve) => (press = resolve)));
      const first = await failedDownload();
      const later = refused();
      await until(() => dialogs().length === 2, "the later action's dialog");

      open[0](RETRY);
      await settle();
      assert.strictEqual(window.progress.length, 1, "downloaded behind an open dialog");
      press();

      await Promise.all([later, assert.rejects(first.path, CloudflaredNotFoundError)]);
    });

    test("and closed late leaves the dialog of a later action to a third one, which joins it", async () => {
      let press!: (button?: string) => void;
      leaveFailuresOpen(DOWNLOAD, new Promise<string | undefined>((resolve) => (press = resolve)));
      const first = await failedDownload();
      const second = refused();
      await until(() => dialogs().length === 2, "the later action's dialog");

      open[0]();
      await assert.rejects(first.path, CloudflaredNotFoundError);
      const third = refused();
      await settle();
      press();

      await Promise.all([second, third]);
      assert.strictEqual(dialogs().length, 2, "the third action opened a dialog of its own");
    });

    test("and then answered with Try Again is joined by an action that starts meanwhile", async () => {
      leaveFailuresOpen(DOWNLOAD);
      const first = await failedDownload();
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };
      open[0](RETRY);
      await bytesArriving(1);

      const later = require_();
      await settle();
      fixture.release();

      assert.deepStrictEqual(await Promise.all([first.path, later]), [stored(), stored()]);
      assert.strictEqual(dialogs().length, 1);
      assert.strictEqual(fixture.urls.length, 2);
    });

    test("and then answered with Try Again waits for a replacement, and fetches nothing twice", async () => {
      fixture.unreadable.add(fixture.store(OLDER));
      leaveFailuresOpen(DOWNLOAD);
      const first = await failedDownload();
      // The older copy can be read again: a later action uses it and replaces it meanwhile
      fixture.unreadable.clear();
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };
      assert.strictEqual(await require_(), fixture.storedFile(OLDER));
      await bytesArriving(1);

      open[0](RETRY);
      await settle();
      assert.strictEqual(window.progress.length, 2, "two downloads at once");
      fixture.release();

      assert.strictEqual(await first.path, stored());
      assert.strictEqual(fixture.urls.length, 2);
    });
  });

  suite("what was found", () => {
    test("the check command names the user's own cloudflared", async () => {
      const own = fixture.ownCloudflared("2024.1.0");

      assert.strictEqual(await check({ force: true }), true);

      const text = Messages.CLOUDFLARED_FOUND_OWN("2024.1.0", own);
      assert.deepStrictEqual(messages(), [text]);
      assert.strictEqual(fixture.statusBar.tooltip, text);
    });

    test("the check command names the downloaded copy", async () => {
      fixture.store(CURRENT);

      await check({ force: true });

      assert.deepStrictEqual(messages(), [Messages.CLOUDFLARED_FOUND_DOWNLOADED(CURRENT)]);
    });

    test("the automatic check says nothing", async () => {
      fixture.ownCloudflared();

      assert.strictEqual(await check(), true);
      await require_();

      assert.deepStrictEqual(window.shown, []);
      assert.deepStrictEqual(window.progress, []);
    });
  });

  suite("a slow lookup", () => {
    for (const [name, lookUp] of [
      ["the early check", () => check()],
      ["the start's lookup", () => require_()],
    ] as const) {
      test(`is shown after two seconds, and not before, for ${name}`, async () => {
        const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        let answer!: () => void;
        const own = fixture.ownCloudflared();
        sandbox.stub(fixture.service, "find").returns(
          new Promise((resolve) => {
            answer = () =>
              resolve({ kind: "found", path: own, source: "path", version: "1", outdated: false, discarded: false });
          }),
        );
        const action = lookUp();

        await clock.tickAsync(1999);
        assert.strictEqual(window.progress.length, 0);
        await clock.tickAsync(1);
        assert.strictEqual(window.progress.length, 1);
        assert.strictEqual(window.progress[0].title, Messages.CLOUDFLARED_LOOKING);
        assert.strictEqual(window.progress[0].done, false);

        answer();
        await action;
        await until(() => window.progress[0].done, "the progress closing");
      });
    }

    test("a quick lookup shows nothing, however long the dialog then stays", async () => {
      const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let press!: () => void;
      window.answer = () => new Promise((resolve) => (press = () => resolve(undefined)));
      const action = check();
      await until(() => window.shown.length === 1, "the offer");

      await clock.tickAsync(5000);

      assert.deepStrictEqual(window.progress, []);
      press();
      await action;
    });
  });

  suite("replacing an older copy", () => {
    let older: string;
    const updated = Messages.CLOUDFLARED_UPDATED(CURRENT);
    const failed = (reason: string) => Messages.CLOUDFLARED_UPDATE_FAILED(CURRENT, reason, OLDER);
    const finished = () => window.progress.length > 0 && window.progress.every((progress) => progress.done);

    setup(() => {
      older = fixture.store(OLDER);
    });

    test("uses the old copy at once, and says so when the new one is in place", async () => {
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };

      assert.strictEqual(await require_(), older);

      await until(() => window.progress[0]?.messages.length === 2, "bytes arriving");
      assert.strictEqual(window.progress[0].cancellable, true);
      assert.strictEqual(window.progress[0].messages[0], Messages.CLOUDFLARED_UPDATING(CURRENT, 0));
      assert.deepStrictEqual(window.shown, [], "asked, or spoke too soon");
      fixture.release();
      await until(() => window.shown.length > 0, "the result");
      assert.deepStrictEqual(messages(), [updated]);
      assert.strictEqual(fixture.statusBar.tooltip, Messages.CLOUDFLARED_FOUND_DOWNLOADED(CURRENT));
      assert.strictEqual(await require_(), fixture.storedFile(CURRENT));
      assert.ok(fs.existsSync(older), "the copy that was in use was removed");
    });

    test("says why it failed, keeps the old copy and does not try again", async () => {
      fixture.answer = { status: 404, body: Buffer.alloc(0) };

      assert.strictEqual(await require_(), older);
      await until(() => window.shown.length > 0, "the failure");

      assert.deepStrictEqual(window.shown, [
        { kind: "warning", message: failed("the server answered 404"), modal: false, buttons: [] },
      ]);
      assert.strictEqual(await require_(), older);
      assert.strictEqual(await check(), true);
      assert.strictEqual(fixture.urls.length, 1, "tried again in the same window");
    });

    test("leaves the status bar with the old copy when it fails", async () => {
      fixture.answer = { status: 404, body: Buffer.alloc(0) };

      await require_();
      await until(() => window.shown.length > 0, "the failure");
      await new Promise((resolve) => setImmediate(resolve));

      assert.strictEqual(fixture.statusBar.tooltip, Messages.CLOUDFLARED_FOUND_DOWNLOADED(OLDER));
      assert.strictEqual(fixture.statusBar.command, undefined);
    });

    test("says nothing when cancelled, and does not try again", async () => {
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };
      await require_();
      await until(() => window.progress[0]?.messages.length === 2, "bytes arriving");

      window.progress[0].cancel();
      await until(finished, "the download stopping");

      assert.strictEqual(await require_(), older);
      assert.deepStrictEqual(window.shown, []);
      assert.strictEqual(fixture.urls.length, 1);
    });

    test("is not started when the user's own cloudflared is used", async () => {
      const own = fixture.ownCloudflared();

      assert.strictEqual(await require_(), own);

      assert.deepStrictEqual(fixture.urls, []);
      assert.deepStrictEqual(window.progress, []);
    });

    test("is started by the early check too, once for both lookups", async () => {
      assert.strictEqual(await check(), true);
      assert.strictEqual(await require_(), older);
      await until(() => window.shown.length > 0, "the result");

      assert.deepStrictEqual(messages(), [updated]);
      assert.strictEqual(fixture.urls.length, 1);
    });

    test("says nothing once the window is closing", async () => {
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };
      await require_();
      await until(() => window.progress[0]?.messages.length === 2, "bytes arriving");

      fixture.service.dispose();
      await until(finished, "the download stopping");

      assert.deepStrictEqual(window.shown, []);
    });
  });

  suite("a withdrawn copy", () => {
    let withdrawn: string;
    const downloading = Messages.CLOUDFLARED_WITHDRAWN_DOWNLOADING(WITHDRAWN, CURRENT, 0);
    const failed = (reason: string) => Messages.CLOUDFLARED_WITHDRAWN_FAILED(WITHDRAWN, CURRENT, reason);

    setup(() => {
      withdrawn = fixture.store(WITHDRAWN);
    });

    test("is replaced first, without a question, and the action carries on", async () => {
      assert.strictEqual(await require_(), fixture.storedFile(CURRENT));

      assert.deepStrictEqual(window.texts, [
        downloading,
        Messages.CLOUDFLARED_CHECKING_FILE,
        Messages.CLOUDFLARED_DOWNLOADED(CURRENT),
      ]);
      assert.strictEqual(window.progress[0].cancellable, true);
      assert.ok(!fixture.runs.includes(withdrawn), "the withdrawn copy was run");
    });

    test("runs nothing when the download fails, and says why", async () => {
      fixture.answer = { status: 503, body: Buffer.alloc(0) };

      await refused();

      assert.deepStrictEqual(window.shown, [
        {
          kind: "error",
          message: failed("the server answered 503"),
          modal: false,
          buttons: [RETRY, INSTRUCTIONS],
        },
      ]);
      assert.deepStrictEqual(fixture.runs, []);
    });

    test("is fetched again on Try Again, and by the next action", async () => {
      fixture.answer = { status: 503, body: Buffer.alloc(0) };
      choose(RETRY, undefined);

      await refused();
      assert.strictEqual(fixture.urls.length, 2);
      fixture.answer = { status: 200, body: program(CURRENT) };

      assert.strictEqual(await require_(), fixture.storedFile(CURRENT));
      assert.strictEqual(fixture.urls.length, 3);
    });

    test("runs nothing and says nothing when the download is cancelled", async () => {
      fixture.answer = { status: 200, body: program(CURRENT), hold: true };
      const path = require_();
      await until(() => window.progress[0]?.messages.length === 2, "bytes arriving");

      window.progress[0].cancel();

      await assert.rejects(path, CloudflaredNotFoundError);
      assert.deepStrictEqual(window.shown, []);
      assert.deepStrictEqual(fixture.runs, []);
    });

    test("comes after the warning about an older copy that cannot be read", async () => {
      fixture.unreadable.add(fixture.store(OLDER));

      await require_();

      assert.deepStrictEqual(window.texts.slice(0, 2), [
        Messages.CLOUDFLARED_COPY_UNREADABLE("EACCES"),
        downloading,
      ]);
    });

    test("comes after the warning about an older copy that would not run", async () => {
      fixture.store(OLDER);
      fixture.failures.set(OLDER, "ENOEXEC");

      await require_();

      assert.deepStrictEqual(window.texts.slice(0, 2), [
        Messages.CLOUDFLARED_COPY_WOULD_NOT_RUN(OLDER, "ENOEXEC"),
        downloading,
      ]);
    });
  });

  test("a current release with no build asks for nothing", async () => {
    const releases = [{ ...release(CURRENT), builds: {} }];
    fixture = use(new CloudflaredFixture({ releases }));

    await refused();

    assert.deepStrictEqual(window.shown[0].buttons, [INSTRUCTIONS]);
    assert.deepStrictEqual(fixture.urls, []);
  });
});
