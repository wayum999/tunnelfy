import * as fs from "fs";
import * as path from "path";
import * as fsPromises from "fs/promises";
import { Logger, LogComponent } from "../../utils/logger";
import * as crypto from "crypto";
import { AddressSecret, rememberUrlPassword, withoutUrlPassword } from "../../utils/secrets";

type OutputSource = "stdout" | "stderr";
const OUTPUT_SOURCES: readonly OutputSource[] = ["stdout", "stderr"];

/** Longest unfinished line held back whole before it is written in part */
const MAX_HELD = 64 * 1024;

/** A log file written here: a tunnel's or a quick tunnel's id, and the number it got when rotated */
const TUNNEL_LOG = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|quick-\d+-\d+)(?:\.[1-5])?\.log$/i;

/**
 * TunnelLogger - Manages logging for Cloudflare tunnels
 *
 * This service is responsible for:
 * 1. Creating and managing tunnel-specific log files
 * 2. Implementing log rotation to prevent excessive disk usage
 * 3. Cleaning up old log files automatically
 * 4. Providing structured logging for tunnel events
 *
 * Features:
 * - Atomic log rotation with file locking
 * - Configurable retention period for log files
 * - Separate log file for each tunnel
 * - Structured event logging with timestamps
 */
export class TunnelLogger {
  private readonly logDir: string;
  private readonly maxLogSize: number;
  private readonly maxLogFiles = 5;
  private readonly lockMap: Map<string, boolean> = new Map();
  private readonly activeStreams: Map<string, fs.WriteStream> = new Map();
  /** Child output held back while a tunnel's log is being rotated */
  private readonly rotationBuffers: Map<string, string[]> = new Map();
  /** Bytes of child output appended since the last size check, per tunnel */
  private readonly bytesSinceCheck: Map<string, number> = new Map();
  /** What to keep out of the output of the tunnels whose address carries a password */
  private readonly secrets: Map<string, AddressSecret> = new Map();
  /** The unfinished last line of each such output stream, not written yet */
  private readonly held: Map<string, string> = new Map();

  constructor(
    private baseLogger: Logger,
    private workspaceDir: string,
    options: { maxLogSize?: number } = {},
  ) {
    this.logDir = path.join(this.workspaceDir, "logs", "tunnels");
    this.maxLogSize = options.maxLogSize ?? 10 * 1024 * 1024; // 10MB
    this.ensureLogDirectory();
  }

  /**
   * Creates the log directory if it doesn't exist
   * @private
   */
  private ensureLogDirectory(): void {
    if (!fs.existsSync(this.logDir)) {
      fs.mkdirSync(this.logDir, { recursive: true });
    }
  }

  /**
   * Creates a write stream for tunnel-specific logging
   * @param tunnelId The ID of the tunnel
   * @returns A write stream for the tunnel's log file
   */
  createLogStream(tunnelId: string): fs.WriteStream {
    const logFile = path.join(this.logDir, `${tunnelId}.log`);

    // Close existing stream if it exists
    const existingStream = this.activeStreams.get(tunnelId);
    if (existingStream) {
      existingStream.end();
      this.activeStreams.delete(tunnelId);
    }

    const stream = fs.createWriteStream(logFile, { flags: "a" });
    // An unhandled stream error would take down the extension host
    stream.on("error", (error: NodeJS.ErrnoException) => {
      this.baseLogger.error(
        LogComponent.TUNNEL,
        `Log stream error for tunnel ${tunnelId}: ${error.code ?? error.message}`,
      );
    });
    this.activeStreams.set(tunnelId, stream);

    return stream;
  }

  /**
   * To be called before a tunnel starts. The user name and password of its target address are
   * then left out of its output, and of the Output panel and extension.log.
   * @param tunnelId The ID of the tunnel
   * @param targetAddress The local address the tunnel is started for
   */
  protectOutput(tunnelId: string, targetAddress: string): void {
    // What an earlier start held back goes out under that start's address
    this.flushOutput(tunnelId);
    const secret = rememberUrlPassword(targetAddress);
    if (secret) {
      this.secrets.set(tunnelId, secret);
    } else {
      this.secrets.delete(tunnelId);
    }
  }

