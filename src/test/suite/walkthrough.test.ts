import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { walkthroughKey, WALKTHROUGH_STEPS } from "../../services/walkthroughProgress";
import { waitForExtensionActivation } from "./testUtils";

// Reads what VS Code reads: the extension's package.json and the picture files.
// How VS Code draws them cannot be seen from here

interface Step {
  id: string;
  title: string;
  description: string;
  media: { svg: string; altText: string };
  completionEvents: string[];
}

interface Walkthrough {
  id: string;
  title: string;
  description: string;
  steps: Step[];
}

const COMPUTER = "images/walkthrough/computer-to-public-address.svg";
const PHONE = "images/walkthrough/browser-and-phone.svg";
const SERVER = "images/walkthrough/service-files-on-a-server.svg";

const COMPUTER_ALT = "A computer reaches a browser on the internet through Cloudflare.";

const LABELS: Record<string, string[]> = {
  [COMPUTER]: ["Your computer", "Cloudflare", "Public address"],
  [PHONE]: ["Browser", "Phone"],
  [SERVER]: ["Service file", "Token (private)", "Server"],
};

/** The words of each step, one line of the description to a row */
const STEPS = [
  {
    title: "Start a quick tunnel",
    lines: [
      "A quick tunnel gives a server on your computer a public address. No Cloudflare account is needed. Start your server first.",
      "**Anyone who has the address can reach that port.** The address is temporary: it stops working when the tunnel stops.",
      "If cloudflared is missing, Tunnelfy offers to download it.",
      "[Create Quick Tunnel](command:tunnelfy.createQuickTunnel)",
    ],
    picture: COMPUTER,
    altText: COMPUTER_ALT,
  },
  {
    title: "Open it, or scan it with your phone",
    lines: [
      "With a quick tunnel running, open its address in your browser, or show it as a QR code and point your phone's camera at it.",
      "[Open in Browser](command:tunnelfy.openQuickTunnel)",
      "[Show QR Code](command:tunnelfy.showQuickTunnelQr)",
    ],
    picture: PHONE,
    altText: "The same page on a computer and on a phone.",
  },
  {
    title: "Add your Cloudflare API token",
    lines: [
      "From here on you need a Cloudflare account and an API token.",
      "On Cloudflare's API Tokens page choose **Create Token**, with these permissions: **Account: Account Settings: Read**, **Account: Cloudflare Tunnel: Edit**, **Zone: Zone: Read** and **Zone: DNS: Edit**.",
      "Then create a profile. Where Tunnelfy asks for an API key, paste the token.",
      "[Open the API Tokens page](https://dash.cloudflare.com/?to=/:account/settings/profile/api-tokens)",
      "[Create Profile](command:tunnelfy.createProfile)",
    ],
    picture: COMPUTER,
    altText: COMPUTER_ALT,
  },
  {
    title: "Create a permanent tunnel",
    lines: [
      "A permanent tunnel has an address on your own domain that stays the same. It is public too. You need a profile and a domain in your Cloudflare account.",
      "After creating it, press **Start Tunnel** on its row to choose what it serves and its address.",
      "[Create Tunnel](command:tunnelfy.createTunnel)",
    ],
    picture: COMPUTER,
    altText: COMPUTER_ALT,
  },
  {
    title: "Keep it running without VS Code",
    lines: [
      "Tunnelfy writes the files for Docker Compose or a systemd service, so that the tunnel can run on a server by itself.",
      "Open a folder first, so that the files are saved there. One of them holds the tunnel's token: keep it private.",
      "[Generate Service](command:tunnelfy.generateService)",
    ],
    picture: SERVER,
    altText: "Two files, one of them private, go to a server.",
  },
];

const GET_STARTED_LINE = "New to Tunnelfy? [Get started](command:tunnelfy.openWalkthrough)";

// A drawing is shapes and labels and nothing else. Anything not listed here
// fails: style, script, image, links and every other way to fix a colour
const ELEMENTS = ["svg", "path", "rect", "circle", "text"];
const ATTRIBUTES = [
  "xmlns", "viewBox", "x", "y", "width", "height", "rx", "cx", "cy", "r", "d",
  "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
  "font-family", "font-size", "text-anchor",
];
const THEME_COLOUR = /^(none|var\(--vscode-[\w-]+\))$/;

