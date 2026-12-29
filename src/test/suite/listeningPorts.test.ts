import * as assert from "assert";
import type { ExecFileFn } from "../../services/cloudflared/processIdentity";
import {
  findListeningPorts,
  Listener,
  ListeningPortsOptions,
  offeredPorts,
  parseLsof,
  parseNetstat,
  parseProcNetTcp,
  parseTasklist,
} from "../../services/listeningPorts";

// Every text here is made up, and every file and command is handed in: no test reads the ports of
// the machine it runs on.

const ANY4 = "00000000";
const LOOPBACK4 = "0100007F";
const LAN4 = "0501A8C0"; // 192.168.1.5
const ANY6 = "0".repeat(32);
const LOOPBACK6 = "00000000000000000000000001000000";
const MAPPED6 = "0000000000000000FFFF00000100007F";

/** The text of /proc/net/tcp or tcp6 as Linux 6.8 lays it out */
function table(...sockets: Array<{ address: string; port: number; inode: number; state?: string }>): string {
  const head =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
  const remote = (address: string) => `${"0".repeat(address.length)}:0000`;
  return head + sockets
    .map(({ address, port, inode, state }, i) =>
      `   ${i}: ${address}:${port.toString(16).toUpperCase().padStart(4, "0")} ${remote(address)} ${state ?? "0A"} ` +
      `00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`)
    .join("");
}

interface FakeProcess {
  pid: number;
  /** Its program's file; without one only `comm` can be read */
  exe?: string;
  comm?: string;
  sockets: number[];
}

/** A /proc made of the given tables and processes; anything else cannot be read */
function fakeProc(
  tables: { tcp?: string; tcp6?: string },
  processes: FakeProcess[] = [],
): Pick<ListeningPortsOptions, "readFile" | "readdir" | "readlink" | "execFile"> {
  const files = new Map<string, string>();
  const links = new Map<string, string>();
  const folders = new Map<string, string[]>([["/proc", ["self", "net", "1", ...processes.map((p) => `${p.pid}`)]]]);
  if (tables.tcp !== undefined) {
    files.set("/proc/net/tcp", tables.tcp);
  }
  if (tables.tcp6 !== undefined) {
    files.set("/proc/net/tcp6", tables.tcp6);
  }
  for (const { pid, exe, comm, sockets } of processes) {
    // A file and a pipe among them, as any process has
    const targets = ["/dev/null", "pipe:[1]", ...sockets.map((inode) => `socket:[${inode}]`)];
    folders.set(`/proc/${pid}/fd`, targets.map((_, i) => `${i}`));
    targets.forEach((target, i) => links.set(`/proc/${pid}/fd/${i}`, target));
    if (exe !== undefined) {
      links.set(`/proc/${pid}/exe`, exe);
    }
    if (comm !== undefined) {
      files.set(`/proc/${pid}/comm`, `${comm}\n`);
    }
  }
  const read = <T>(map: Map<string, T>) => async (name: string): Promise<T> => {
    const value = map.get(name);
    if (value === undefined) {
      throw Object.assign(new Error(`EACCES: ${name}`), { code: "EACCES" });
    }
    return value;
  };
  return {
    readFile: read(files),
    readdir: read(folders),
    readlink: read(links),
    execFile: () => assert.fail("Linux needs no program"),
  };
}

/** Commands that answer by file name, and what was run */
function fakeCommands(
  answers: Record<string, { stdout?: string; error?: object; never?: boolean }>,
): { execFile: ExecFileFn; ran: Array<{ file: string; args: string[]; options: any }> } {
  const ran: Array<{ file: string; args: string[]; options: any }> = [];
  return {
    ran,
    execFile: (file, args, options, callback) => {
      ran.push({ file, args, options });
      const answer = answers[file.split(/[\\/]/).pop() as string] ?? {
        error: { code: "ENOENT", message: `spawn ${file} ENOENT` },
      };
      if (!answer.never) {
        const error = answer.error ? Object.assign(new Error("failed"), answer.error) : null;
        setImmediate(() => callback(error as never, answer.stdout ?? "", ""));
      }
    },
  };
}

