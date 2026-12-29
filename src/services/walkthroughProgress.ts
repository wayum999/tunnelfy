/**
 * The ticks of the Get Started walkthrough. A step ticks when VS Code sees one of its context keys
 * become true, and only this module knows those keys.
 *
 * Each step has two. VS Code does not tick a step for a key that was already true when it first
 * loaded the walkthroughs, so `shown` is a second key, set only after the walkthrough has been
 * opened from here, for what was learned before.
 */

import * as vscode from "vscode";
import { Logger, LogComponent } from "../utils/logger";

/** The steps, in the order the walkthrough shows them */
export const WALKTHROUGH_STEPS = ["quickTunnel", "openAddress", "profile", "tunnel", "serviceFiles"] as const;
export type WalkthroughStep = (typeof WALKTHROUGH_STEPS)[number];
type KeyKind = "done" | "shown";

const WALKTHROUGH_ID = "getStarted";

/** The steps whose result this window has seen. Nothing is stored */
const reached = new Set<WalkthroughStep>();
/** The steps whose `done` key VS Code has been told, or is being told */
const told = new Set<WalkthroughStep>();

export function walkthroughKey(kind: KeyKind, step: WalkthroughStep): string {
  return `tunnelfy.walkthrough.${kind}.${step}`;
}

/** Never rejects: a tick that cannot be set is logged, and false says so */
async function setKey(kind: KeyKind, step: WalkthroughStep): Promise<boolean> {
  const key = walkthroughKey(kind, step);
  try {
    await vscode.commands.executeCommand("setContext", key, true);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    Logger.getInstance().warn(LogComponent.EXTENSION, `Could not set the walkthrough key ${key}: ${reason}`);
    return false;
  }
}

/** Notes that a step's result has happened. Returns at once and never throws */
export function stepReached(step: WalkthroughStep): void {
  reached.add(step);
  if (told.has(step)) {
    return;
  }
  told.add(step);
  void setKey("done", step).then((set) => {
    if (!set) {
      told.delete(step);
    }
  });
}

/**
 * Opens the walkthrough and then ticks the steps already reached.
 *
 * @throws if VS Code cannot open the walkthrough
 */
export async function openWalkthrough(extensionId: string): Promise<void> {
  await vscode.commands.executeCommand(
    "workbench.action.openWalkthrough",
    `${extensionId}#${WALKTHROUGH_ID}`,
    false,
  );
  await Promise.all(Array.from(reached, (step) => setKey("shown", step)));
}

/** Forgets every step, so that each test starts as a new window does */
export function resetWalkthroughProgress(): void {
  reached.clear();
  told.clear();
}
