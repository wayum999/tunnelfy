"use strict";
/**
 * The only writer of src/services/cloudflared/cloudflaredReleases.json, the list of the
 * cloudflared versions Tunnelfy releases have used. No checksum in it is typed by hand.
 *
 *   npm run cloudflared:update -- <version>
 *
 * The command downloads every build of that release into a fresh temporary folder, compares each
 * one with what Cloudflare publishes about it, and writes the list only when all of them agree.
 * Nothing it downloads is ever executed.
 */
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const zlib = require("zlib");

const LIST_PATH = path.join(__dirname, "..", "src", "services", "cloudflared", "cloudflaredReleases.json");
const RELEASE_API = "https://api.github.com/repos/cloudflare/cloudflared/releases/tags/";
const DOWNLOAD_BASE = "https://github.com/cloudflare/cloudflared/releases/download/";
const VERSION_PATTERN = /^\d{4}\.\d{1,2}\.\d+$/;

/** `<platform>-<arch>` of the extension host, and the release file for it. */
const BUILDS = {
  "linux-x64": "cloudflared-linux-amd64",
  "linux-ia32": "cloudflared-linux-386",
  "linux-arm": "cloudflared-linux-armhf",
  "linux-arm64": "cloudflared-linux-arm64",
  "darwin-x64": "cloudflared-darwin-amd64.tgz",
  "darwin-arm64": "cloudflared-darwin-arm64.tgz",
  "win32-x64": "cloudflared-windows-amd64.exe",
  "win32-ia32": "cloudflared-windows-386.exe",
};

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** The `<file>: <sha256>` lines of the release notes. */
function checksumsInNotes(notes) {
  const checksums = new Map();
  for (const line of String(notes ?? "").split("\n")) {
    const match = line.match(/^\s*(\S+):\s*([0-9a-fA-F]{64})\s*$/);
    if (!match) {
      continue;
    }
    const [, file, checksum] = match;
    const value = checksum.toLowerCase();
    if (checksums.has(file) && checksums.get(file) !== value) {
      throw new Error(`${file}: the release notes give two different checksums`);
    }
    checksums.set(file, value);
  }
  return checksums;
}

/** The program in a macOS archive, which holds one regular ustar entry named `cloudflared`. */
function programInArchive(archive, file) {
  const tar = zlib.gunzipSync(archive);
  const header = tar.subarray(0, 512);
  const name = header.toString("utf8", 0, 100).replace(/\0[\s\S]*$/, "");
  const prefix = header.toString("utf8", 345, 500).replace(/\0[\s\S]*$/, "");
  const type = header.toString("latin1", 156, 157);
  const size = parseInt(header.toString("latin1", 124, 136).replace(/\0[\s\S]*$/, ""), 8);
  if (
    header.length < 512 ||
    header.toString("latin1", 257, 262) !== "ustar" ||
    name !== "cloudflared" ||
    prefix !== "" ||
    (type !== "0" && type !== "\0") ||
    !(size > 0) ||
    512 + size > tar.length
  ) {
    throw new Error(`${file}: the archive does not hold a program named cloudflared`);
  }
  const next = 512 + Math.ceil(size / 512) * 512;
  if (tar.subarray(next, next + 512).some((byte) => byte !== 0)) {
    throw new Error(`${file}: the archive holds more than the program`);
  }
  return tar.subarray(512, 512 + size);
}

async function downloadFile(url, destination) {
  const response = await fetch(url, { headers: { "User-Agent": "cloudflared-update" } });
  if (!response.ok || !response.body) {
    throw new Error(`the server answered ${response.status}`);
  }
  if (!response.url.startsWith("https://")) {
    throw new Error("redirected to an address that is not HTTPS");
  }
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destination, { flags: "wx" }));
}

function readList(listPath) {
  let text;
  try {
    text = fs.readFileSync(listPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return { releases: [] };
    }
    throw error;
  }
  const list = JSON.parse(text);
  if (!list || !Array.isArray(list.releases)) {
    throw new Error(`${path.basename(listPath)} holds no list of releases`);
  }
  return list;
}

function writeList(listPath, list) {
  fs.writeFileSync(listPath, `${JSON.stringify(list, null, 2)}\n`);
}

/** An anonymous read of one release. */
async function readRelease(version, fetchFn) {
  const response = await fetchFn(`${RELEASE_API}${version}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "cloudflared-update" },
  });
  if (!response.ok) {
    throw new Error(`Release ${version}: GitHub answered ${response.status}`);
  }
  const release = await response.json();
  if (release.tag_name !== version || !Array.isArray(release.assets)) {
    throw new Error(`Release ${version}: GitHub's answer does not describe that release`);
  }
  if (typeof release.published_at !== "string" || Number.isNaN(Date.parse(release.published_at))) {
    throw new Error(`Release ${version}: it has no publication date`);
  }
  return release;
}

async function checkBuild({ version, file, release, notes, folder, download }) {
  const asset = release.assets.find((candidate) => candidate.name === file);
  if (!asset) {
    throw new Error(`${file}: the release has no such file`);
  }
  const digest = String(asset.digest ?? "").match(/^sha256:([0-9a-f]{64})$/i);
  if (!digest) {
    throw new Error(`${file}: GitHub gives no SHA-256 digest for it`);
  }
  if (!notes.has(file)) {
    throw new Error(`${file}: the release notes give no checksum for it`);
  }

  const target = path.join(folder, file);
  try {
    await download(`${DOWNLOAD_BASE}${version}/${file}`, target);
  } catch (error) {
    throw new Error(`${file}: the download failed: ${error.message}`);
  }
  const bytes = fs.readFileSync(target);
  const checksum = sha256(bytes);
  if (checksum !== digest[1].toLowerCase()) {
    throw new Error(`${file}: the download does not match GitHub's digest`);
  }
  // For macOS the release notes give the checksum of the program inside the archive
  const programSha256 = file.endsWith(".tgz") ? sha256(programInArchive(bytes, file)) : checksum;
  if (programSha256 !== notes.get(file)) {
    throw new Error(`${file}: the checksum in the release notes is different`);
  }
  return { asset: file, size: bytes.length, sha256: checksum, programSha256 };
}

/** Checks every build of `version` and puts the version in front of the list. */
async function updateCloudflared({
  version,
  listPath = LIST_PATH,
  fetch: fetchFn = fetch,
  download = downloadFile,
  log = console.log,
}) {
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw new Error(`"${version}" is not a cloudflared version such as 2026.12.2`);
  }
  const list = readList(listPath);
  const release = await readRelease(version, fetchFn);
  const notes = checksumsInNotes(release.body);

  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "cloudflared-update-"));
  const builds = {};
  try {
    for (const [system, file] of Object.entries(BUILDS)) {
      log(`Checking ${file}`);
      builds[system] = await checkBuild({ version, file, release, notes, folder, download });
    }
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }

  list.releases = [{ version, publishedAt: release.published_at, builds }, ...list.releases];
  writeList(listPath, list);
  log(`cloudflared ${version} is now the current version.`);
}

async function main(args) {
  if (args.length !== 1) {
    throw new Error("Usage: npm run cloudflared:update -- <version>");
  }
  await updateCloudflared({ version: args[0] });
}

module.exports = { BUILDS, updateCloudflared };

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`${error.message}\nThe list was not changed.`);
    process.exitCode = 1;
  });
}
