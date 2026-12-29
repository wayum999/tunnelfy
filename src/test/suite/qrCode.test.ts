import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import qrcode from "qrcode-generator";
import { qrCodeSvg } from "../../services/qrCode";

const MARGIN = 4;

/** The dark squares of a drawing, as "column,row" in modules from the corner of the white square */
function darkSquares(svg: string): string[] {
  const data = /<path fill="#000" d="([^"]*)"\/>/.exec(svg)?.[1];
  assert.ok(data, "no black path in the drawing");
  const squares = data.match(/M\d+ \d+h1v1h-1z/g) ?? [];
  assert.strictEqual(squares.join(""), data, "the path holds something else than single squares");
  return squares.map((square) => /M(\d+) (\d+)/.exec(square)!.slice(1).join(","));
}

/** The same squares as the encoder gives them, at error correction M, behind the margin */
function encodersGrid(text: string): { modules: number; dark: string[] } {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  const modules = code.getModuleCount();
  const dark: string[] = [];
  for (let row = 0; row < modules; row++) {
    for (let column = 0; column < modules; column++) {
      if (code.isDark(row, column)) {
        dark.push(`${column + MARGIN},${row + MARGIN}`);
      }
    }
  }
  return { modules, dark };
}

const ADDRESS = "https://alpha-bravo-charlie-delta.trycloudflare.com";
const LONG_ADDRESS = `https://${"made-up-and-very-long-".repeat(12)}.trycloudflare.com`;

suite("The QR code of an address (TUNNEL-101)", () => {
  for (const [what, address] of [
    ["an address", ADDRESS],
    ["a long address", LONG_ADDRESS],
  ] as const) {
    test(`${what} is drawn square for square as the encoder gives it`, () => {
      const { dark } = encodersGrid(address);

      assert.deepStrictEqual(darkSquares(qrCodeSvg(address)).sort(), dark.sort());
    });

    test(`${what} has a white margin of four modules on every side`, () => {
      const svg = qrCodeSvg(address);
      const side = encodersGrid(address).modules + 2 * MARGIN;

      assert.ok(svg.includes(`viewBox="0 0 ${side} ${side}"`), "the white square has another size");
      assert.ok(svg.includes(`<rect width="${side}" height="${side}" fill="#fff"/>`), "no white square under all of it");
      const places = darkSquares(svg).map((square) => square.split(",").map(Number));
      const columns = places.map(([column]) => column);
      const rows = places.map(([, row]) => row);
      assert.deepStrictEqual(
        [Math.min(...columns), Math.min(...rows), Math.max(...columns) + 1, Math.max(...rows) + 1],
        [MARGIN, MARGIN, side - MARGIN, side - MARGIN],
      );
    });
  }

  test("only black and white are used, whatever the theme", () => {
    const colours = qrCodeSvg(ADDRESS).match(/(fill|stroke|color)="[^"]*"/g);

    assert.deepStrictEqual(colours, ['fill="#fff"', 'fill="#000"']);
  });

  test("the drawing holds nothing that runs or is loaded", () => {
    const svg = qrCodeSvg(ADDRESS);

    assert.ok(!/<script|<image|<use|href=|url\(| on\w+=/.test(svg), svg.slice(0, 200));
  });

  test("the package's licence notice is one of the files that are packaged", () => {
    const root = path.resolve(__dirname, "../../../..");
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const notice = fs.readFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), "utf8");

    assert.ok(manifest.files.includes("THIRD_PARTY_NOTICES.md"));
    assert.strictEqual(manifest.dependencies["qrcode-generator"], "2.0.4");
    assert.ok(notice.includes("Copyright (c) 2009 Kazuhiko Arase"));
    assert.ok(notice.includes("The above copyright notice and this permission notice shall be included"));
  });
});