/** A search with nothing of this machine in it */
function search(options: ListeningPortsOptions) {
  const logged: string[] = [];
  const nothing = async (name: string) => assert.fail(`${name} was read`);
  const found = findListeningPorts({
    env: {},
    ownPid: 100,
    parentPid: 99,
    readFile: nothing,
    readdir: nothing,
    readlink: nothing,
    execFile: (file) => assert.fail(`${file} was run`),
    log: (reason) => logged.push(reason),
    ...options,
  });
  return { found, logged };
}

const listener = (port: number, program?: string, address = "127.0.0.1", pid?: number): Listener => ({
  address,
  port,
  program,
  pid,
});

const ports = (listeners: Listener[], own: number[] = []) => offeredPorts(listeners, own).map(({ port }) => port);

// Written from the documented format of `netstat -ano`, not captured on Windows. The state word
// is translated: here as a German system prints it
const NETSTAT = [
  "",
  "Aktive Verbindungen",
  "",
  "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              ABHÖREN          1044",
  "  TCP    0.0.0.0:3000           0.0.0.0:0              ABHÖREN          2000",
  "  TCP    127.0.0.1:5173         0.0.0.0:0              ABHÖREN          2001",
  "  TCP    192.168.1.5:8000       0.0.0.0:0              ABHÖREN          2000",
  "  TCP    127.0.0.1:52000        127.0.0.1:3000         HERGESTELLT      2002",
  "  TCP    [::]:3000              [::]:0                 ABHÖREN          2000",
  "  TCP    [::1]:4200             [::]:0                 IN ABHÖRUNG      2001",
  "  UDP    0.0.0.0:5353           *:*                                    4120",
  "",
].join("\r\n");

// Written from the documented format of `tasklist /FO CSV /NH`, not captured on Windows
const TASKLIST = [
  '"svchost.exe","1044","Services","0","12,000 K"',
  '"node.exe","2000","Console","1","45,000 K"',
  '"deno.exe","2001","Console","1","45,000 K"',
  "",
].join("\r\n");

// Written from lsof's field format, not captured on macOS
const LSOF = [
  "p412",
  "cnode",
  "f23",
  "n127.0.0.1:3000",
  "f24",
  "n*:5000",
  "p500",
  "cCode\\x20Helper\\x20(Plugin)",
  "f10",
  "n*:6500",
  "p501",
  "cpostgres",
  "f5",
  "n[::1]:7000",
  "p502",
  "cruby",
  "f7",
  "n[::1]:5173",
  "n192.168.1.5:4000",
  "",
].join("\n");

