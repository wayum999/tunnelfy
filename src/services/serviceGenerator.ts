import * as vscode from "vscode";
import * as fs from "fs";
import { TunnelManager } from "./cloudflared";
import { CloudflareApiService } from "./cloudflareApi";
import { Logger, LogComponent } from "../utils/logger";
import { UserCancelledError } from "../utils/errors";
import { mayHoldSecret } from "../utils/secrets";
import {
  offerGitignoreEntry,
  resolveInsideWorkspace,
  tunnelNameError,
  writeServiceFiles,
} from "./serviceFiles";
import { stepReached } from "./walkthroughProgress";

/**
 * Custom error class for service file generation errors
 */
export class ServiceFileGenerationError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ServiceFileGenerationError";
  }
}

/** What a wrapper says is why it failed, so that the user is told */
const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * What failed, and why. The cause stays with it, so the rule for keys and tokens judges both.
 * A reason that may hold one is left out here, cause and all, so that what failed still reaches
 * the screen; the caller has logged the reason.
 */
const failedBecause = (what: string, error: unknown): ServiceFileGenerationError =>
  mayHoldSecret(error)
    ? new ServiceFileGenerationError(what)
    : new ServiceFileGenerationError(`${what}: ${reasonOf(error)}`, error);

/**
 * Represents the result of generating service files
 */
export interface ServiceFileGenerationResult {
  /** The type of generation result */
  type: "workspace" | "untitled";
  /** The type of service generated */
  serviceType: "docker" | "system";
  /** The path to the service file if type is 'workspace', undefined otherwise */
  servicePath?: string;
  /** The path to the env file if type is 'workspace', undefined otherwise */
  envPath?: string;
}

/**
 * Service type options for generation
 */
export type ServiceType = "docker" | "system";

/**
 * Unified service generator for both Docker Compose and System Service files
 */
export class ServiceGenerator {
  private readonly logger = Logger.getInstance();

  constructor(
    private readonly tunnelManager: TunnelManager,
    private readonly apiService: CloudflareApiService,
  ) {}

