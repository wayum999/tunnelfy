/** Draws a QR code on this machine. The one file that uses the QR package. */
import qrcode from "qrcode-generator";

/** The white margin around the code, in modules, which a camera needs to find it */
const MARGIN = 4;

/**
 * The text as a QR code, error correction M: black squares on a white square, in every theme. One
 * module is one unit, so whoever shows the drawing gives it its size.
 */
export function qrCodeSvg(text: string): string {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  const modules = code.getModuleCount();
  const side = modules + 2 * MARGIN;
  let dark = "";
  for (let row = 0; row < modules; row++) {
    for (let column = 0; column < modules; column++) {
      if (code.isDark(row, column)) {
        dark += `M${column + MARGIN} ${row + MARGIN}h1v1h-1z`;
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges">` +
    `<rect width="${side}" height="${side}" fill="#fff"/><path fill="#000" d="${dark}"/></svg>`
  );
}