suite("Listening ports: reading each system's list", () => {
  test("Linux: listening sockets of /proc/net/tcp, with IPv4 addresses", () => {
    const text = table(
      { address: LOOPBACK4, port: 36361, inode: 11 },
      { address: ANY4, port: 80, inode: 12 },
      { address: LAN4, port: 4000, inode: 13 },
      { address: LOOPBACK4, port: 5000, inode: 14, state: "01" },
    );

    assert.deepStrictEqual(parseProcNetTcp(text), [
      { address: "127.0.0.1", port: 36361, inode: "11" },
      { address: "0.0.0.0", port: 80, inode: "12" },
      { address: "192.168.1.5", port: 4000, inode: "13" },
    ]);
  });

  test("Linux: listening sockets of /proc/net/tcp6, with IPv6 addresses", () => {
    const text = table(
      { address: ANY6, port: 3000, inode: 21 },
      { address: LOOPBACK6, port: 5173, inode: 22 },
      { address: MAPPED6, port: 8080, inode: 23 },
      { address: "B80D01200000000067452301EFCDAB89", port: 9000, inode: 24 },
    );

    const read = parseProcNetTcp(text).map(({ address, port }) => [address, port]);

    assert.deepStrictEqual(read.slice(0, 3), [["::", 3000], ["::1", 5173], ["::ffff:127.0.0.1", 8080]]);
    assert.strictEqual(read.length, 4);
    assert.ok(!["::", "::1", "::ffff:127.0.0.1"].includes(read[3][0] as string), `${read[3][0]}`);
  });

  test("Windows: listening lines of netstat, whatever the language calls their state", () => {
    assert.deepStrictEqual(parseNetstat(NETSTAT), [
      { address: "0.0.0.0", port: 135, pid: 1044 },
      { address: "0.0.0.0", port: 3000, pid: 2000 },
      { address: "127.0.0.1", port: 5173, pid: 2001 },
      { address: "192.168.1.5", port: 8000, pid: 2000 },
      { address: "::", port: 3000, pid: 2000 },
      { address: "::1", port: 4200, pid: 2001 },
    ]);
  });

  test("Windows: program names of tasklist by process number", () => {
    assert.deepStrictEqual(Array.from(parseTasklist(TASKLIST)), [
      [1044, "svchost.exe"],
      [2000, "node.exe"],
      [2001, "deno.exe"],
    ]);
  });

  test("macOS: the processes and sockets of lsof, a space in a name included", () => {
    assert.deepStrictEqual(parseLsof(LSOF), [
      { address: "127.0.0.1", port: 3000, pid: 412, program: "node" },
      { address: "*", port: 5000, pid: 412, program: "node" },
      { address: "*", port: 6500, pid: 500, program: "Code Helper (Plugin)" },
      { address: "::1", port: 7000, pid: 501, program: "postgres" },
      { address: "::1", port: 5173, pid: 502, program: "ruby" },
      { address: "192.168.1.5", port: 4000, pid: 502, program: "ruby" },
    ]);
  });

  test("text in none of the formats holds no socket", () => {
    for (const parse of [parseProcNetTcp, parseNetstat, parseLsof]) {
      assert.deepStrictEqual(parse("no such file or directory\n"), []);
    }
    assert.strictEqual(parseTasklist("INFO: No tasks are running.\r\n").size, 0);
  });
});

