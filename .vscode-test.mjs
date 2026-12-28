import { defineConfig } from '@vscode/test-cli';

/**
 * Configuration for VSCode test runner
 */
export default defineConfig({
	files: 'out/test/**/*.test.js',
	// VS Code 1.110 renamed the program file on macOS, and the pinned @vscode/test-electron
	// still looks for the old name. Remove this when @vscode/test-electron is updated.
	version: process.platform === "darwin" ? "1.101.2" : undefined,
	launchArgs: [
		"--disable-workspace-trust",
		"--force-disable-user-env",
		"--user-data-dir=/tmp/tf"
	]
});
