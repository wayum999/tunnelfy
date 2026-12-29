/**
 * The box for a quick tunnel's port or address: it lists the ports the search finds and takes any
 * typed value the one rule for typed text accepts.
 */
import * as vscode from "vscode";
import { ListeningPort } from "../services/listeningPorts";
import { readLocalAddress } from "../services/localAddress";
import { Messages } from "../utils/messages";

interface AddressItem extends vscode.QuickPickItem {
  /** What picking the item gives; a line, a note or a filler gives nothing */
  value?: number | string;
}

/*
 * VS Code's window names a picked entry by its position alone, and the position is looked up in the
 * newest list. Enter can arrive before the window has that list, and the window filters and
 * highlights the older one by itself. So a port's position is never used by a later list: the
 * first position holds the typed value, a note, a line or a filler, and each list puts its ports
 * after every position an earlier list gave to a port. A position from an older list then finds no
 * port, and Enter does nothing.
 */

/** Takes a position in the list, and is never shown, highlighted or matched by what is typed */
const FILLER: AddressItem = { label: "", kind: vscode.QuickPickItemKind.Separator };

function portItem({ port, program }: ListeningPort): AddressItem {
  return { label: String(port), description: program, value: port };
}

/** True when the box still lists the item for this text, so the note has nothing to say */
function matches(item: AddressItem, text: string): boolean {
  const wanted = text.toLowerCase();
  return [item.label, item.description ?? ""].some((part) => part.toLowerCase().includes(wanted));
}

/**
 * The entry that goes before the ports: the typed value, the note on it, or for an empty box the
 * line that asks for one. There is none when the text only filters the ports.
 */
function firstFor(typed: string, found: readonly AddressItem[]): AddressItem | undefined {
  const text = typed.trim();
  if (!text) {
    return found.length ? { label: Messages.QUICK_TUNNEL_BOX_PICK, alwaysShow: true } : undefined;
  }
  const value = readLocalAddress(typed);
  if (value !== undefined) {
    const description =
      typeof value === "number" ? Messages.QUICK_TUNNEL_BOX_PORT : Messages.QUICK_TUNNEL_BOX_ADDRESS;
    return { label: text, description, value, alwaysShow: true };
  }
  if (found.some((item) => matches(item, text))) {
    return undefined;
  }
  return { label: Messages.ADDRESS_INPUT_VALIDATION_ERROR, alwaysShow: true };
}

/**
 * Asks for a port or address. The box opens at once; the ports are added when the search ends.
 * @returns what readLocalAddress makes of the choice, or nothing if the box was closed
 */
export function pickAddress(search: Promise<readonly ListeningPort[]>): Promise<number | string | undefined> {
  return new Promise((resolve) => {
    const box = vscode.window.createQuickPick<AddressItem>();
    let ports: readonly ListeningPort[] = [];
    let over = false;
    /** How many positions after the first one earlier lists have given to ports */
    let used = 0;
    const list = () => {
      const found = ports.map(portItem);
      const first = firstFor(box.value, found);
      if (found.length) {
        box.items = [first ?? FILLER, ...new Array<AddressItem>(used).fill(FILLER), ...found];
        used += found.length;
      } else {
        box.items = first ? [first] : [];
      }
      // So that Enter takes the typed value, not a port that only contains it
      if (first) {
        box.activeItems = [first];
      }
    };
    const end = (value?: number | string) => {
      if (!over) {
        over = true;
        box.dispose();
        resolve(value);
      }
    };

    box.title = Messages.QUICK_TUNNEL_BOX_TITLE;
    box.placeholder = Messages.QUICK_TUNNEL_BOX_PLACEHOLDER;
    box.ignoreFocusOut = true;
    box.matchOnDescription = true;
    box.busy = true;
    box.onDidChangeValue(list);
    box.onDidAccept(() => {
      const [picked] = box.selectedItems;
      // While the window has no entry to pick, the text decides, but only if nothing was picked
      // before: an older pick stays selected, and having no value, it makes Enter do nothing. A
      // filler, which Enter from an older list can pick, has no value either
      const value = picked ? picked.value : readLocalAddress(box.value);
      if (value !== undefined) {
        end(value);
      }
    });
    box.onDidHide(() => end());
    box.show();

    const searchEnded = (found: readonly ListeningPort[]) => {
      if (!over) {
        ports = found;
        box.busy = false;
        list();
      }
    };
    search.then(searchEnded, () => searchEnded([]));
  });
}
