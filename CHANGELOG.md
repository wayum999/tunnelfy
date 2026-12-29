# Change Log

All notable changes to the "tunnelfy" extension will be documented in this file.

## [0.4.1] - 2026-12-29

- FIXED: The "Tunnel started" message and the Stop Tunnel list now show `[redacted]` in place of the user name and password of a local address.
- FIXED: The password of a local address is no longer saved in the tunnel's config file or in VS Code's storage. What earlier versions saved there is removed when Tunnelfy starts. The tunnel is still given the address as you typed it.
- FIXED: The address boxes now refuse more addresses whose password cannot be recognised, such as one with `/`, `?`, `#` or `\` in the password. Write these percent-encoded (`%2F`, `%3F`, `%23`, `%5C`). An `@` after the host and port is now accepted only directly after a `/`, as in `/@vite/client`. A password that ends in `/` may still not be recognised, and writing that `/` as `%2F` avoids it.
- FIXED: A password with a tab or a non-breaking space in it is now also removed where `cloudflared` writes that character as an escape in the tunnel's log.
- FIXED: A copied tunnel token no longer stays on the clipboard when you close or reload the window within 30 seconds of Copy Token. On macOS and Windows a local window clears it as it closes. On Linux, in remote windows and after a crash, it is cleared if you open Tunnelfy again within 10 minutes of the copy. That check, on every system, also clears a tunnel token copied from elsewhere in that time.

## [0.4.0] - 2026-12-29

- NEW: A walkthrough, "Get started with Tunnelfy", goes from a quick tunnel, which needs no Cloudflare account, to a profile, a permanent tunnel and service files. Open it with the "Get started" link in the empty Profiles or Quick Tunnels view, or with "Welcome: Open Walkthrough" in the Command Palette.
- NEW: When you create a quick tunnel, Tunnelfy suggests the ports that local servers listen on. You can still type any port or address.
- NEW: Open a quick tunnel in your browser, or show it as a QR code for your phone, from the message, the tunnel's row or the Command Palette.
- UPDATED: Three messages now say what to do next: no quick tunnel to open or show as a QR code, no active profile, and no tunnel to generate a service for.
- UPDATED: The README and the walkthrough now name `Zone: Zone: Read`, which Cloudflare lists as the permission for reading your domains; a token that already works with Start Tunnel needs no change.
- UPDATED: A quick tunnel's address is now copied to your clipboard when the tunnel is connected, replacing what was there. A tunnel token that Tunnelfy copied and has not cleared yet is not overwritten.
- UPDATED: The message that a quick tunnel is running now comes when it is connected, not as soon as it has an address. After 30 seconds without a connection it says that the address may not work yet.
- FIXED: A typed address such as `127.0.0.1:8080` now serves port 8080. Before, only the digits at the start of it were read. A host and port without `http://` get it added, and other text that is not a port or an address is now refused, for quick and permanent tunnels.
- FIXED: Tunnelfy now starts and keeps writing to the Output panel when its own log file, `extension.log`, or the folder of that file cannot be created or opened.

## [0.3.0] - 2026-12-29

- NEW: If you do not have `cloudflared`, Tunnelfy offers to download it. It gets one tested version from Cloudflare's release page on GitHub, checks it against a checksum built into the extension, and keeps it in Tunnelfy's own storage. A `cloudflared` you installed is still used first, and installing it yourself still works.
- NEW: When a Tunnelfy update brings a newer tested version, the downloaded copy is replaced without asking, with a message.
- UPDATED: The command "Show cloudflared Install Instructions" is now "Check for cloudflared", and it can also download `cloudflared`.
- UPDATED: A `cloudflared` placed by hand in the `bin` folder of Tunnelfy's storage is no longer used. Put it on your `PATH` instead.
- UPDATED: The message about a missing `cloudflared` no longer has "Do not remind me". The `tunnelfy.checkCloudflared` setting still turns the early check off.
- FIXED: When a quick tunnel cannot reach Cloudflare, you now get the message that the connection failed. Before, Tunnelfy could announce a running tunnel at `https://api.trycloudflare.com`, which is Cloudflare's own address.
- FIXED: A quick tunnel that fails to start now shows one error message. Before, you could get no message after typing a URL, or two after typing a port number.
- FIXED: Error messages now say why something failed, or what to try. Before, you saw only a headline such as "An error occurred". A reason that may hold a key or token is left out.
- FIXED: When the connection to Cloudflare hangs, a quick tunnel now says that it could not connect, not just that an error occurred.
- FIXED: When a request fails, an API key or tunnel token that the error quotes is no longer written to the Output panel or the log file.
- FIXED: Pressing Cancel while copying a token or generating a service file no longer shows an error.
- FIXED: A password in a tunnel's local address is no longer written to the tunnel's log file, the Output panel or `extension.log`. Log files from earlier versions are not changed.

## [0.2.6] - 2026-12-28

- FIXED: Tunnels on Mac and Linux no longer drop when cloudflared updates itself. On Mac and Linux, a cloudflared you installed by hand no longer updates itself while Tunnelfy runs it, so update it yourself.

## [0.2.5] - 2026-12-28

