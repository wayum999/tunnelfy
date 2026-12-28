import * as vscode from "vscode";
import * as fs from "fs";
import { TunnelManager } from "./cloudflared";
import { CloudflareApiService } from "./cloudflareApi";
import { Logger, LogComponent } from "../utils/logger";
import {
  assertValidTunnelName,
  offerGitignoreEntry,
  resolveInsideWorkspace,
  writeServiceFiles,
} from "./serviceFiles";

export class DockerComposeGenerator {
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
   * Generates a Docker Compose file for a specific tunnel
   * @param tunnelId The ID of the tunnel to generate the compose file for
   * @param tunnelName The name of the tunnel
   * @param port The port the tunnel is running on
   * @returns The path to the generated file or URI of the untitled file
   */
  async generateComposeFile(
    tunnelId: string,
    tunnelName: string,
    port: number,
  ): Promise<string> {
    try {
      assertValidTunnelName(tunnelName);

      // Show confirmation dialog
      const generateButton: vscode.MessageItem = { title: "Generate" };
      const cancelButton: vscode.MessageItem = { title: "Cancel" };

      const confirmation = await vscode.window.showInformationMessage(
        `This will generate Docker Compose files for tunnel "${tunnelName}". The following files will be created:\n` +
          `- docker-compose.${tunnelName}.yml\n` +
          `- cloudflare.${tunnelName}.env (contains sensitive token)`,
        { modal: true },
        generateButton,
        cancelButton,
      );

      if (confirmation?.title !== "Generate") {
        return "";
      }

      // Get the tunnel token
      const token = await this.apiService.getTunnelToken(tunnelId);
      if (!token) {
        throw new Error("Could not get tunnel token");
      }

      // Ensure proper base-10 port parsing
      const parsedPort = parseInt(port.toString(), 10);
      if (isNaN(parsedPort)) {
        throw new Error("Invalid port number");
      }

      // Create the Docker Compose content
      const composeContent = this.createComposeFileContent(
        tunnelName,
        parsedPort,
      );
      const envContent = `TUNNEL_TOKEN=${token}\n`;

      // Get the workspace folder
      const workspaceFolder = this.getWorkspaceFolder();

      if (workspaceFolder) {
        // If we have a workspace, create both files there
        const workspaceRoot = workspaceFolder.uri.fsPath;
        const composeFileName = `docker-compose.${tunnelName}.yml`;
        const envFileName = `cloudflare.${tunnelName}.env`;
        const composePath = resolveInsideWorkspace(workspaceRoot, composeFileName);
        const envPath = resolveInsideWorkspace(workspaceRoot, envFileName);

        // Check if files already exist
        if (fs.existsSync(composePath) || fs.existsSync(envPath)) {
          const overwriteButton: vscode.MessageItem = { title: "Overwrite" };
          const cancelOverwriteButton: vscode.MessageItem = { title: "Cancel" };

          const overwrite = await vscode.window.showWarningMessage(
            "One or both files already exist. Do you want to overwrite them?",
            { modal: true },
            overwriteButton,
            cancelOverwriteButton,
          );
          if (overwrite?.title !== "Overwrite") {
            return "";
          }
        }

        writeServiceFiles(workspaceRoot, {
          serviceFileName: composeFileName,
          serviceContent: composeContent,
          envFileName,
          envContent,
        });

        // Open only the compose file; the env file holds the token
        await vscode.window.showTextDocument(
          await vscode.workspace.openTextDocument(vscode.Uri.file(composePath)),
        );
        await offerGitignoreEntry(workspaceRoot, envPath);

        return composePath;
      } else {
        // If no workspace, create untitled files
        const composeFile = await vscode.workspace.openTextDocument({
          content: composeContent,
          language: "yaml",
        });
        const envFile = await vscode.workspace.openTextDocument({
          content: envContent,
          language: "dotenv",
        });
        await vscode.window.showTextDocument(composeFile);
        await vscode.window.showTextDocument(envFile, {
          viewColumn: vscode.ViewColumn.Beside,
        });
        return "New untitled files";
      }
    } catch (error) {
      this.logger.error(
        LogComponent.EXTENSION,
        `Failed to generate Docker Compose file: ${error}`,
      );
      throw error;
    }
  }

  /**
   * Creates the content for the Docker Compose file
   * @param tunnelName The name of the tunnel
   * @param port The port to expose
   * @returns The Docker Compose file content
   */
  private createComposeFileContent(tunnelName: string, port: number): string {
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
}