  /**
   * Appends child process output to the tunnel's current log file. Child output must go
   * through here, never through a pipe into a stream: rotation replaces the stream, and
   * a pipe would keep writing to the ended one. Never throws; while a rotation is in
   * progress the chunk is buffered and written to the new file. For a protected tunnel an
   * unfinished line waits for its end, as the password may be split between two chunks.
   * @param tunnelId The ID of the tunnel
   * @param chunk Output from the child
   * @param source The stream it came from; each has its own unfinished line
   */
  appendOutput(tunnelId: string, chunk: string, source: OutputSource = "stdout"): void {
    const secret = this.secrets.get(tunnelId);
    if (!secret) {
      this.writeOutput(tunnelId, chunk);
      return;
    }
    const key = `${source}:${tunnelId}`;
    const text = ((this.held.get(key) ?? "") + chunk).replace(secret.pattern, "[redacted]");
    let end = text.lastIndexOf("\n") + 1;
    if (text.length - end > MAX_HELD) {
      // A line that does not end: all of it goes but what could still turn out to be the
      // password, with the character before it and the "@" after it
      end = Math.max(end, text.length - secret.longest - 2);
    }
    this.held.set(key, text.slice(end));
    if (end > 0) {
      this.writeOutput(tunnelId, text.slice(0, end));
    }
  }

  /**
   * Writes the unfinished lines held back for a tunnel. To be called once its output has ended.
   * @param tunnelId The ID of the tunnel
   */
  flushOutput(tunnelId: string): void {
    for (const source of OUTPUT_SOURCES) {
      const key = `${source}:${tunnelId}`;
      const rest = this.held.get(key);
      this.held.delete(key);
      if (rest) {
        this.writeOutput(tunnelId, rest);
      }
    }
  }