suite("Listening ports: which ones are offered", () => {
  test("only what localhost can reach: all addresses or loopback", () => {
    const listeners = ["0.0.0.0", "::", "*", "127.0.0.1", "::1", "::ffff:127.0.0.1"].map((address, i) =>
      listener(3000 + i, "node", address),
    );
    const elsewhere = ["192.168.1.5", "10.0.0.2", "127.0.0.53", "fe80::1%12"].map((address, i) =>
      listener(4000 + i, "node", address),
    );

    assert.deepStrictEqual(ports([...listeners, ...elsewhere]), [3000, 3001, 3002, 3003, 3004, 3005]);
  });

  test("below 1024 only port 80", () => {
    const listeners = [1, 22, 25, 53, 80, 81, 139, 443, 631, 1023, 1024].map((port) => listener(port));

    assert.deepStrictEqual(ports(listeners), [80, 1024]);
  });

  test("no data store, broker, file share, remote login, container control, debugger or system port", () => {
    const notOffered = [
      // Data stores
      1433, 1434, 1521, 2181, 2379, 2380, 3306, 5432, 5433, 5984, 6379, 7474, 7687, 8086, 9042, 9092,
      9200, 9300, 11211, 27017, 27018, 27019, 33060,
      // Message brokers
      1883, 4222, 5672, 8883, 61616,
      // File sharing
      2049,
      // Remote login and screens
      2222, 3389, 5900, 5905, 5909, 5985, 5986, 6000, 6030, 6063,
      // Container control
      2375, 2376, 6443, 10250,
      // Debuggers
      5005, 9222, 9229, 9230,
      // Windows services
      5040, 5357,
      // cloudflared's own
      20241, 20242, 20243, 20244, 20245,
    ];

    assert.deepStrictEqual(ports(notOffered.map((port) => listener(port, "node"))), []);
    // The neighbours of the ranges are offered
    assert.deepStrictEqual(ports([5899, 5910, 6064, 20240, 20246].map((port) => listener(port))), [
      5899, 5910, 6064, 20240, 20246,
    ]);
  });

  test("no port of a program that is not a web server, or of cloudflared", () => {
    const programs = [
      "cloudflared", "sshd", "ssh", "dropbear", "telnetd", "xrdp", "xrdp-sesman", "Xvnc", "x11vnc",
      "screensharingd", "ARDAgent", "mysqld", "mariadbd", "postgres", "postmaster", "mongod", "mongos",
      "redis-server", "valkey-server", "memcached", "sqlservr", "influxd", "etcd", "master", "exim4",
      "dovecot", "smbd", "nmbd", "systemd", "systemd-resolved", "dnsmasq", "named", "rpcbind", "cupsd",
      "svchost", "lsass", "wininit", "services", "spoolsv", "dockerd", "containerd", "tailscaled",
      "rapportd", "ControlCenter",
    ];

    for (const program of programs) {
      // As typed here, in another case, and as Windows names it
      for (const name of [program, program.toUpperCase(), `${program}.exe`]) {
        assert.deepStrictEqual(ports([listener(3000, name)]), [], name);
      }
    }
    assert.deepStrictEqual(ports([listener(3000, "sshd-like"), listener(3001, "nginx")]), [3000, 3001]);
  });

  test("port 5678 is not offered for Python, and is for another program", () => {
    for (const program of ["python", "python3", "python3.12", "Python", "pythonw.exe"]) {
      assert.deepStrictEqual(ports([listener(5678, program)]), [], program);
    }
    assert.deepStrictEqual(ports([listener(5678, "node")]), [5678]);
    assert.deepStrictEqual(ports([listener(5678)]), [5678]);
    assert.deepStrictEqual(ports([listener(8000, "python3")]), [8000]);
  });

  test("no port of Tunnelfy's tunnels or of VS Code's own processes", () => {
    const listeners = [
      listener(3000, "node", "127.0.0.1", 100),
      listener(3001, "node", "127.0.0.1", 99),
      // A further cloudflared takes a random port for its counters
      listener(3002, undefined, "127.0.0.1", 7000),
      listener(3003, "code"),
      listener(3004, "Code.exe"),
      listener(3005, "Code Helper"),
      listener(3006, "Code Helper (Plugin)"),
      { ...listener(3007, "node"), path: "/home/someone/.vscode-server/bin/abc/node" },
      { ...listener(3008, "node"), path: "/home/someone/code/app/node" },
      listener(3009, "codegen", "127.0.0.1", 101),
    ];

    assert.deepStrictEqual(ports(listeners, [100, 99, 7000]), [3008, 3009]);
  });

  for (const [what, insiders] of [
    ["a program named code-insiders", [listener(3000, "code-insiders")]],
    ["a program named Code - Insiders", [listener(3000, "Code - Insiders"), listener(3001, "Code - Insiders.exe")]],
    [
      "a Code - Insiders Helper",
      [listener(3000, "Code - Insiders Helper"), listener(3001, "Code - Insiders Helper (Plugin)")],
    ],
    [
      "a program run from a .vscode-server-insiders folder",
      [{ ...listener(3000, "node"), path: "/home/someone/.vscode-server-insiders/bin/abc/node" }],
    ],
  ] as const) {
    test(`no port of VS Code Insiders: ${what}`, () => {
      assert.deepStrictEqual(ports([...insiders]), []);
    });
  }

  for (const folder of ["vscode-server", "vscode-server-insiders"]) {
    test(`no port of the VS Code a dev container runs from /vscode/${folder}`, () => {
      const path = `/vscode/${folder}/bin/linux-x64/abc/node`;

      assert.deepStrictEqual(ports([{ ...listener(3000, "node"), path }]), []);
    });
  }

  test("the user's own node in a folder called vscode-server is offered", () => {
    const paths = [
      "/home/someone/vscode-server/node",
      "/home/someone/vscode/vscode-server/node",
      "/vscode/my-app/vscode-server/node",
    ];
    const listeners = paths.map((path, i) => ({ ...listener(3000 + i, "node"), path }));

    assert.deepStrictEqual(ports(listeners), [3000, 3001, 3002]);
  });

  // Debian and Ubuntu start these servers through a link, so this is the name the system gives
  for (const program of ["redis-check-rdb", "valkey-check-rdb"]) {
    test(`no port of ${program}`, () => {
      assert.deepStrictEqual(ports([listener(6380, program)]), []);
    });
  }

  test("each port once, in ascending order, with a program's name if any listener has one", () => {
    const listeners = [
      listener(8080),
      listener(3000, undefined, "0.0.0.0"),
      listener(3000, "node", "::"),
      listener(3000, undefined, "::1"),
      listener(5173, "vite"),
    ];

    assert.deepStrictEqual(offeredPorts(listeners, []), [
      { port: 3000, program: "node" },
      { port: 5173, program: "vite" },
      { port: 8080 },
    ]);
  });

  test("a port is left out when any listener localhost reaches on it is ruled out", () => {
    assert.deepStrictEqual(ports([listener(3000, "node", "127.0.0.1"), listener(3000, "mysqld", "::1")]), []);
    // One on another address of the machine is never reached through localhost
    assert.deepStrictEqual(ports([listener(3000, "node", "127.0.0.1"), listener(3000, "mysqld", "192.168.1.5")]), [
      3000,
    ]);
  });
});

