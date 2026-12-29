/**
 * Finds the ports that local servers listen on, and keeps only those that may be suggested for a
 * public tunnel. Only the system's own lists are read: nothing is sent and no port is connected to.
 * The Windows and macOS readings are written from documented formats and were not tried there.
 */
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { ExecFileFn } from "./cloudflared/processIdentity";

export interface ListeningPort {
  port: number;
  program?: string;
}

export interface Listener {
  address: string;
  port: number;
  pid?: number;
  program?: string;
  /** The program's file, where the system tells it (Linux) */
  path?: string;
}

/** A listening socket of /proc, which names no process but the socket's number */
export interface ProcListener extends Listener {
  inode: string;
}

export interface ListeningPortsOptions {
  /** Process numbers of the tunnels Tunnelfy runs */
  tunnelPids?: readonly number[];
  /** Receives why the search found less than it could */
  log?: (reason: string) => void;
  timeLimitMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  ownPid?: number;
  parentPid?: number;
  readFile?: (file: string) => Promise<string>;
  readdir?: (folder: string) => Promise<string[]>;
  readlink?: (link: string) => Promise<string>;
  execFile?: ExecFileFn;
}

export const DEFAULT_SEARCH_TIME_LIMIT_MS = 3000;

/** A listener on any other address cannot be reached as http://localhost:<port> */
const REACHABLE_ADDRESSES = new Set(["0.0.0.0", "::", "*", "127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Below this belong system services, of which only a web server's port is offered */
const FIRST_USER_PORT = 1024;
const WEB_PORT = 80;

const NOT_OFFERED_PORTS: ReadonlyArray<readonly [number, number?]> = [
  // Data stores
  [1433], [1434], [1521], [2181], [2379], [2380], [3306], [5432], [5433], [5984], [6379], [7474],
  [7687], [8086], [9042], [9092], [9200], [9300], [11211], [27017], [27018], [27019], [33060],
  // Message brokers
  [1883], [4222], [5672], [8883], [61616],
  // File sharing
  [2049],
  // Remote login and screens
  [2222], [3389], [5900, 5909], [5985], [5986], [6000, 6063],
  // Container control
  [2375], [2376], [6443], [10250],
  // Debuggers
  [5005], [9222], [9229], [9230],
  // Windows services
  [5040], [5357],
  // cloudflared's own
  [20241, 20245],
];

/** Compared in lower case and without ".exe" */
const NOT_OFFERED_PROGRAMS = new Set(
  [
    "cloudflared", "sshd", "ssh", "dropbear", "telnetd", "xrdp", "xrdp-sesman", "Xvnc", "x11vnc",
    "screensharingd", "ARDAgent", "mysqld", "mariadbd", "postgres", "postmaster", "mongod", "mongos",
    // Debian and Ubuntu start Redis and Valkey through a link to the "check-rdb" program
    "redis-server", "valkey-server", "redis-check-rdb", "valkey-check-rdb", "memcached", "sqlservr", "influxd", "etcd", "master", "exim4",
    "dovecot", "smbd", "nmbd", "systemd", "systemd-resolved", "dnsmasq", "named", "rpcbind", "cupsd",
    "svchost", "lsass", "wininit", "services", "spoolsv", "dockerd", "containerd", "tailscaled",
    "rapportd", "ControlCenter",
  ].map((name) => name.toLowerCase()),
);

/** VS Code and VS Code Insiders, in lower case; each also has helpers, whose names go on */
const EDITOR_PROGRAMS = new Set(["code", "code-insiders", "code - insiders"]);
const EDITOR_HELPERS = ["code helper", "code - insiders helper"];
/** The folders a remote VS Code runs from on Linux */
const EDITOR_SERVER_FOLDERS = [".vscode-server", ".vscode-server-insiders"];
/** Where a dev container has them; a folder of the same name anywhere else is the user's own */
const CONTAINER_SERVER_PATHS = ["/vscode/vscode-server/", "/vscode/vscode-server-insiders/"];

const runsFromEditorServer = (file: string) =>
  file.split("/").some((folder) => EDITOR_SERVER_FOLDERS.includes(folder)) ||
  CONTAINER_SERVER_PATHS.some((start) => file.startsWith(start));

/** A Python debugger's port; other programs on it are offered */
const PYTHON_DEBUGGER_PORT = 5678;

/** The bytes of an address as /proc prints it: words of four bytes, each back to front */
function procAddress(hex: string): string {
  const bytes = (hex.match(/.{8}/g) as string[])
    .flatMap((word) => (word.match(/../g) as string[]).reverse())
    .map((byte) => parseInt(byte, 16));
  if (bytes.length === 4) {
    return bytes.join(".");
  }
  const zeros = (count: number) => bytes.slice(0, count).every((byte) => byte === 0);
  if (zeros(15) && bytes[15] <= 1) {
    return bytes[15] === 1 ? "::1" : "::";
  }
  if (zeros(10) && bytes[10] === 255 && bytes[11] === 255) {
    return `::ffff:${bytes.slice(12).join(".")}`;
  }
  return (hex.match(/.{4}/g) as string[]).join(":");
}

/** The listening sockets in the text of /proc/net/tcp or /proc/net/tcp6 */
export function parseProcNetTcp(text: string): ProcListener[] {
  const listeners: ProcListener[] = [];
  for (const line of text.split("\n")) {
    // sl, local address, remote address, state, queues, timer, retransmits, uid, timeout, inode
    const fields = line.trim().split(/\s+/);
    const local = fields[1]?.match(/^([0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4})$/i);
    if (fields[3] === "0A" && local) {
      listeners.push({ address: procAddress(local[1]), port: parseInt(local[2], 16), inode: fields[9] });
    }
  }
  return listeners;
}

/**
 * Known by its remote address, which only a listening socket has: the headings and the state
 * word of netstat are in the system's language.
 */
const NETSTAT_LISTENING = /^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s.*?(\d+)\s*$/;

const withoutBrackets = (address: string) => address.replace(/^\[|\]$/g, "");

/** The listening sockets in what `netstat -ano` prints */
export function parseNetstat(text: string): Listener[] {
  const listeners: Listener[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [, local, pid] = line.match(NETSTAT_LISTENING) ?? [];
    const [, address, port] = local?.match(/^(.*):(\d+)$/) ?? [];
    if (port) {
      listeners.push({ address: withoutBrackets(address), port: Number(port), pid: Number(pid) });
    }
  }
  return listeners;
}

/** Process number to program name, from what `tasklist /FO CSV /NH` prints */
export function parseTasklist(text: string): Map<number, string> {
  const names = new Map<number, string>();
  for (const line of text.split(/\r?\n/)) {
    const [, name, pid] = line.match(/^"([^"]+)","(\d+)"/) ?? [];
    if (pid) {
      names.set(Number(pid), name);
    }
  }
  return names;
}

/** The listening sockets in the field output of lsof: p starts a process, c names it, n is a socket */
export function parseLsof(text: string): Listener[] {
  const listeners: Listener[] = [];
  let pid: number | undefined;
  let program: string | undefined;
  for (const line of text.split("\n")) {
    const value = line.slice(1);
    if (line.startsWith("p")) {
      pid = Number(value);
      program = undefined;
    } else if (line.startsWith("c")) {
      program = value.replace(/\\x([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
    } else if (line.startsWith("n")) {
      const [, address, port] = value.match(/^(.*):(\d+)$/) ?? [];
      if (port) {
        listeners.push({ address: withoutBrackets(address), port: Number(port), pid, program });
      }
    }
  }
  return listeners;
}

function isOfferedPort(port: number): boolean {
  if (port < FIRST_USER_PORT) {
    return port === WEB_PORT;
  }
  return !NOT_OFFERED_PORTS.some(([first, last = first]) => port >= first && port <= last);
}

/** True for a listener whose program or process rules its port out */
function rulesOutItsPort(listener: Listener, ownPids: ReadonlySet<number>): boolean {
  if (listener.pid !== undefined && ownPids.has(listener.pid)) {
    return true;
  }
  if (listener.path !== undefined && runsFromEditorServer(listener.path)) {
    return true;
  }
  const name = listener.program?.toLowerCase().replace(/\.exe$/, "");
  if (name === undefined) {
    return false;
  }
  return (
    NOT_OFFERED_PROGRAMS.has(name) ||
    EDITOR_PROGRAMS.has(name) ||
    EDITOR_HELPERS.some((helper) => name.startsWith(helper)) ||
    (listener.port === PYTHON_DEBUGGER_PORT && name.startsWith("python"))
  );
}

/**
 * The ports that may be suggested, each once and in ascending order. A port is left out when
 * anything that localhost could reach on it is ruled out.
 * @param ownPids processes of VS Code and of Tunnelfy's tunnels
 */
export function offeredPorts(listeners: readonly Listener[], ownPids: readonly number[]): ListeningPort[] {
  const own = new Set(ownPids);
  const reachable = listeners.filter((listener) => REACHABLE_ADDRESSES.has(listener.address));
  const ruledOut = new Set(
    reachable.filter((listener) => rulesOutItsPort(listener, own)).map((listener) => listener.port),
  );
  const offered = new Map<number, ListeningPort>();
  for (const { port, program } of reachable) {
    if (isOfferedPort(port) && !ruledOut.has(port) && !offered.get(port)?.program) {
      offered.set(port, program ? { port, program } : { port });
    }
  }
  return Array.from(offered.values()).sort((a, b) => a.port - b.port);
}

/** One search's way to the system, and where it puts what it learns as it goes */
interface Search {
  readonly io: Required<Pick<ListeningPortsOptions, "readFile" | "readdir" | "readlink" | "execFile">>;
  readonly env: NodeJS.ProcessEnv;
  readonly timeLimitMs: number;
  readonly log: (reason: string) => void;
  readonly found: Listener[];
  /** True once nobody waits for the search any more */
  over: boolean;
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * What a system program prints.
 * @param anyStatus also take what it printed when it ended with a status other than 0
 */
function output(search: Search, file: string, args: string[], anyStatus = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = { windowsHide: true, timeout: search.timeLimitMs, maxBuffer: 4 * 1024 * 1024 };
    search.io.execFile(file, args, options, (error, stdout) => {
      // An exit status is a number; a program that could not run or ran out of time has none
      if (error && !(anyStatus && typeof error.code === "number")) {
        reject(error);
      } else {
        resolve(String(stdout ?? ""));
      }
    });
  });
}

async function searchWindows(search: Search): Promise<void> {
  const root = search.env.SystemRoot;
  const system32 = path.win32.join(root && path.win32.isAbsolute(root) ? root : "C:\\Windows", "System32");
  search.found.push(...parseNetstat(await output(search, path.win32.join(system32, "netstat.exe"), ["-ano"])));
  try {
    const tasklist = path.win32.join(system32, "tasklist.exe");
    const names = parseTasklist(await output(search, tasklist, ["/FO", "CSV", "/NH"]));
    for (const listener of search.found) {
      listener.program = names.get(listener.pid as number);
    }
  } catch (error) {
    search.log(`The ports have no program names: ${reasonOf(error)}`);
  }
}

async function searchMac(search: Search): Promise<void> {
  const args = ["-nP", "+c", "0", "-iTCP", "-sTCP:LISTEN", "-Fpcn"];
  search.found.push(...parseLsof(await output(search, "/usr/sbin/lsof", args, true)));
}

/** The name of a process and, if it can be read, its file */
async function programOf(search: Search, pid: string): Promise<Pick<Listener, "program" | "path">> {
  try {
    const file = (await search.io.readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, "");
    return { program: path.posix.basename(file), path: file };
  } catch {
    try {
      return { program: (await search.io.readFile(`/proc/${pid}/comm`)).trim() || undefined };
    } catch {
      return {};
    }
  }
}

async function searchLinux(search: Search): Promise<void> {
  const tables = await Promise.all(
    ["/proc/net/tcp", "/proc/net/tcp6"].map(async (file) => {
      try {
        return parseProcNetTcp(await search.io.readFile(file));
      } catch (error) {
        search.log(`${file} cannot be read: ${reasonOf(error)}`);
        return [];
      }
    }),
  );
  const sockets = new Map<string, Listener>();
  for (const { inode, ...listener } of tables.flat()) {
    sockets.set(inode, listener);
    search.found.push(listener);
  }
  if (sockets.size === 0) {
    return;
  }

  // A process holds a socket as a file; only the files of the user's own processes can be read
  for (const pid of (await search.io.readdir("/proc")).filter((name) => /^\d+$/.test(name))) {
    if (search.over) {
      return;
    }
    let files: string[];
    try {
      files = await search.io.readdir(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    const links = await Promise.all(
      files.map((file) => search.io.readlink(`/proc/${pid}/fd/${file}`).catch(() => "")),
    );
    const held = links.flatMap((link) => sockets.get(link.match(/^socket:\[(\d+)\]$/)?.[1] ?? "") ?? []);
    if (held.length === 0) {
      continue;
    }
    const program = await programOf(search, pid);
    for (const listener of held) {
      // Each process that holds the socket counts: any of them can rule its port out
      search.found.push({ address: listener.address, port: listener.port, pid: Number(pid), ...program });
    }
  }
}

const SEARCHES: Partial<Record<NodeJS.Platform, (search: Search) => Promise<void>>> = {
  linux: searchLinux,
  win32: searchWindows,
  darwin: searchMac,
};

/**
 * The listening ports of this machine that may be suggested. Never rejects: after the time limit,
 * or after a failure, it answers with what it has, which may be nothing.
 */
export async function findListeningPorts(options: ListeningPortsOptions = {}): Promise<ListeningPort[]> {
  const log = options.log ?? (() => undefined);
  const timeLimitMs = options.timeLimitMs ?? DEFAULT_SEARCH_TIME_LIMIT_MS;
  const search: Search = {
    io: {
      readFile: options.readFile ?? ((file) => fs.promises.readFile(file, "utf8")),
      readdir: options.readdir ?? ((folder) => fs.promises.readdir(folder)),
      readlink: options.readlink ?? ((link) => fs.promises.readlink(link)),
      execFile: options.execFile ?? (cp.execFile as unknown as ExecFileFn),
    },
    env: options.env ?? process.env,
    timeLimitMs,
    log,
    found: [],
    over: false,
  };
  const run = SEARCHES[options.platform ?? process.platform];

  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      log(`The port search was not done after ${timeLimitMs} ms`);
      resolve();
    }, timeLimitMs);
  });
  const searched = (async () => {
    try {
      await run?.(search);
    } catch (error) {
      if (!search.over) {
        log(`The port search failed: ${reasonOf(error)}`);
      }
    }
  })();
  await Promise.race([searched, late]);
  clearTimeout(timer);
  search.over = true;

  return offeredPorts(search.found, [
    options.ownPid ?? process.pid,
    options.parentPid ?? process.ppid,
    ...(options.tunnelPids ?? []),
  ]);
}
