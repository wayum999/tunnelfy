/**
 * The box for a quick tunnel's port or address: it lists the ports the search finds and takes any
 * typed value the one rule for typed text accepts.
 */
import * as vscode from "vscode";
import { ListeningPort } from "../services/listeningPorts";
import { readLocalAddress } from "../services/localAddress";
import { Messages } from "../utils/messages";

interface AddressItem extends vscode.QuickPickItem {
  /** What picking the item gives; nothing for the note that the typed text is not valid */
  value?: number | string;
  /** The box's text when the item was listed */
  typed: string;
}

function portItem({ port, program }: ListeningPort, typed: string): AddressItem {
  return { label: String(port), description: program, value: port, typed };
}

/** True when the box still lists the item for this text, so the note has nothing to say */
function matches(item: AddressItem, text: string): boolean {
  const wanted = text.toLowerCase();
  return [item.label, item.description ?? ""].some((part) => part.toLowerCase().includes(wanted));
}

/** The items for the box's text: the typed value first, or the note on it, then the ports */
function itemsFor(typed: string, ports: readonly ListeningPort[]): { items: AddressItem[]; first?: AddressItem } {
  const found = ports.map((port) => portItem(port, typed));
  const text = typed.trim();
  if (!text) {
    return { items: found };
  }
  const value = readLocalAddress(typed);
  let first: AddressItem;
  if (value !== undefined) {
    const description =
      typeof value === "number" ? Messages.QUICK_TUNNEL_BOX_PORT : Messages.QUICK_TUNNEL_BOX_ADDRESS;
    first = { label: text, description, value, typed, alwaysShow: true };
  } else if (found.some((item) => matches(item, text))) {
    return { items: found };
  } else {
    first = { label: Messages.ADDRESS_INPUT_VALIDATION_ERROR, typed, alwaysShow: true };
  }
  return { items: [first, ...found], first };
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
    const list = () => {
      const { items, first } = itemsFor(box.value, ports);
      box.items = items;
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
      // Enter can arrive before the list for the last keys does: then the text decides
      const value = picked && picked.typed === box.value ? picked.value : readLocalAddress(box.value);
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
