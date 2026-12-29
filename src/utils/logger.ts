/**
 * Logger - Unified Logging System for Tunnelfy
 *
 * This class provides a centralized logging system that:
 * 1. Outputs to VS Code's output channel
 * 2. Writes to rotating log files
 * 3. Supports different log levels (DEBUG, INFO, WARN, ERROR)
 * 4. Handles log rotation to prevent excessive disk usage
 *
 * Features:
 * - Singleton pattern ensures consistent logging across the extension
 * - Automatic log rotation when files exceed 5MB
 * - Component-based logging for better organization
 * - Supports both VS Code output and file-based logging
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { types } from "util";
import { causeChain, isParseError, redact, withoutQuotation } from "./secrets";

/**
 * LogComponent - Defines different components of the system for organized logging
 * This helps track which part of the system generated each log message
 */
export enum LogComponent {
  EXTENSION = "extension",
  COMMAND = "command",
  TUNNEL = "tunnel",
  PROFILE = "profile",
  TOKEN = "token",
  API = "api",
}

/**
 * LogLevel - Defines the severity levels for logging
 * Higher numbers indicate more severe levels
 */
export enum LogLevel {
  DEBUG = 1, // Detailed information for debugging
  INFO = 2, // General information about operation progress
  WARN = 3, // Warnings that don't prevent operation but need attention
  ERROR = 4, // Errors that prevent normal operation
}

const isError = (value: unknown): value is Error =>
  value instanceof Error || types.isNativeError(value);

/** An error with its stack and every cause, each under the secret rule */
function describeError(error: Error): string {
  const chain = causeChain(error);
  // What wraps a parse error may carry part of what it quoted
  const parseErrorAt = chain.map(isParseError).lastIndexOf(true);
  return chain
    .map((link, depth) => {
      if (!isError(link)) {
        return describe(link);
      }
      const code = (link as NodeJS.ErrnoException).code;
      const name = typeof code === "string" ? `${link.name} [${code}]` : link.name;
      let message = link.message;
      if (isParseError(link)) {
        message = "[reason withheld]";
      } else if (depth < parseErrorAt) {
        message = withoutQuotation(message);
      }
      // Only the frames are taken from the stack: its first lines repeat the message
      const stack = link.stack ?? "";
      const messageAt = stack.indexOf(link.message);
      const frames = stack
        .slice(messageAt < 0 ? 0 : messageAt + link.message.length)
        .split("\n")
        .filter((line) => /^\s+at /.test(line));
      return [message ? `${name}: ${message}` : name, ...frames].map(redact).join("\n");
    })
    .join("\n[cause] ");
}

/** An extra argument of a log line, as text that holds no secret */
function describe(value: unknown): string {
  if (isError(value)) {
    return describeError(value);
  }
  if (typeof value !== "object") {
    return redact(String(value));
  }
  try {
    return JSON.stringify(value, (_key, item) => {
      if (isError(item)) {
        return describeError(item);
      }
      return typeof item === "string" ? redact(item) : item;
    });
  } catch {
    return "[value that cannot be written]";
  }
}

export class Logger {
  private static instance: Logger;
  private outputChannel: vscode.OutputChannel;
  private logDir!: string;
  private logFile!: string;
  private fileStream: fs.WriteStream | null = null;
  private maxFileSize: number = 5 * 1024 * 1024; // 5MB
  private currentLogLevel: LogLevel = LogLevel.INFO;

  /**
   * Private constructor to enforce singleton pattern
   * Creates the VS Code output channel for logging
   */
  private constructor() {
    this.outputChannel = vscode.window.createOutputChannel("Tunnelfy");
  }

  /**
   * Gets the singleton instance of the Logger
   * Creates the instance if it doesn't exist
   */
  public static getInstance(): Logger {
    if (!Logger.instance) {
      Logger.instance = new Logger();
    }
    return Logger.instance;
  }

  /**
   * Initializes the logger with the extension context
   * Sets up log directory and file streams
   * @param context - VS Code extension context
   */
  public static initialize(context: vscode.ExtensionContext): Logger {
    const logger = Logger.getInstance();
    context.subscriptions.push(logger.outputChannel);

    // Set up log directory and file
    logger.logDir = path.join(context.extensionPath, "logs");
    logger.logFile = path.join(logger.logDir, "extension.log");

    // Ensure log directory exists. Without one there is no log file, and the Output panel goes on
    try {
      if (!fs.existsSync(logger.logDir)) {
        fs.mkdirSync(logger.logDir, { recursive: true });
      }
    } catch (error) {
      console.error("Failed to create the log folder:", error);
      return logger;
    }

    // Initialize file stream
    logger.initializeFileStream();

    return logger;
  }

  /**
   * Initializes or rotates the log file stream
   * Handles log rotation when file size exceeds maxFileSize
   */
  private initializeFileStream(): void {
    try {
      // Check if log file exists and its size
      if (fs.existsSync(this.logFile)) {
        const stats = fs.statSync(this.logFile);
        if (stats.size >= this.maxFileSize) {
          // Rotate log file
          const backupFile = `${this.logFile}.1`;
          if (fs.existsSync(backupFile)) {
            fs.unlinkSync(backupFile);
          }
          fs.renameSync(this.logFile, backupFile);
        }
      }

      // Create or open log file stream in append mode
      const stream = fs.createWriteStream(this.logFile, { flags: "a" });
      // The file is opened later, so a failure comes here and not to the catch below. The Output
      // panel goes on without it
      stream.on("error", (error) => {
        if (this.fileStream === stream) {
          this.fileStream = null;
        }
        console.error("Failed to write the log file:", error);
      });
      // A second initialize() replaces the file, and must not leave the first one open
      this.fileStream?.end();
      this.fileStream = stream;
    } catch (error) {
      console.error("Failed to initialize log file stream:", error);
    }
  }

