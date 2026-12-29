# Tunnelfy

<br />
Managing Cloudflare tunnels directly from a VS Code extension has never been easier. Streamline your development workflow by creating and managing permanent and quick tunnels without leaving your IDE.
<br />
<br />

Tunnelfy is an independent open-source project. It is not made by, affiliated with or endorsed by Cloudflare. Cloudflare is a trademark of Cloudflare, Inc.

![Tunnelfy Cloudflare Overview](images/readme/overview/Tunnelfy_Cloudflare_Overview.gif)

## Table of Contents

- [Features](#features)
  - [Profile Management](#profile-management)
  - [Tunnel Monitoring and Control](#tunnel-monitoring-and-control)
  - [Docker Integration](#docker-integration)
  - [System Service Integration](#system-service-integration)
- [Prerequisites](#prerequisites)
- [Getting Started](#getting-started)
  - [1. Install the Extension](#1-install-the-extension)
  - [2. Install Cloudflare Tunnel CLI](#2-install-cloudflare-tunnel-cli-cloudflared)
  - [3. Create a Profile](#3-create-a-profile)
  - [4. Persistent Tunnels](#4-persistent-tunnels)
  - [5. Quick Tunnels](#5-quick-tunnels)
  - [6. Docker Support](#6-docker-support)
  - [7. System Service Support](#system-service-support)
- [Extension Commands](#extension-commands)
  - [Profile Management](#profile-management-1)
  - [Permanent Tunnel Management](#permanent-tunnel-management)
  - [Quick Tunnel Management](#quick-tunnel-management)
- [Troubleshooting](#troubleshooting)
  - [Common Issues](#common-issues)
- [Security](#security)
- [Contributing](#contributing)
- [License](#license)
- [Support](#support)
- [Installing Cloudflare Tunnel CLI](#installing-cloudflare-tunnel-cli-cloudflared)
  - [Linux Installation](#linux-installation)
  - [Windows Installation](#windows-installation)
  - [macOS Installation](#macos-installation-homebrew)

## Features

### Profile Management

- Manage multiple Cloudflare profiles with API keys
- Securely store API keys using VS Code's built-in secret storage
- Switch between profiles easily
- Each profile maintains its own configuration and tunnels

### Tunnel Monitoring and Control

- View all your Cloudflare tunnels with status indicators
- Start and stop tunnels
- Manage permanent and quick tunnels
- Securely access tunnel tokens for configuration
- Keep a tunnel running outside VS Code with a generated Docker Compose or systemd service

### Docker Integration

- Generate Docker Compose files for any tunnel
- Secure token management through environment files
- Support for both host and container-based services
- Easy network configuration for Docker environments
- Simple start/stop commands with docker compose

### System Service Integration

- Built-in system service support for running tunnels as system services

## Prerequisites

1. VS Code (v1.85.0 or higher)
2. A Cloudflare account with API key access
3. Cloudflare Tunnel CLI (`cloudflared`). If you do not have it, Tunnelfy [offers to download it](#2-install-cloudflare-tunnel-cli-cloudflared)
4. (Optional) Docker and Docker Compose for containerized tunnels

## Getting Started

Tunnelfy has a walkthrough, **Get started with Tunnelfy**, that goes from a quick tunnel, which needs no Cloudflare account, to a profile, a permanent tunnel and service files. Open it with the **Get started** link in the Profiles or Quick Tunnels view while that view is empty, or run **Welcome: Open Walkthrough** from the Command Palette and choose it.

### 1. Install the Extension

1. Open VS Code
2. Go to Extensions (Ctrl+Shift+X / Cmd+Shift+X)
3. Search for "Tunnelfy"
4. Click Install

### 2. Install Cloudflare Tunnel CLI (`cloudflared`)

You do not have to install it yourself. When an action needs `cloudflared` and none is found, Tunnelfy asks whether to download it. Nothing is downloaded until you choose **Download**.

- **What is downloaded:** one version of `cloudflared` that was tested with your Tunnelfy release, from Cloudflare's release page on GitHub. Tunnelfy checks the file against a checksum built into the extension before it runs it. Your `PATH` is not changed and no administrator rights are needed.
- **Your own `cloudflared` comes first:** Tunnelfy looks on your `PATH` and in the usual install folders, and uses its downloaded copy only when it finds none there. It never changes a `cloudflared` you installed.
- **Updates:** when a Tunnelfy update brings a newer tested version, the downloaded copy is replaced without asking, and a message tells you. Running tunnels are not affected. A version that has been withdrawn as unsafe is not run, even if its replacement cannot be downloaded.
- **Installing it yourself** still works: see [Installing Cloudflare Tunnel CLI (`cloudflared`)](#installing-cloudflare-tunnel-cli-cloudflared). That is the only way on a system Cloudflare publishes no build for, such as Windows on ARM.

#### Where the downloaded copy is kept

It is in the `cloudflared` folder inside Tunnelfy's storage, on the machine where Tunnelfy runs. For VS Code the storage folder is:

- Linux: `~/.config/Code/User/globalStorage/willbot.tunnelfy`
- macOS: `~/Library/Application Support/Code/User/globalStorage/willbot.tunnelfy`
- Windows: `%APPDATA%\Code\User\globalStorage\willbot.tunnelfy`
- Remote SSH, WSL and containers: `~/.vscode-server/data/User/globalStorage/willbot.tunnelfy` on the remote side

Other editors and VS Code Insiders use their own folder in place of `Code` or `.vscode-server`.

#### Deleting the downloaded copy

Stop your tunnels, then delete the `cloudflared` folder inside that storage folder. Uninstalling Tunnelfy does not delete it. The next time an action needs `cloudflared` and you have none of your own, Tunnelfy offers the download again.

### 3. Create a Profile

![Creating Cloudflare Profiles](images/readme/profiles/Tunnelfy_Cloudflare_Profiles.gif)

1. Click the Tunnelfy icon in the activity bar
2. Click the + button in the Profiles section
3. Enter a name for your profile
4. Enter your Cloudflare API key. You can create one by:
   1. Navigating to the Cloudflare Dashboard
   2. Clicking on the "My Profile" icon
   3. Clicking on "API Tokens"
   4. Clicking on "Create Token"
   5. Selecting the following permissions:
   - Account: Account Settings: Read
   - Account: Cloudflare Tunnel: Edit
   - Zone: Zone: Read
   - Zone: DNS: Edit
   6. Client IP Address Filtering (OPTIONAL but recommended):
   - Operator: Is in
   - Value: `Your IP Address` (Can be found with <https://nordvpn.com/what-is-my-ip>)
   - The API key will be stored securely and never displayed again

### 4. Persistent Tunnels

![Creating Persistent Tunnels](images/readme/tunnels/Tunnelfy_Cloudflare_Tunnels.gif)

1. Click the + button in the Tunnels section
2. Enter a name for your tunnel
3. Once created, you can:
   - Start and stop the tunnel
   - Copy the tunnel token (**Copy Token**)
   - Delete the tunnel
   - Generate a Docker Compose or system service setup (**Generate Service**)

### 5. Quick Tunnels

![Creating Quick Tunnels](images/readme/quicktunnels/Tunnelfy_Cloudflare_QuickTunnels.gif)

1. Click the + button in the Quick Tunnels section
2. Give the tunnel a name, or press Enter to leave it without one
3. Pick the port of your local server from the list, or type a port or an address and press Enter
4. When the tunnel is connected, its address is copied to your clipboard, replacing what was there, and a message offers **Open** and **Show QR Code**
5. The tunnel's row has buttons to copy the address, open it in your browser, show it as a QR code, and stop the tunnel. A click on the row also copies the address.

#### Ports that are suggested

Tunnelfy lists the ports that local servers listen on, on the machine where the extension runs (with Remote SSH, WSL or a dev container, that machine). It reads the system's own list, sends nothing and connects to no port. Where the system gives the program's name, it is shown beside the port.

A port is suggested only if `localhost` can reach it and it is 80, or 1024 or higher. Left out are the usual ports of databases, message brokers, file sharing, remote login and screen sharing, container control, debuggers, Windows services and cloudflared, the ports of programs of that kind, of VS Code itself and of Tunnelfy's own tunnels. These lists cannot name every program, so check that the port you pick is the one you want to make public. You can type any port, also one that is not suggested.

#### What you can type

- A port number from 1 to 65535, such as `8080`, for that port on this computer
- A host and a port, with or without a path, such as `127.0.0.1:8080`, `192.168.1.5:3000` or `[::1]:3000`. Tunnelfy puts `http://` in front.
- A full address that starts with a scheme, such as `https://localhost:8443`

Anything else is refused and nothing is created, for example `3000abc`, `127.0.0.1` without a port, or text with an `@` and no scheme. The same rule applies when you start a permanent tunnel.

#### The copied address

If the tunnel is not connected after 30 seconds, the message says that the address may not work yet. If your clipboard still holds a tunnel token that you copied with Tunnelfy, the address is not copied over it, and the message says so.

#### QR code

**Show QR Code** opens a panel with the address as a code for your phone's camera, and as text. The code is drawn by the extension itself; the address is not sent to any outside service. When the tunnel stops, the panel removes the code.

### 6. Docker Support

![Generating Docker Compose Files](images/readme/services/Docker_Service.gif)

Built-in Docker support for running tunnels in containers:

1. Click **Generate Service** above the Persistent Tunnels list
2. Pick a tunnel, enter the port and choose Docker Compose
3. Tunnelfy writes two files:
   - `docker-compose.<tunnel-name>.yml` - The Docker Compose configuration, opened in your editor
   - `cloudflare.<tunnel-name>.env` - Contains the secure tunnel token

### System Service Support

- Built-in system service support for running tunnels as system services

### Using the Generated Files

1. Rename the compose file:

   ```bash
   mv docker-compose.<tunnel-name>.yml docker-compose.yml
   ```

2. Start the tunnel:

   ```bash
   docker compose up -d
   ```

3. Stop the tunnel:

   ```bash
   docker compose down
   ```

### Docker Configuration Features

- **Secure Token Management**

  - Tunnel token stored in separate environment file
  - Environment file automatically loaded by Docker Compose
  - Easy to add to `.gitignore` for security

- **Service Connection Options**

  - Default: Connects to services on your host machine via `host.docker.internal`
  - Optional: Connect to other Docker services using Docker networks
  - Configurable URL and port settings

- **Container Management**
  - Automatic container restart on failure
  - Clean shutdown with compose down
  - Standard Docker Compose workflow

### Example Configuration

The generated Docker Compose file is simple and focused:

```yaml
services:
  your-tunnel:
    image: cloudflare/cloudflared:latest
    command: tunnel --no-autoupdate --url http://host.docker.internal:8080 run
    extra_hosts:
      - "host.docker.internal:host-gateway"
    env_file:
      - cloudflare.your-tunnel.env
    restart: unless-stopped
```

To connect to other Docker services, you can add network configuration as documented in the generated file.

## System Service Integration

### System Service Generation

Built-in system service support for running tunnels as system services:

1. Click **Generate Service** above the Persistent Tunnels list
2. Pick a tunnel, enter the port and choose System Service
3. Tunnelfy writes two files:
   - `cloudflared-<tunnel-name>.service` - The systemd service configuration, opened in your editor
   - `cloudflared-<tunnel-name>.env` - Contains the secure tunnel token

### Using the Generated Files

1. Copy the service file to the systemd directory:

   ```bash
   sudo cp cloudflared-<tunnel-name>.service /etc/systemd/system/
   ```

2. Create the environment file directory and copy the env file:

   ```bash
   sudo mkdir -p /etc/cloudflared
   sudo cp cloudflared-<tunnel-name>.env /etc/cloudflared/
   ```

3. Set proper permissions:

   ```bash
   sudo chown root:root /etc/systemd/system/cloudflared-<tunnel-name>.service
   sudo chmod 644 /etc/systemd/system/cloudflared-<tunnel-name>.service
   sudo chown cloudflared:cloudflared /etc/cloudflared/cloudflared-<tunnel-name>.env
   sudo chmod 600 /etc/cloudflared/cloudflared-<tunnel-name>.env
   ```

4. Start the service:

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable cloudflared-<tunnel-name>
   sudo systemctl start cloudflared-<tunnel-name>
   ```

### System Service Features

- **Secure Configuration**

  - Service runs as dedicated cloudflared user
  - Environment file with restricted permissions
  - Systemd security hardening options enabled

- **Service Management**

  - Automatic service startup on boot
  - Automatic restart on failure
  - Standard systemd service controls
  - Proper logging to system journal

- **Security Hardening**
  - Protected system and home directories
  - Private /tmp directory
  - No new privileges escalation
  - Restricted service user permissions

### Example Configuration

The generated service file includes comprehensive security settings:

```ini
[Unit]
Description=Cloudflare Tunnel - <tunnel-name>
After=network.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=cloudflared
Group=cloudflared
Restart=always
RestartSec=1
EnvironmentFile=/etc/cloudflared/cloudflared-<tunnel-name>.env
ExecStart=/usr/local/bin/cloudflared tunnel --no-autoupdate --url http://localhost:<port> run

# Hardening options
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

## Extension Commands

Several commands are accessible via the Command Palette (Ctrl+Shift+P / Cmd+Shift+P):

### Profile Management

- `Tunnelfy: Create Profile` - Create a new Cloudflare profile with an API key
- `Tunnelfy: Set Active Profile` - Switch between Cloudflare profiles
- `Tunnelfy: Delete Profile` - Delete a Cloudflare profile

### Permanent Tunnel Management

- `Tunnelfy: Create Tunnel` - Create a new permanent tunnel
- `Tunnelfy: Refresh Tunnels` - Refresh the list of tunnels
- `Tunnelfy: Start Tunnel` - Start a tunnel
- `Tunnelfy: Stop Tunnel` - Stop a tunnel
- `Tunnelfy: Copy Token` - Copy the token of a tunnel
- `Tunnelfy: Delete Tunnel` - Delete a tunnel
- `Tunnelfy: Generate Docker Compose Service` - Generate Docker Compose files for running the tunnel in Docker

### Quick Tunnel Management

- `Tunnelfy: Create Quick Tunnel` - Create a new quick tunnel
- `Tunnelfy: Open Quick Tunnel in Browser` - Open a quick tunnel's address in your browser
- `Tunnelfy: Show Quick Tunnel QR Code` - Show a quick tunnel's address as a QR code
- `Tunnelfy: Stop Quick Tunnel` - Stop a quick tunnel

To copy the URL of a quick tunnel, click its row in the Quick Tunnels list or use the copy button on it.

### cloudflared

- `Tunnelfy: Check for cloudflared` - Check which `cloudflared` Tunnelfy uses, and download it or read how to install it if there is none

## Troubleshooting

### Common Issues

1. **Invalid API Key**

   - Make sure your API key has all the permissions listed in [Create a Profile](#3-create-a-profile)
   - Verify the API key is still active in your Cloudflare dashboard
   - Try creating a new API key if issues persist

2. **Profile Switching Issues**

   - Ensure the API key for the profile is still valid
   - Check your internet connection
   - Try deleting and recreating the profile if issues persist

3. **Tunnel Creation Fails**

   - Verify your API key has sufficient permissions
   - Check if you've reached your account's tunnel limit
   - Ensure you have a stable internet connection

4. **Connecting Tunnels to Domains/Subdomains**

   - Ensure you have a persistent tunnel created with any display name you choose.
   - Your list of domains/subdomains will not be presented until you run a tunnel.

5. **Quick Tunnel Issues**

   - Check that `cloudflared` was found: hover the cloud icon in the status bar
   - Check if the port is already in use
   - Look for rate limiting messages in the output
   - Ensure you have a stable internet connection

6. **Development Environment Issues**

   - Run `npm install` to ensure all dependencies are installed
   - Clear the VS Code extension development host: `rm -rf .vscode-test`
   - Check the extension logs in the Output panel
   - Verify cloudflared installation and permissions

7. **Persistent Tunnel Stops When VS Code is Closed**
   - This is expected behavior. Tunnels started from a VS Code window stop when that window closes or reloads.
   - To keep a tunnel running, click **Generate Service** in the Persistent Tunnels view, choose Docker Compose or System Service, and run the tunnel from the generated files.

## Security

- API keys are stored securely using VS Code's built-in secret storage
- Keys are never displayed after initial entry
- Each profile maintains its own isolated API key
- Tunnel tokens are fetched when needed; a generated `.env` file holds one in plain text, so keep it out of git

## Contributing

We welcome contributions! Here's how you can help:

1. **Fork the Repository**

   - Create a fork of the repository
   - Clone your fork locally

2. **Set Up Development Environment**

   ```bash
   # Install dependencies
   npm install
   npm install -g yo generator-code

   # Install recommended VS Code extensions
   code --install-extension dbaeumer.vscode-eslint
   code --install-extension esbenp.prettier-vscode
   ```

3. **Create a Feature Branch**

   ```bash
   git checkout -b feature/your-feature
   ```

4. **Make Your Changes**

   - Write code following our style guidelines
   - Add tests for new functionality
   - Update documentation as needed

5. **Test Your Changes**

   ```bash
   # Run the test suite
   npm test

   # Run ESLint
   npm run lint
   ```

6. **Create a Pull Request**
   - Push your changes to your fork
   - Create a pull request to our development branch
   - Follow the pull request template
   - Wait for review and address any feedback

For more detailed information about development, please see our [Development Guide](_DEV/DEVELOPMENT_README.md).

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

## Support

If you encounter any issues or have suggestions, please:

1. Check the [Troubleshooting](#troubleshooting) section
2. View the extension logs
3. Open an issue on GitHub
4. Email <info@tunnelfy.app> if all else fails (response time will be slow)

---

## Installing Cloudflare Tunnel CLI (`cloudflared`)

Cloudflare Tunnel CLI (`cloudflared`) allows you to securely control exposing local applications to the internet without opening firewall ports. It is an essential part of Tunnelfy functionality.

You need these steps only if you would rather install it yourself instead of letting [Tunnelfy download it](#2-install-cloudflare-tunnel-cli-cloudflared), or if there is no build for your system.

Tunnelfy starts only when you open one of its views or run one of its commands, not when VS Code starts, and it checks for `cloudflared` only when an action needs it. With the `tunnelfy.checkCloudflared` setting off, it looks only when a tunnel starts. Tunnels a window starts are stopped when that window closes or reloads. If VS Code crashes instead, any Tunnelfy tunnels it left running are picked up the next time the Tunnelfy view is opened or a Tunnelfy command runs.

### Linux Installation

#### Debian/Ubuntu-based distributions

```bash
sudo apt update && sudo apt install -y curl
curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o cloudflared
sudo chmod +x cloudflared
sudo mv cloudflared /usr/local/bin/
cloudflared --version
```

#### RHEL/Fedora-based distributions

```bash
sudo dnf install -y curl
curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o cloudflared
sudo chmod +x cloudflared
sudo mv cloudflared /usr/local/bin/
cloudflared --version
```

#### Arch Linux-based distributions

```bash
yay -S cloudflared-bin
cloudflared --version
```

### Windows Installation

#### Using the MSI Installer

1. Download the latest **Cloudflare Tunnel client** from:
   - [Cloudflare Tunnel Download](https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/)
2. Run the installer and follow the prompts.
3. Verify installation in **Command Prompt** or **PowerShell**:

```powershell
cloudflared --version
```

#### Using Chocolatey

```powershell
choco install cloudflared
cloudflared --version
```

#### Using Winget

```powershell
winget install Cloudflare.cloudflared
cloudflared --version
```

### macOS Installation (Homebrew)

```bash
brew install cloudflare/cloudflare/cloudflared
brew services start cloudflared
cloudflared --version
```