- UPDATED: The store listing is now called "Tunnelfy for Cloudflare Tunnel". Inside VS Code it is still Tunnelfy, and installed copies update as usual.
- UPDATED: New icon in the store and in the activity bar.
- FIXED: The generated Docker Compose file now reaches your machine on Docker Engine for Linux. Your local server must listen on 0.0.0.0 or the Docker bridge address, not only 127.0.0.1. Generate the file again if you made it with an earlier version.
- FIXED: The Copy Token messages now say the window must stay open for the token to be cleared from the clipboard.
- FIXED: The README now gives the right command names and button steps, has one Docker example, and says that Tunnelfy is independent of Cloudflare.

## [0.2.4] - 2026-12-28

- UPDATED: Added the https://tunnelfy.app website link, and corrected the contact address to info@tunnelfy.app and the README's notes on security and on closing VS Code.

## [0.2.3] - 2026-09-30

- FIXED: Tunnel names containing a period (e.g. app.example.com) are accepted again.

## [0.2.2] - 2026-09-28

- FIXED: A tunnel left running by a crashed window is no longer dropped untracked, and only one window takes it over.
- FIXED: Stop now also stops a process picked up while stopping, or reports truthfully that it is still running.
- FIXED: A failed window-identity check is retried instead of being remembered for the whole session.

## [0.2.1] - 2026-09-26

- UPDATED: Cloudflare lists (tunnels, zones, DNS records) now load every page, not just the first.
- UPDATED: Deleted tunnels are filtered out by Cloudflare itself.
- UPDATED: Cloudflare API requests time out after 15 seconds.
- FIXED: A failed or malformed list now shows an error in the tree instead of an empty list.
- UPDATED: Tunnelfy now starts when one of its views is opened or one of its commands runs, not when VS Code starts. Closes #11.
- UPDATED: `cloudflared` is checked for only when an action needs it, and the `tunnelfy.checkCloudflared` setting turns the check off.
- NOTE: If VS Code crashes, the Tunnelfy tunnels it left running are picked up the next time the Tunnelfy view is opened or a Tunnelfy command runs, no longer at startup.
- FIXED: Views, timers and listeners are disposed when the extension shuts down, and a group expanded later lists tunnels afresh.

## [0.2.0]

- SECURITY: Tunnel tokens are no longer stored on disk or passed to `cloudflared` on the command line.
- SECURITY: Generated service and environment files are created with mode 0600 (owner read/write only).
- SECURITY: Tunnel configuration is no longer written to the log.
- UPDATED: Tunnels the extension starts are tracked per window and are stopped when that window closes or reloads. Closes #12.
- UPDATED: Stop is offered only for tunnels this window started.
- FIXED: Docker Compose and system service generation now use the correct tunnel id.
- UPDATED: Continuous integration added.
- UPDATED: The packaged extension is a production build that contains only its runtime files.

## [0.0.91]
- FIXED: Cloudflared check on Linux not working

## [0.0.9]

- ADDED: Configuration option `tunnelfy.checkCloudflared` to control cloudflared installation checks on startup.
- IMPROVED: Users can now disable cloudflared startup checks if they have cloudflared installed in a custom location.
- UPDATED: Status bar indicator shows appropriate message when cloudflared check is disabled.
- UPDATED: Simplified cloudflared detection logic for better user experience.

## [0.0.8]

- UPDATED: Testing and test coverage.
- UPDATED: Changlog adjustment.

## [0.0.7]

- UPDATED: Testing and test coverage.

## [0.0.6]

- FIXED: Small bugs

## [0.0.5]

- FIXED: Gracefully handle the case where no profile is set.
- UPDATED: README, CODE_OF_CONDUCT.md, CONTRIBUTING.md, ISSUE_TEMPLATE.md, and SECURITY.md.

## [0.0.4]

- UPDATED: Testing and test coverage.
- ADDED: Confirmation before stopping a tunnel.
- UPDAED: Centralized alert message system and cleanup.
- UPDATED: Make scripts more modular for maintanability.
- ADDED: Docker Compose file generation for tunnels.
- ADDED: System service file generation for tunnels.
- UPDATED: DNS listing to not show TXT records.
- ADDED: Status indicator for cloudflared installation.
- ADDED: Option for remote of locally managed tunnels.
- UPDATED: List view to show local and remote tunnels separately.

## [0.0.3]

Major update to how the extension functions, using the Cloudflare API to handle interaction with account data and tunnel management.

- UPDATED: Continued work on testing suite.
- UPDATED: README Changelog linkage to the CHANGELOG.md file.
- FIXED: Multiple bugs with the extension and tunnel management.
- ADDED: Cloudflare API key storage and management.
- ADDED: Cloudflared API functionality.
- UPDATED: Modularized codebase for better readability and maintainability.

## [0.0.2]

- FIXED: Bug where stopping a tunnel would not work. Changed method to killing the process instead of using tunnel cleanup.
- UPDATED: README with troubleshooting and more information regarding persistent tunnels not respecting the URL and port you provide due to the tunnel being set up through the online dashboard.
- UPDATED: Extension description to more accurately describe the purpose of the extension.

## [0.0.1]

- Initial release