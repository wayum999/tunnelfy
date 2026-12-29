import * as sinon from "sinon";
import * as vscode from "vscode";
// The module object, so a stub of the search is what the create command calls
import * as listeningPorts from "../../services/listeningPorts";

type Listener<T> = (value: T) => void;

/** Stands in for a box of createQuickPick, which a test cannot type into */
export class FakeQuickPick {
  title?: string;
  placeholder?: string;
  ignoreFocusOut = false;
  matchOnDescription = false;
  busy = false;
  value = "";
  activeItems: readonly any[] = [];
  selectedItems: readonly any[] = [];
  shown = false;
  disposed = false;
  private listed: readonly any[] = [];
  private readonly listeners = {
    value: [] as Listener<string>[],
    accept: [] as Listener<void>[],
    hide: [] as Listener<void>[],
  };

  /** Called once the box is shown */
  onShow?: () => void;

  get items(): readonly any[] {
    return this.listed;
  }

  /**
   * VS Code picks an active item of its own, which may not be the first one listed, as it sorts by
   * how well an item matches. Taking the last one shows whether the code under test says which.
   * A separator is never active.
   */
  set items(items: readonly any[]) {
    this.listed = items;
    this.activeItems = items.filter((item) => item.kind !== vscode.QuickPickItemKind.Separator).slice(-1);
  }

  private on<T>(listeners: Listener<T>[]) {
    return (listener: Listener<T>) => {
      listeners.push(listener);
      return { dispose: () => undefined };
    };
  }

  readonly onDidChangeValue = this.on(this.listeners.value);
  readonly onDidAccept = this.on(this.listeners.accept);
  readonly onDidHide = this.on(this.listeners.hide);

  show(): void {
    this.shown = true;
    this.onShow?.();
  }

  /** As VS Code does, the box says it is hidden when it is disposed, once */
  dispose(): void {
    if (!this.disposed) {
      this.disposed = true;
      this.hide();
    }
  }

  type(value: string): void {
    this.value = value;
    this.listeners.value.forEach((listener) => listener(value));
  }

  /** Presses Enter, which takes the active item */
  enter(): void {
    this.enterAt(this.listed.indexOf(this.activeItems[0]));
  }

  /**
   * VS Code's window names a picked entry by its position alone, and the position is looked up in
   * the newest list. With a position taken from an earlier list, this is Enter pressed before the
   * window had the newest one. With no entry highlighted (-1) the window names none, and the
   * selection stays what it was; a position the newest list does not have picks nothing.
   */
  enterAt(position: number): void {
    if (position >= 0) {
      this.selectedItems = this.listed.slice(position, position + 1);
    }
    this.listeners.accept.forEach((listener) => listener());
  }

  /** Leaves the box, as Escape does */
  hide(): void {
    this.listeners.hide.forEach((listener) => listener());
  }
}

/** Makes every new box a fake one, and hands them out in the order they are made */
export function fakeQuickPicks(sandbox: sinon.SinonSandbox, onShow?: (box: FakeQuickPick) => void): FakeQuickPick[] {
  const boxes: FakeQuickPick[] = [];
  sandbox.stub(vscode.window, "createQuickPick").callsFake((() => {
    const box = new FakeQuickPick();
    if (onShow) {
      box.onShow = () => setImmediate(() => onShow(box));
    }
    boxes.push(box);
    return box;
  }) as never);
  return boxes;
}

/**
 * For a test of the create command: no port of this machine is read, and its box is given the text
 * of `address` and Enter. A box that stays open is left, as a user who gives up would.
 */
export function typeInAddressBox(sandbox: sinon.SinonSandbox, address: () => string): FakeQuickPick[] {
  sandbox.stub(listeningPorts, "findListeningPorts").resolves([]);
  return fakeQuickPicks(sandbox, (box) => {
    box.type(address());
    box.enter();
    if (!box.disposed) {
      box.hide();
    }
  });
}