suite("Listening ports: the search", () => {
  test("Linux: the tables, and the names of the user's own processes", async () => {
    const proc = fakeProc(
      {
        tcp: table(
          { address: ANY4, port: 80, inode: 1 },
          { address: LOOPBACK4, port: 3000, inode: 2 },
          { address: LAN4, port: 4000, inode: 3 },
          { address: ANY4, port: 22, inode: 4 },
          { address: ANY4, port: 5432, inode: 5 },
          { address: LOOPBACK4, port: 8000, inode: 6 },
        ),
        tcp6: table({ address: LOOPBACK6, port: 5173, inode: 7 }, { address: ANY6, port: 443, inode: 8 }),
      },
      [
        { pid: 200, exe: "/usr/bin/node", sockets: [2, 3] },
        // Its file is gone, as after an update
        { pid: 201, exe: "/usr/bin/python3.12 (deleted)", sockets: [6] },
        // Its file cannot be read, its name can
        { pid: 202, comm: "vite", sockets: [7] },
      ],
    );

    const { found, logged } = search({ platform: "linux", ...proc });

    assert.deepStrictEqual(await found, [
      // Another user's process: a port and no name
      { port: 80 },
      { port: 3000, program: "node" },
      { port: 5173, program: "vite" },
      { port: 8000, program: "python3.12" },
    ]);
    assert.deepStrictEqual(logged, []);
  });

  test("Linux: a tunnel's cloudflared, this process and a VS Code server are left out", async () => {
    const proc = fakeProc(
      { tcp: table(...[3000, 3001, 3002, 3003, 3004].map((port, i) => ({ address: LOOPBACK4, port, inode: i + 1 }))) },
      [
        { pid: 300, exe: "/opt/tunnelfy/cloudflared", sockets: [1] },
        { pid: 301, exe: "/usr/bin/thing", sockets: [2] },
        { pid: 100, exe: "/usr/bin/node", sockets: [3] },
        { pid: 302, exe: "/home/someone/.vscode-server/bin/abc/node", sockets: [4] },
        { pid: 303, exe: "/usr/bin/node", sockets: [5] },
      ],
    );

    const { found } = search({ platform: "linux", tunnelPids: [301], ...proc });

    assert.deepStrictEqual(await found, [{ port: 3004, program: "node" }]);
  });

  test("Linux: without being told, it knows this process and its parent", async () => {
    const proc = fakeProc(
      { tcp: table(...[3000, 3001, 3002].map((port, i) => ({ address: LOOPBACK4, port, inode: i + 1 }))) },
      [
        { pid: process.pid, exe: "/usr/bin/thing", sockets: [1] },
        { pid: process.ppid, exe: "/usr/bin/thing", sockets: [2] },
        { pid: 4_000_000_000, exe: "/usr/bin/node", sockets: [3] },
      ],
    );

    const { found } = search({ platform: "linux", ...proc, ownPid: undefined, parentPid: undefined });

    assert.deepStrictEqual(await found, [{ port: 3002, program: "node" }]);
  });

  test("Linux: a socket held by two processes is left out when either rules it out", async () => {
    const proc = fakeProc({ tcp: table({ address: LOOPBACK4, port: 3000, inode: 1 }) }, [
      { pid: 200, exe: "/usr/bin/node", sockets: [1] },
      { pid: 201, exe: "/usr/sbin/sshd", sockets: [1] },
    ]);

    assert.deepStrictEqual(await search({ platform: "linux", ...proc }).found, []);
  });

  test("Linux: without tcp6 the ports of tcp are found", async () => {
    const proc = fakeProc({ tcp: table({ address: ANY4, port: 3000, inode: 1 }) });

    const { found, logged } = search({ platform: "linux", ...proc });

    assert.deepStrictEqual(await found, [{ port: 3000 }]);
    assert.strictEqual(logged.length, 1);
    assert.match(logged[0], /\/proc\/net\/tcp6/);
  });

  test("Linux: with neither table there is nothing, and the reason is logged", async () => {
    const { found, logged } = search({ platform: "linux", ...fakeProc({}) });

    assert.deepStrictEqual(await found, []);
    assert.strictEqual(logged.length, 2);
  });

  test("Linux: when the processes cannot be listed the ports are still offered", async () => {
    const proc = fakeProc({ tcp: table({ address: ANY4, port: 3000, inode: 1 }), tcp6: table() });

    const { found, logged } = search({
      platform: "linux",
      ...proc,
      readdir: async () => {
        throw new Error("EPERM /proc");
      },
    });

    assert.deepStrictEqual(await found, [{ port: 3000 }]);
    assert.match(logged.join("\n"), /EPERM/);
  });

  test("Windows: netstat and tasklist, by their full paths and without a shell", async () => {
    const commands = fakeCommands({ "netstat.exe": { stdout: NETSTAT }, "tasklist.exe": { stdout: TASKLIST } });

    const { found, logged } = search({
      platform: "win32",
      env: { SystemRoot: "D:\\Windows" },
      execFile: commands.execFile,
    });

    assert.deepStrictEqual(await found, [
      { port: 3000, program: "node.exe" },
      { port: 4200, program: "deno.exe" },
      { port: 5173, program: "deno.exe" },
    ]);
    assert.deepStrictEqual(
      commands.ran.map(({ file, args }) => [file, args]),
      [
        ["D:\\Windows\\System32\\netstat.exe", ["-ano"]],
        ["D:\\Windows\\System32\\tasklist.exe", ["/FO", "CSV", "/NH"]],
      ],
    );
    for (const { options } of commands.ran) {
      assert.strictEqual(options.windowsHide, true);
      assert.strictEqual(options.timeout, 3000);
      // Room for the lists of a busy machine
      assert.ok(options.maxBuffer >= 1024 * 1024 && !options.shell);
    }
    assert.deepStrictEqual(logged, []);
  });

  test("Windows: a SystemRoot that is no full path is not used", async () => {
    for (const env of [{}, { SystemRoot: "Windows" }]) {
      const commands = fakeCommands({ "netstat.exe": { stdout: "" }, "tasklist.exe": { stdout: "" } });

      await search({ platform: "win32", env, execFile: commands.execFile }).found;

      assert.strictEqual(commands.ran[0].file, "C:\\Windows\\System32\\netstat.exe");
    }
  });

  test("Windows: without tasklist the ports have no names", async () => {
    const commands = fakeCommands({ "netstat.exe": { stdout: NETSTAT } });

    const { found, logged } = search({ platform: "win32", execFile: commands.execFile });

    assert.deepStrictEqual(await found, [{ port: 3000 }, { port: 4200 }, { port: 5173 }]);
    assert.match(logged.join("\n"), /ENOENT/);
  });

  test("Windows: without netstat, or when it fails, there is nothing", async () => {
    for (const answer of [undefined, { error: { code: 1 }, stdout: NETSTAT }]) {
      const commands = fakeCommands(answer ? { "netstat.exe": answer } : {});

      const { found, logged } = search({ platform: "win32", execFile: commands.execFile });

      assert.deepStrictEqual(await found, []);
      assert.strictEqual(logged.length, 1);
    }
  });

  test("macOS: lsof, also when it ends with status 1", async () => {
    for (const error of [undefined, { code: 1 }]) {
      const commands = fakeCommands({ lsof: { stdout: LSOF, error } });

      const { found, logged } = search({ platform: "darwin", execFile: commands.execFile });

      assert.deepStrictEqual(await found, [
        { port: 3000, program: "node" },
        { port: 5000, program: "node" },
        { port: 5173, program: "ruby" },
      ]);
      assert.deepStrictEqual(
        commands.ran.map(({ file, args }) => [file, args]),
        [["/usr/sbin/lsof", ["-nP", "+c", "0", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]]],
      );
      assert.deepStrictEqual(logged, []);
    }
  });

  test("macOS: what lsof printed is not used when it could not run, ran out of time or printed too much", async () => {
    for (const error of [
      { code: "ENOENT" },
      { code: null, killed: true, signal: "SIGTERM" },
      { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
    ]) {
      const commands = fakeCommands({ lsof: { stdout: LSOF, error } });

      const { found, logged } = search({ platform: "darwin", execFile: commands.execFile });

      assert.deepStrictEqual(await found, []);
      assert.strictEqual(logged.length, 1);
    }
  });

  test("a source that is slow costs only what it would have told", async () => {
    const never = () => new Promise<never>(() => undefined);
    const tables = search({ platform: "linux", timeLimitMs: 30, readFile: never });
    assert.deepStrictEqual(await tables.found, []);
    assert.match(tables.logged.join("\n"), /not done after 30 ms/);

    const names = search({
      platform: "linux",
      timeLimitMs: 30,
      ...fakeProc({ tcp: table({ address: ANY4, port: 3000, inode: 1 }), tcp6: table() }),
      readdir: never,
    });
    assert.deepStrictEqual(await names.found, [{ port: 3000 }]);

    const commands = fakeCommands({ "netstat.exe": { stdout: NETSTAT }, "tasklist.exe": { never: true } });
    const windows = search({ platform: "win32", timeLimitMs: 30, execFile: commands.execFile });
    assert.deepStrictEqual(await windows.found, [{ port: 3000 }, { port: 4200 }, { port: 5173 }]);
  });

  test("a source that throws costs nothing but the suggestions", async () => {
    const { found, logged } = search({
      platform: "darwin",
      execFile: () => {
        throw new Error("spawn EACCES");
      },
    });

    assert.deepStrictEqual(await found, []);
    assert.match(logged.join("\n"), /EACCES/);
  });

  test("any other system has no suggestions, and nothing is read or run", async () => {
    const { found, logged } = search({ platform: "freebsd" });

    assert.deepStrictEqual(await found, []);
    assert.deepStrictEqual(logged, []);
  });
});