  /**
   * Sets the minimum log level to display
   * Messages below this level will be ignored
   * @param level - The minimum log level to show
   */
  public setLogLevel(level: LogLevel): void {
    this.currentLogLevel = level;
  }

  /**
   * Cleans up resources when the logger is no longer needed
   * Closes file streams and disposes of the output channel
   */
  public dispose(): void {
    if (this.fileStream) {
      this.fileStream.end();
    }
    this.outputChannel.dispose();
  }

  /**
   * Formats a log message with timestamp and metadata. Every line of the Output panel and of the
   * log file is made here, so that no caller can write a secret into either
   * @param level - The log level string
   * @param component - The component generating the log
   * @param message - The main log message
   * @param args - Additional arguments to log
   */
  private formatMessage(
    level: string,
    component: LogComponent | string,
    message: string,
    ...args: any[]
  ): string {
    const timestamp = new Date().toISOString();
    const formattedArgs = args.map(describe).join(" ");

    return `[${timestamp}] [${level}] [${component}] ${redact(message)}${formattedArgs ? " " + formattedArgs : ""}`;
  }

  /**
   * Writes a line to the Output panel. While a window closes, VS Code has already cut the
   * connection and the panel throws: that must not break the shutdown, or keep the line out of
   * the log file
   */
  private toPanel(line: string): void {
    try {
      this.outputChannel.appendLine(line);
    } catch {
      // The panel is gone; the log file still gets the line
    }
  }

  private showPanel(preserveFocus: boolean): void {
    try {
      this.outputChannel.show(preserveFocus);
    } catch {
      // The panel is gone, as in toPanel
    }
  }

  /**
   * Core logging function that handles all log levels
   * Writes to both VS Code output and log file if level is sufficient
   */
  private writeLog(
    level: LogLevel,
    levelStr: string,
    component: LogComponent | string,
    message: string,
    ...args: any[]
  ): void {
    if (level < this.currentLogLevel) {
      return;
    }

    const formattedMessage = this.formatMessage(
      levelStr,
      component,
      message,
      ...args,
    );

    // Write to VS Code output channel
    this.toPanel(formattedMessage);

    // Write to log file if stream is available
    if (this.fileStream) {
      this.fileStream.write(formattedMessage + "\n");
    }

    // Only show output channel for errors, and respect preserveFocus
    if (level >= LogLevel.ERROR) {
      this.showPanel(false);
    }
  }

  /**
   * Logs a debug message
   * @param component - The component generating the log
   * @param message - The message to log
   * @param options - Optional settings including preserveFocus
   */
  public debug(
    component: LogComponent,
    message: string,
    options: { preserveFocus?: boolean } = {},
  ): void {
    if (this.currentLogLevel <= LogLevel.DEBUG) {
      const logMessage = this.formatMessage("DEBUG", component, message);
      this.toPanel(logMessage);
      this.writeToFile(logMessage);
    }
  }

  /**
   * Logs an info message
   * @param component - The component generating the log
   * @param message - The message to log
   * @param options - Optional settings including preserveFocus
   */
  public info(
    component: LogComponent,
    message: string,
    options: { preserveFocus?: boolean } = {},
  ): void {
    if (this.currentLogLevel <= LogLevel.INFO) {
      const logMessage = this.formatMessage("INFO", component, message);
      this.toPanel(logMessage);
      this.writeToFile(logMessage);
    }
  }

  /**
   * Logs a warning message
   * @param component - The component generating the log
   * @param message - The message to log
   * @param options - Optional settings including preserveFocus
   */
  public warn(
    component: LogComponent,
    message: string,
    options: { preserveFocus?: boolean } = {},
  ): void {
    if (this.currentLogLevel <= LogLevel.WARN) {
      const logMessage = this.formatMessage("WARN", component, message);
      this.toPanel(logMessage);
      this.writeToFile(logMessage);
    }
  }

  /**
   * Logs an error message
   * @param component - The component generating the log
   * @param message - The message to log
   * @param error - The error to log
   * @param options - Optional settings including preserveFocus
   */
  public error(
    component: LogComponent,
    message: string,
    error?: any,
    options: { preserveFocus?: boolean } = {},
  ): void {
    if (this.currentLogLevel <= LogLevel.ERROR) {
      const logMessage = this.formatMessage(
        "ERROR",
        component,
        message,
        ...(error ? [error] : []),
      );
      this.toPanel(logMessage);
      this.writeToFile(logMessage);
      // Show output channel for errors, but respect preserveFocus
      this.showPanel(!options.preserveFocus);
    }
  }

  /**
   * Manually shows the output channel
   * Useful when you want to force the log to be visible
   * @param preserveFocus - Whether to preserve the current focus
   */
  public show(preserveFocus: boolean = false): void {
    this.outputChannel.show(!preserveFocus);
  }

  private writeToFile(message: string): void {
    if (this.fileStream) {
      this.fileStream.write(message + "\n");
    }
  }
}