  /** Writes text to the tunnel's current log file, or holds it while that is rotated. Never throws. */
  private writeOutput(tunnelId: string, chunk: string): void {
    try {
      const buffer = this.rotationBuffers.get(tunnelId);
      if (buffer) {
        buffer.push(chunk);
        return;
      }
      let stream = this.activeStreams.get(tunnelId);
      if (!stream || stream.destroyed || stream.writableEnded) {
        stream = this.createLogStream(tunnelId);
      }
      stream.write(chunk);

      const pending = (this.bytesSinceCheck.get(tunnelId) ?? 0) + Buffer.byteLength(chunk);
      if (pending >= Math.min(this.maxLogSize, 64 * 1024)) {
        this.bytesSinceCheck.set(tunnelId, 0);
        void this.checkAndRotateLogs(tunnelId);
      } else {
        this.bytesSinceCheck.set(tunnelId, pending);
      }
    } catch (error) {
      // Drop the chunk rather than throw into the child's data handler
      this.baseLogger.error(
        LogComponent.TUNNEL,
        `Error appending output for tunnel ${tunnelId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Ends and forgets the tunnel's log stream.
   * @param tunnelId The ID of the tunnel
   */
  async closeStream(tunnelId: string): Promise<void> {
    const stream = this.activeStreams.get(tunnelId);
    this.activeStreams.delete(tunnelId);
    this.bytesSinceCheck.delete(tunnelId);
    if (!stream || stream.destroyed || stream.writableEnded) {
      return;
    }
    await new Promise<void>((resolve) => {
      stream.end(() => resolve());
      stream.once("error", () => resolve());
    });
  }

  /**
   * Logs a tunnel event with optional details
   * @param tunnelId The ID of the tunnel
   * @param event The event description
   * @param details Optional event details
   */
  async logTunnelEvent(
    tunnelId: string,
    event: string,
    details?: any,
  ): Promise<void> {
    const timestamp = new Date().toISOString();
    // This line does not go through the logger's formatting, and a target URL may carry a password
    const line = `[${timestamp}] Tunnel ${tunnelId}: ${event}${details ? ` - ${JSON.stringify(details)}` : ""}`;
    const logMessage = `${withoutUrlPassword(line)}\n`;

    // Pass preserveFocus option if it exists in details
    const preserveFocus = details?.preserveFocus;
    this.baseLogger.info(LogComponent.TUNNEL, logMessage.trim(), {
      preserveFocus,
    });

    try {
      let stream = this.activeStreams.get(tunnelId);

      // If stream exists but is in an error state or ended, create a new one
      if (stream?.destroyed || stream?.writableEnded) {
        stream = this.createLogStream(tunnelId);
      } else if (!stream) {
        stream = this.createLogStream(tunnelId);
      }

      // Use promisified write to ensure message is written before checking size
      await new Promise<void>((resolve, reject) => {
        if (!stream.writable) {
          reject(new Error("Stream is not writable"));
          return;
        }
        stream.write(logMessage, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      await this.checkAndRotateLogs(tunnelId);
    } catch (error) {
      this.baseLogger.error(
        LogComponent.TUNNEL,
        `Error writing to log: ${error}`,
      );
    }
  }

  /**
   * Acquires a lock for a tunnel's log operations
   * @param tunnelId The ID of the tunnel
   * @private
   */
  private async acquireLock(tunnelId: string): Promise<boolean> {
    if (this.lockMap.get(tunnelId)) {
      return false;
    }
    this.lockMap.set(tunnelId, true);
    return true;
  }

  /**
   * Releases a lock for a tunnel's log operations
   * @param tunnelId The ID of the tunnel
   * @private
   */
  private releaseLock(tunnelId: string): void {
    this.lockMap.delete(tunnelId);
  }

  /**
   * Checks if log rotation is needed and performs rotation if necessary
   * @param tunnelId The ID of the tunnel
   * @private
   */
  private async checkAndRotateLogs(tunnelId: string): Promise<void> {
    const logFile = path.join(this.logDir, `${tunnelId}.log`);

    try {
      const stats = await fsPromises.stat(logFile);
      if (stats.size > this.maxLogSize) {
        if (await this.acquireLock(tunnelId)) {
          try {
            await this.rotateLogs(tunnelId);
          } finally {
            this.releaseLock(tunnelId);
          }
        }
      }
    } catch (error) {
      this.baseLogger.error(
        LogComponent.TUNNEL,
        `Error checking log size: ${error}`,
      );
    }
  }

  /**
   * Performs atomic log rotation for a tunnel's log files
   * @param tunnelId The ID of the tunnel
   * @private
   */
  private async rotateLogs(tunnelId: string): Promise<void> {
    const baseLogFile = path.join(this.logDir, `${tunnelId}.log`);

    // Hold child output until the new stream is ready, so nothing writes to the ended one
    this.rotationBuffers.set(tunnelId, []);
    try {
      // Close the active stream if it exists and wait for it to fully close
      const activeStream = this.activeStreams.get(tunnelId);
      if (activeStream) {
        await new Promise<void>((resolve, reject) => {
          activeStream.end((err: Error | null) => {
            if (err) reject(err);
            else resolve();
          });
        });
        this.activeStreams.delete(tunnelId);
        // Wait a bit to ensure the file handle is fully released
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      // Shift existing log files
      for (let i = this.maxLogFiles - 1; i > 0; i--) {
        const oldFile = path.join(this.logDir, `${tunnelId}.${i}.log`);
        const newFile = path.join(this.logDir, `${tunnelId}.${i + 1}.log`);

        if (fs.existsSync(oldFile)) {
          await fsPromises.rename(oldFile, newFile);
        }
      }

      // Move current log to .1 if it exists
      if (fs.existsSync(baseLogFile)) {
        const firstRotatedLog = path.join(this.logDir, `${tunnelId}.1.log`);
        await fsPromises.rename(baseLogFile, firstRotatedLog);
      }

      // Create new empty log file with initial content
      const timestamp = new Date().toISOString();
      const initialContent = `[${timestamp}] Log file created for tunnel ${tunnelId}\n`;
      await fsPromises.writeFile(baseLogFile, initialContent);

      // Create a new stream for the rotated log and wait for it to be ready
      const newStream = this.createLogStream(tunnelId);
      await new Promise<void>((resolve) => {
        newStream.once("open", resolve);
      });

      // Write an initial rotation message
      const rotationMessage = `[${timestamp}] Log rotation completed\n`;
      await new Promise<void>((resolve, reject) => {
        newStream.write(rotationMessage, (err: Error | null | undefined) => {
          if (err) reject(err);
          else {resolve();}
        });
      });
    } catch (error) {
      this.baseLogger.error(
        LogComponent.TUNNEL,
        `Error during log rotation: ${error}`,
      );
      // Attempt to ensure a valid log file exists even after error
      try {
        if (!fs.existsSync(baseLogFile)) {
          const timestamp = new Date().toISOString();
          const recoveryContent = `[${timestamp}] Log file recovered after rotation error\n`;
          await fsPromises.writeFile(baseLogFile, recoveryContent);
          const newStream = this.createLogStream(tunnelId);
          await new Promise<void>((resolve) => {
            newStream.once("open", resolve);
          });
        }
      } catch (recoveryError) {
        this.baseLogger.error(
          LogComponent.TUNNEL,
          `Error recovering log after rotation: ${recoveryError}`,
        );
      }
    } finally {
      const held = this.rotationBuffers.get(tunnelId) ?? [];
      this.rotationBuffers.delete(tunnelId);
      for (const chunk of held) {
        this.writeOutput(tunnelId, chunk);
      }
    }
  }

  /**
   * Cleans up tunnel log files older than 7 days
   * This helps prevent disk space issues from abandoned or inactive tunnels
   * @param isRunning Asked just before a file is removed; a running tunnel's logs stay
   */
  async cleanupOldLogs(isRunning: (tunnelId: string) => boolean = () => false): Promise<void> {
    try {
      const files = await fsPromises.readdir(this.logDir);
      const now = Date.now();
      const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days

      await Promise.all(
        files.map(async (file) => {
          try {
            // Anything else in this folder is not ours to remove
            const tunnelId = TUNNEL_LOG.exec(file)?.[1];
            if (!tunnelId) {
              return;
            }
            const filePath = path.join(this.logDir, file);
            const stats = await fsPromises.lstat(filePath);

            if (
              stats.isFile() &&
              now - stats.mtime.getTime() > maxAge &&
              !this.activeStreams.has(tunnelId) &&
              !isRunning(tunnelId)
            ) {
              await fsPromises.unlink(filePath);
              this.baseLogger.info(
                LogComponent.TUNNEL,
                `Deleted old log file: ${file}`,
              );
            }
          } catch (error) {
            // Gone already: every window cleans the same folder
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              return;
            }
            // A warning: an error would open the Output panel at startup
            this.baseLogger.warn(
              LogComponent.TUNNEL,
              `Error processing file ${file}: ${error}`,
            );
          }
        }),
      );
    } catch (error) {
      this.baseLogger.warn(
        LogComponent.TUNNEL,
        `Error cleaning up old logs: ${error}`,
      );
    }
  }

  /**
   * Closes all active write streams
   * Should be called when shutting down the logger
   */
  async dispose(): Promise<void> {
    for (const tunnelId of this.secrets.keys()) {
      this.flushOutput(tunnelId);
    }
    for (const stream of this.activeStreams.values()) {
      stream.end();
    }
    this.activeStreams.clear();
    this.rotationBuffers.clear();
    this.bytesSinceCheck.clear();
    this.lockMap.clear();
  }
}