  /**
   * The workspace folder generated files are written into (overridable in tests).
   */
  protected getWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
    return vscode.workspace.workspaceFolders?.[0];
  }

  /**
   * Generates a service file for a specific tunnel
   * @param tunnelId The ID of the tunnel to generate the service file for
   * @param tunnelName The name of the tunnel
   * @param port The port the tunnel is running on
   * @param serviceType The type of service to generate (docker or system)
   * @returns The result of the service file generation
   * @throws ServiceFileGenerationError if tunnel token cannot be retrieved or if file operations fail
   * @throws UserCancelledError if the user says no to generating or to overwriting
   */
  async generateServiceFile(
    tunnelId: string,
    tunnelName: string,
    port: number,
    serviceType: ServiceType,
  ): Promise<ServiceFileGenerationResult> {
    try {
      const nameError = tunnelNameError(tunnelName);
      if (nameError) {
        // Without the name: a long one looks like a key, and the rule it broke would be hidden
        throw new ServiceFileGenerationError(nameError);
      }

      // Determine file names and content based on service type
      const isDocker = serviceType === "docker";
      const serviceFileName = isDocker 
        ? `docker-compose.${tunnelName}.yml` 
        : `cloudflared-${tunnelName}.service`;
      const envFileName = isDocker 
        ? `cloudflare.${tunnelName}.env` 
        : `cloudflared-${tunnelName}.env`;
      const serviceLanguage = isDocker ? "yaml" : "systemd";
      
      // Show confirmation dialog
      const generateButton: vscode.MessageItem = { title: "Generate" };
      const cancelButton: vscode.MessageItem = { title: "Cancel" };

      const confirmation = await vscode.window.showInformationMessage(
        `This will generate ${isDocker ? "Docker Compose" : "system service"} files for tunnel "${tunnelName}". The following files will be created:\n` +
          `- ${serviceFileName}\n` +
          `- ${envFileName} (contains sensitive token)`,
        { modal: true },
        generateButton,
        cancelButton,
      );

      if (confirmation?.title !== "Generate") {
        throw new UserCancelledError("User cancelled service file generation");
      }

      // Get the tunnel token
      const token = await this.apiService.getTunnelToken(tunnelId);
      if (!token) {
        throw new ServiceFileGenerationError("Could not get tunnel token");
      }

      // Create the service file content
      const serviceContent = isDocker 
        ? this.createDockerComposeContent(tunnelName, port)
        : this.createSystemServiceContent(tunnelName, port);
      const envContent = `TUNNEL_TOKEN=${token}\n`;

      // Get the workspace folder
      const workspaceFolder = this.getWorkspaceFolder();

      if (workspaceFolder && workspaceFolder.uri.scheme === "file") {
        // Validate workspace folder exists and is writable
        try {
          await vscode.workspace.fs.stat(workspaceFolder.uri);
        } catch (error) {
          this.logger.error(
            LogComponent.EXTENSION,
            `Invalid workspace folder: ${error}`,
          );
          throw failedBecause("Invalid workspace folder", error);
        }

        // If we have a workspace, create both files there
        const workspaceRoot = workspaceFolder.uri.fsPath;
        const servicePath = resolveInsideWorkspace(workspaceRoot, serviceFileName);
        const envPath = resolveInsideWorkspace(workspaceRoot, envFileName);

        // Check if files already exist
        if (fs.existsSync(servicePath) || fs.existsSync(envPath)) {
          const overwriteButton: vscode.MessageItem = { title: "Overwrite" };
          const cancelOverwriteButton: vscode.MessageItem = { title: "Cancel" };

          const overwrite = await vscode.window.showWarningMessage(
            "One or both files already exist. Do you want to overwrite them?",
            { modal: true },
            overwriteButton,
            cancelOverwriteButton,
          );
          if (overwrite?.title !== "Overwrite") {
            throw new UserCancelledError("User cancelled overwriting existing files");
          }
        }

        // Use try-catch for file operations
        try {
          writeServiceFiles(workspaceRoot, {
            serviceFileName,
            serviceContent,
            envFileName,
            envContent,
          });
        } catch (error) {
          this.logger.error(
            LogComponent.EXTENSION,
            `Failed to write service files: ${error}`,
          );
          throw failedBecause("Failed to write service files", error);
        }
        // The files are there, whatever becomes of the editor and the question below
        stepReached("serviceFiles");

        // Open only the service file; the env file holds the token
        await vscode.window.showTextDocument(
          await vscode.workspace.openTextDocument(vscode.Uri.file(servicePath)),
        );
        await offerGitignoreEntry(workspaceRoot, envPath);

        return {
          type: "workspace",
          serviceType,
          servicePath,
          envPath,
        };
      } else {
        // If no workspace, create untitled files
        const serviceFile = await vscode.workspace.openTextDocument({
          content: serviceContent,
          language: serviceLanguage,
        });
        const envFile = await vscode.workspace.openTextDocument({
          content: envContent,
          language: "dotenv",
        });
        await vscode.window.showTextDocument(serviceFile);
        await vscode.window.showTextDocument(envFile, {
          viewColumn: vscode.ViewColumn.Beside,
        });

        return {
          type: "untitled",
          serviceType,
        };
      }
    } catch (error) {
      if (error instanceof UserCancelledError) {
        throw error;
      }
      this.logger.error(
        LogComponent.EXTENSION,
        `Failed to generate service file: ${error}`,
      );
      if (error instanceof ServiceFileGenerationError) {
        throw error;
      }
      // The caller's message already says what failed
      throw new ServiceFileGenerationError(reasonOf(error), error);
    }
  }

  /**
   * Creates the content for the Docker Compose file
   * @param tunnelName The name of the tunnel
   * @param port The port to expose
   * @returns The Docker Compose file content
   */
  private createDockerComposeContent(tunnelName: string, port: number): string {
    return `# Cloudflare Tunnel Docker Compose Configuration
# ==========================================
#
# Important:
# ---------
# Before using this file:
# 1. Rename it to 'docker-compose.yml' (or use -f flag with docker compose)
# 2. Ensure the cloudflare.${tunnelName}.env file is in the same directory
# 3. Start the tunnel with: docker compose up -d
#    Stop with: docker compose down
#
# Default Configuration:
# --------------------
# - Uses host.docker.internal to connect to services on your host machine
# - Tunnel token is stored in cloudflare.${tunnelName}.env file
# - Service automatically restarts unless stopped manually
#
# Environment File (cloudflare.${tunnelName}.env):
# --------------------------------------------
# TUNNEL_TOKEN=your-tunnel-token
#
# Connecting to Other Services:
# --------------------------
# 1. For a service in the same Docker Compose:
#    Change the URL to: http://service-name:${port}
#    Example: http://web-app:${port}
#
# 2. For services on your host machine (default):
#    Use: http://host.docker.internal:${port}
#    The extra_hosts entry below makes that name work on Docker Engine for Linux.
#    On Linux your local server must listen on 0.0.0.0 or on the Docker bridge
#    address (often 172.17.0.1): one that listens only on 127.0.0.1 cannot be
#    reached from the container. Listening on 0.0.0.0 also opens the server to
#    your local network.
#
# Adding Docker Networks:
# --------------------
# To connect this tunnel to other services, add this to the tunnel service:
#
#     networks:
#       - your-network-name
#
#    Then add at the bottom of the file:
#
#     networks:
#       your-network-name:
#         driver: bridge
#

services:
  "${tunnelName}":
    image: cloudflare/cloudflared:latest
    command: tunnel --no-autoupdate --url http://host.docker.internal:${port} run
    extra_hosts:
      - "host.docker.internal:host-gateway"
    env_file:
      - cloudflare.${tunnelName}.env
    restart: unless-stopped
`;
  }

  /**
   * Creates the content for the system service file
   * @param tunnelName The name of the tunnel
   * @param port The port to expose
   * @returns The system service file content
   */
  private createSystemServiceContent(tunnelName: string, port: number): string {
    return `# Cloudflare Tunnel System Service Configuration
# ==========================================
#
# Important:
# ---------
# Before using this file:
# 1. Copy this file to /etc/systemd/system/cloudflared-${tunnelName}.service
# 2. Copy the environment file to /etc/cloudflared/cloudflared-${tunnelName}.env
# 3. Start the service:
#    sudo systemctl daemon-reload
#    sudo systemctl enable cloudflared-${tunnelName}.service
#    sudo systemctl start cloudflared-${tunnelName}.service
#
# To stop the service:
#    sudo systemctl stop cloudflared-${tunnelName}.service
#
# To view logs:
#    sudo journalctl -u cloudflared-${tunnelName}.service
#
# Default Configuration:
# --------------------
# - Service runs as cloudflared user
# - Automatically restarts on failure
# - Loads environment variables from /etc/cloudflared/cloudflared-${tunnelName}.env
#
# Security Notes:
# -------------
# 1. The environment file contains sensitive data (tunnel token)
# 2. Ensure proper file permissions:
#    sudo chown root:root /etc/systemd/system/cloudflared-${tunnelName}.service
#    sudo chmod 644 /etc/systemd/system/cloudflared-${tunnelName}.service
#    sudo chown cloudflared:cloudflared /etc/cloudflared/cloudflared-${tunnelName}.env
#    sudo chmod 600 /etc/cloudflared/cloudflared-${tunnelName}.env

[Unit]
Description=Cloudflare Tunnel - ${tunnelName}
After=network.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=cloudflared
Group=cloudflared
Restart=always
RestartSec=1
EnvironmentFile=/etc/cloudflared/cloudflared-${tunnelName}.env
ExecStart=/usr/local/bin/cloudflared tunnel --no-autoupdate --url http://localhost:${port} run

# Hardening options
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
`;
  }
} 