interface Element {
  name: string;
  attributes: Record<string, string>;
}

/** The elements and labels of a drawing. Fails on anything it cannot read, so nothing is skipped */
function readDrawing(file: string, source: string): { elements: Element[]; labels: string[] } {
  const elements: Element[] = [];
  const labels: string[] = [];
  const tag = /<\/[\w:-]+>|<([\w:-]+)((?:\s+[\w:-]+="[^"<>]*")*)\s*(\/?)>/g;
  let end = 0;
  let inText = false;
  const between = (text: string) => {
    assert.ok(!text.includes("<"), `${file}: markup the check cannot read: ${text.trim()}`);
    if (inText) {
      labels.push(text);
    } else {
      assert.strictEqual(text.trim(), "", `${file}: words outside a label`);
    }
  };

  for (const match of source.matchAll(tag)) {
    const [whole, name, attributes, selfClosed] = match;
    between(source.slice(end, match.index));
    end = (match.index ?? 0) + whole.length;
    inText = name === "text" && !selfClosed;
    if (name) {
      elements.push({
        name,
        attributes: Object.fromEntries(
          Array.from(attributes.matchAll(/([\w:-]+)="([^"]*)"/g), (found) => [found[1], found[2]]),
        ),
      });
    }
  }
  between(source.slice(end));
  return { elements, labels };
}

suite("Walkthrough manifest and pictures", () => {
  let extension: vscode.Extension<unknown>;
  let manifest: any;
  let walkthrough: Walkthrough;

  suiteSetup(async () => {
    extension = (await waitForExtensionActivation())!;
    manifest = extension.packageJSON;
    walkthrough = manifest.contributes.walkthroughs[0];
  });

  const onDisk = (file: string) => path.join(extension.extensionPath, file);

  test("one walkthrough of five steps, in the words of the plan", () => {
    assert.strictEqual(manifest.contributes.walkthroughs.length, 1);
    // No "when" and no "featuredFor"
    assert.deepStrictEqual(Object.keys(walkthrough).sort(), ["description", "id", "steps", "title"]);
    assert.strictEqual(walkthrough.id, "getStarted");
    assert.strictEqual(walkthrough.title, "Get started with Tunnelfy");
    assert.strictEqual(
      walkthrough.description,
      "Put a local server on a public address, then set up one that stays.",
    );
    assert.deepStrictEqual(walkthrough.steps.map((step) => step.id), [...WALKTHROUGH_STEPS]);
    assert.strictEqual(walkthrough.steps.length, 5);
    assert.deepStrictEqual(
      walkthrough.steps.map((step) => ({
        title: step.title,
        lines: step.description.split("\n"),
        picture: step.media.svg,
        altText: step.media.altText,
      })),
      STEPS,
    );
  });

  test("every linked command is contributed and registered", async () => {
    const linkedIn = (texts: string[]) =>
      texts.flatMap((text) => Array.from(text.matchAll(/\]\(command:([^)?\s]+)/g), (link) => link[1]));
    const fromSteps = linkedIn(walkthrough.steps.map((step) => step.description));
    const fromViews = linkedIn(manifest.contributes.viewsWelcome.map((view: any) => view.contents));
    assert.ok(fromSteps.length > 0 && fromViews.length > 0, "no command link was found");

    const contributed: string[] = manifest.contributes.commands.map((command: any) => command.command);
    const registered = await vscode.commands.getCommands(true);
    for (const command of [...fromSteps, ...fromViews]) {
      assert.ok(contributed.includes(command), `${command} is linked but not contributed`);
      assert.ok(registered.includes(command), `${command} is linked but not registered`);
    }
  });

  test("every step ticks on its two context keys and on nothing else", () => {
    const set: string[] = WALKTHROUGH_STEPS.flatMap((step) => [
      `onContext:${walkthroughKey("done", step)}`,
      `onContext:${walkthroughKey("shown", step)}`,
    ]);
    for (const step of walkthrough.steps) {
      for (const event of step.completionEvents) {
        assert.ok(set.includes(event), `${event} is never set by Tunnelfy`);
      }
    }
    assert.deepStrictEqual(
      walkthrough.steps.flatMap((step) => step.completionEvents),
      set,
    );
    assert.deepStrictEqual(walkthrough.steps.map((step) => step.completionEvents.length), [2, 2, 2, 2, 2]);
  });

  test("every picture is on disk and in the package", () => {
    for (const step of walkthrough.steps) {
      assert.ok(fs.existsSync(onDisk(step.media.svg)), `${step.media.svg} is not on disk`);
      assert.ok(manifest.files.includes(step.media.svg), `${step.media.svg} is not in "files"`);
    }
    const pictures = Object.keys(LABELS).sort();
    assert.deepStrictEqual(
      manifest.files.filter((file: string) => file.startsWith("images/walkthrough/")).sort(),
      pictures,
    );
    assert.deepStrictEqual(
      fs.readdirSync(onDisk("images/walkthrough")).map((file) => `images/walkthrough/${file}`).sort(),
      pictures,
    );
  });

  test("every picture is a drawing in the theme's colours, with no style and nothing from outside", () => {
    for (const [file, expectedLabels] of Object.entries(LABELS)) {
      const source = fs.readFileSync(onDisk(file), "utf8");
      assert.ok(Buffer.byteLength(source) < 6 * 1024, `${file} is 6 KB or more`);

      const { elements, labels } = readDrawing(file, source);
      assert.deepStrictEqual(labels, expectedLabels, `${file}: labels`);

      const [root, ...shapes] = elements;
      assert.deepStrictEqual(
        root,
        { name: "svg", attributes: { xmlns: "http://www.w3.org/2000/svg", viewBox: "0 0 480 320" } },
        `${file}: the root has the view box and no size`,
      );

      for (const { name, attributes } of shapes) {
        assert.ok(name !== "svg" && ELEMENTS.includes(name), `${file}: <${name}> is not allowed`);
        for (const attribute of Object.keys(attributes)) {
          assert.ok(
            attribute !== "xmlns" && ATTRIBUTES.includes(attribute),
            `${file}: the attribute "${attribute}" is not allowed on <${name}>`,
          );
        }
        assert.ok(attributes.fill !== undefined, `${file}: a <${name}> states no fill`);
        for (const paint of [attributes.fill, attributes.stroke ?? "none"]) {
          assert.ok(THEME_COLOUR.test(paint), `${file}: "${paint}" is not a theme colour`);
        }
        if ((attributes.stroke ?? "none") !== "none") {
          assert.strictEqual(attributes["stroke-width"], "3", `${file}: a line that is not 3 px`);
        }
        if (name === "text") {
          assert.strictEqual(attributes["font-size"], "22", `${file}: a label that is not 22 px`);
          assert.strictEqual(attributes["font-family"], "var(--vscode-font-family)", `${file}: a label's font`);
        }
      }
    }
  });

  test("the empty Profiles and Quick Tunnels views link to Get Started", () => {
    const linking = manifest.contributes.viewsWelcome
      .filter((view: any) => view.contents.split("\n")[1] === GET_STARTED_LINE)
      .map((view: any) => view.view);
    assert.deepStrictEqual(linking, ["tunnelfy-profiles", "tunnelfy-quick-tunnels"]);
  });

  test("the Get Started command is contributed and hidden from the palette", () => {
    assert.deepStrictEqual(
      manifest.contributes.commands.find((command: any) => command.command === "tunnelfy.openWalkthrough"),
      { command: "tunnelfy.openWalkthrough", title: "Open Get Started", category: "Tunnelfy" },
    );
    assert.deepStrictEqual(
      manifest.contributes.menus.commandPalette.filter((entry: any) => entry.command === "tunnelfy.openWalkthrough"),
      [{ command: "tunnelfy.openWalkthrough", when: "false" }],
    );
  });
});
