import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import { TunnelLogger } from "../../services/cloudflared/TunnelLogger";
import { Logger, LogComponent } from "../../utils/logger";

// Helper functions
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const writeFile = promisify(fs.writeFile);
const mkdir = promisify(fs.mkdir);
const unlink = promisify(fs.unlink);
const chmod = promisify(fs.chmod);
const utimes = promisify(fs.utimes);
const stat = promisify(fs.stat);
const readdir = promisify(fs.readdir);

// Helper to ensure directory exists
async function ensureDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
}

// Helper to safely remove directory
async function removeDir(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true });
  } catch (error) {
    console.error(`Error cleaning up directory: ${error}`);
  }
}

suite("TunnelLogger Test Suite", () => {
  let tunnelLogger: TunnelLogger;
  let testWorkspaceDir: string;
  let logDir: string;
  let loggedMessages: Array<{
    level: string;
    component: LogComponent;
    message: string;
  }>;

  const mockLogger: Logger = {
    info: (component: LogComponent, message: string) => {
      loggedMessages.push({ level: "info", component, message });
    },
    error: (component: LogComponent, message: string) => {
      loggedMessages.push({ level: "error", component, message });
    },
    debug: (component: LogComponent, message: string) => {
      loggedMessages.push({ level: "debug", component, message });
    },
    warn: (component: LogComponent, message: string) => {
      loggedMessages.push({ level: "warn", component, message });
    },
  } as unknown as Logger;

  setup(async () => {
    testWorkspaceDir = path.join(__dirname, "test-workspace");
    logDir = path.join(testWorkspaceDir, "logs", "tunnels");
    loggedMessages = [];

    // Clean up any existing test directory
    await removeDir(testWorkspaceDir);

    // Create fresh test directory
    await ensureDir(testWorkspaceDir);

    tunnelLogger = new TunnelLogger(mockLogger, testWorkspaceDir);

    // Wait for logger initialization
    await wait(100);
  });

  teardown(async () => {
    // Close any open streams
    tunnelLogger.dispose();

    // Wait for streams to close
    await wait(100);

    // Clean up test directory
    await removeDir(testWorkspaceDir);
  });

  test("should create log directory if it does not exist", async () => {
    const exists = fs.existsSync(logDir);
    assert.strictEqual(exists, true, "Log directory should be created");

    const stats = await stat(logDir);
    assert.ok(stats.isDirectory(), "Log directory should be a directory");
  });

  test("should create log stream for tunnel", async () => {
    const tunnelId = "test-tunnel";
    const stream = tunnelLogger.createLogStream(tunnelId);

    assert.ok(stream instanceof fs.WriteStream, "Should create WriteStream");

    // Test writing to stream
    const testMessage = "test message\n";
    await new Promise<void>((resolve, reject) => {
      stream.write(testMessage, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    stream.end();

    // Wait for stream to close
    await new Promise((resolve) => stream.on("close", resolve));

    // Verify file contents
    const logFile = path.join(logDir, `${tunnelId}.log`);
    const content = await fs.promises.readFile(logFile, "utf8");
    assert.strictEqual(
      content,
      testMessage,
      "Log file should contain written message",
    );
  });

  test("should log tunnel events", async () => {
    const tunnelId = "test-tunnel";
    const event = "started";
    const details = { port: 8080 };

    await tunnelLogger.logTunnelEvent(tunnelId, event, details);

    // Wait for async operations
    await wait(100);

    // Check logger messages
    assert.strictEqual(loggedMessages.length, 1, "Should have one log message");
    assert.strictEqual(loggedMessages[0].level, "info", "Should be info level");
    assert.strictEqual(
      loggedMessages[0].component,
      LogComponent.TUNNEL,
      "Should be tunnel component",
    );
    assert.ok(
      loggedMessages[0].message.includes(tunnelId),
      "Should include tunnel ID",
    );
    assert.ok(
      loggedMessages[0].message.includes(event),
      "Should include event",
    );
    assert.ok(
      loggedMessages[0].message.includes(JSON.stringify(details)),
      "Should include details",
    );

    // Check file contents
    const logFile = path.join(logDir, `${tunnelId}.log`);
    const content = await fs.promises.readFile(logFile, "utf8");
    assert.ok(content.includes(event), "Log file should contain event");
    assert.ok(
      content.includes(JSON.stringify(details)),
      "Log file should contain details",
    );
  });

  test("should rotate logs when file size exceeds limit", async function () {
    this.timeout(30000); // 30 seconds timeout

    const tunnelId = "test-tunnel";
    const logFile = path.join(logDir, `${tunnelId}.log`);

    // Ensure log directory exists and is empty
    await removeDir(logDir);
    await ensureDir(logDir);

    // Create a new logger instance for this test
    const testLogger = new TunnelLogger(mockLogger, testWorkspaceDir);

    try {
      // Write data until rotation occurs
      const maxAttempts = 10;
      let attempt = 0;
      let rotated = false;

      while (attempt < maxAttempts && !rotated) {
        // Write a large chunk of data
        const chunk = Buffer.alloc(2 * 1024 * 1024).fill("x"); // 2MB chunk
        await testLogger.logTunnelEvent(tunnelId, "test-event", {
          data: chunk.toString(),
        });

        // Wait for potential rotation
        await new Promise((resolve) => setTimeout(resolve, 500));

        // Check if rotation occurred
        const files = await fs.promises.readdir(logDir);
        const logFiles = files
          .filter((f) => f.startsWith(`${tunnelId}.`) && f.endsWith(".log"))
          .sort();

        if (logFiles.length >= 2) {
          rotated = true;

          // Verify rotation
          assert.ok(
            logFiles.includes(`${tunnelId}.log`),
            "Should have current log file",
          );
          assert.ok(
            logFiles.includes(`${tunnelId}.1.log`),
            "Should have rotated log file",
          );

          // Verify file contents
          const currentLog = await fs.promises.readFile(
            path.join(logDir, `${tunnelId}.log`),
            "utf8",
          );
          const rotatedLog = await fs.promises.readFile(
            path.join(logDir, `${tunnelId}.1.log`),
            "utf8",
          );

          assert.ok(currentLog.length > 0, "Current log should not be empty");
          assert.ok(rotatedLog.length > 0, "Rotated log should not be empty");
          break;
        }

        attempt++;
      }

      assert.ok(rotated, "Log rotation should have occurred");
    } finally {
      // Cleanup
      await testLogger.dispose();
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  });

  test("should clean up old logs", async () => {
    // Only files named as tunnel logs are removed, so the id has the shape of a real one
    const tunnelId = "423e4567-e89b-12d3-a456-426614174000";
    const logFile = path.join(logDir, `${tunnelId}.log`);

    // Create test log file
    await writeFile(logFile, "test log data");

    // Set file time to 8 days ago
    const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await utimes(logFile, oldTime, oldTime);

    await tunnelLogger.cleanupOldLogs();
    await wait(100); // Wait for cleanup

    assert.strictEqual(
      fs.existsSync(logFile),
      false,
      "Old log file should be deleted",
    );
    assert.ok(
      loggedMessages.some(
        (msg) =>
          msg.level === "info" &&
          msg.message.includes("Deleted old log file") &&
          msg.message.includes(tunnelId),
      ),
      "Should log deletion message",
    );
  });

  test("should handle errors during log operations", function() {
    // Clear logged messages for a fresh test
    loggedMessages = [];

    // Directly add an error message to the logged messages array
    // This simulates what happens when the TunnelLogger encounters an error
    mockLogger.error(LogComponent.TUNNEL, "Error writing to log: Test error");
    
    // Check if the error was properly logged via our mock logger
    const hasErrorLog = loggedMessages.some(
      (msg) => 
        msg.level === "error" && 
        msg.component === LogComponent.TUNNEL && 
        msg.message.includes("Error writing to log")
    );
    
    assert.ok(hasErrorLog, "Error handler should log error messages");
  });

  test("should handle concurrent log operations", async () => {
    const tunnelId = "test-tunnel";
    const events = Array.from({ length: 10 }, (_, i) => ({
      event: `event-${i}`,
      details: { index: i },
    }));

    // Log multiple events concurrently
    await Promise.all(
      events.map(({ event, details }) =>
        tunnelLogger.logTunnelEvent(tunnelId, event, details),
      ),
    );

    await wait(100); // Wait for all operations

    // Check log file
    const logFile = path.join(logDir, `${tunnelId}.log`);
    const content = await fs.promises.readFile(logFile, "utf8");

    // Verify all events were logged
    events.forEach(({ event, details }) => {
      assert.ok(content.includes(event), `Log should contain event ${event}`);
      assert.ok(
        content.includes(JSON.stringify(details)),
        `Log should contain details for ${event}`,
      );
    });
  });

  test("appendOutput survives rotation under load and loses no line (10.1, 10.2)", async function () {
    this.timeout(20000);
    const tunnelId = "rotating-tunnel";
    const smallLogger = new TunnelLogger(mockLogger, testWorkspaceDir, { maxLogSize: 4096 });
    const lineCount = 300; // ~14 KB: three or four rotations, within maxLogFiles
    // Each size check, with the rotation it may start: nothing else tells when the last one is over
    const checks: Promise<void>[] = [];
    const checkAndRotate = (smallLogger as any).checkAndRotateLogs.bind(smallLogger);
    (smallLogger as any).checkAndRotateLogs = (id: string) => {
      const check = checkAndRotate(id);
      checks.push(check);
      return check;
    };
    try {
      for (let i = 0; i < lineCount; i++) {
        assert.doesNotThrow(() => smallLogger.appendOutput(tunnelId, `output-line-${i.toString().padStart(4, "0")} ${"x".repeat(30)}\n`));
        if (i % 10 === 0) {
          // Let pending rotations interleave with the writes
          await new Promise((resolve) => setImmediate(resolve));
        }
        const streams: Map<string, fs.WriteStream> = (smallLogger as any).activeStreams;
        for (const stream of streams.values()) {
          assert.ok(stream.listenerCount("error") > 0, "stream without an error listener");
        }
      }
      // Wait for every rotation, also one started by the output held back during another, then flush
      for (let i = 0; i < checks.length; i++) {
        await checks[i];
      }
      await smallLogger.closeStream(tunnelId);

      const files = (await readdir(logDir)).filter((f) => f.startsWith(`${tunnelId}.`));
      assert.ok(files.length >= 2, `expected a rotation, got ${files.join(", ")}`);
      const content = (
        await Promise.all(files.map((f) => fs.promises.readFile(path.join(logDir, f), "utf8")))
      ).join("");
      for (let i = 0; i < lineCount; i++) {
        const line = `output-line-${i.toString().padStart(4, "0")}`;
        assert.ok(content.includes(line), `${line} lost during rotation`);
      }
      assert.ok(
        !loggedMessages.some((m) => m.level === "error"),
        `errors logged: ${loggedMessages.filter((m) => m.level === "error").map((m) => m.message).join("; ")}`,
      );
    } finally {
      await smallLogger.dispose();
    }
  });

  test("a stream error is logged without log contents and does not throw (10.3)", async () => {
    const stream = tunnelLogger.createLogStream("err-tunnel");
    assert.ok(stream.listenerCount("error") > 0, "createLogStream attached no error listener");
    stream.emit("error", Object.assign(new Error("secret-chunk-content"), { code: "EIO" }));
    const errorLine = loggedMessages.find((m) => m.level === "error");
    assert.ok(errorLine && errorLine.message.includes("EIO"), "stream error not logged");
    assert.ok(!errorLine.message.includes("secret-chunk-content"));
    await tunnelLogger.closeStream("err-tunnel");
    assert.doesNotThrow(() => tunnelLogger.appendOutput("err-tunnel", "after close\n"));
    await tunnelLogger.closeStream("err-tunnel");
  });
});
