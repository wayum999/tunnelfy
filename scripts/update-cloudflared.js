"use strict";
/**
 * The only writer of src/services/cloudflared/cloudflaredReleases.json, the list of the
 * cloudflared versions Tunnelfy releases have used. No checksum in it is typed by hand.
 *
 *   npm run cloudflared:update -- <version>
 *   npm run cloudflared:update -- --withdraw <version>
 *
 * The first form downloads every build of that release into a fresh temporary folder, compares each
 * one with what Cloudflare publishes about it, and writes the list only when all of them agree. For
 * a version that is already listed they must also be exactly what the list says.
 * Nothing it downloads is ever executed. The second marks a listed version as unsafe, so that
 * Tunnelfy never runs it; it downloads nothing. No entry is ever removed.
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

function assertVersion(version) {
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw new Error(`"${version}" is not a cloudflared version such as 2026.12.2`);
  }
}

/** Orders versions by their numbers, so that 2026.9.1 comes before 2026.11.0. */
function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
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
  // After the program come only the zeros that pad and end an archive, as the extension requires
  if (tar.subarray(512 + size).some((byte) => byte !== 0)) {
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

/** Throws unless a listed version still has exactly the date, the builds and the files in its entry. */
function assertAsListed(entry, { publishedAt, builds }) {
  const { version } = entry;
  if (publishedAt !== entry.publishedAt) {
    throw new Error(`${version}: publishedAt is ${publishedAt}, but ${entry.publishedAt} in the list`);
  }
  for (const system of new Set([...Object.keys(entry.builds), ...Object.keys(builds)])) {
    const listed = entry.builds[system];
    const now = builds[system];
    if (!listed || !now) {
      const file = (listed ?? now).asset;
      throw new Error(`${file}: ${version} ${listed ? "has" : "is listed with"} no build for ${system}`);
    }
    for (const field of ["asset", "size", "sha256", "programSha256"]) {
      if (now[field] !== listed[field]) {
        throw new Error(`${now.asset}: ${field} is ${now[field]}, but ${listed[field]} in the list for ${version}`);
      }
    }
  }
}

/** Checks every build of `version` and puts the version in front of the list. */
async function updateCloudflared({
  version,
  listPath = LIST_PATH,
  fetch: fetchFn = fetch,
  download = downloadFile,
  log = console.log,
}) {
  assertVersion(version);
  const list = readList(listPath);
  const listed = list.releases.find((entry) => entry.version === version);
  if (listed?.withdrawn) {
    throw new Error(`${version} is withdrawn and cannot be made current again`);
  }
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

  const checked = { version, publishedAt: release.published_at, builds };
  if (listed) {
    assertAsListed(listed, checked);
  }
  const others = list.releases.filter((entry) => entry.version !== version);
  list.releases = [checked, ...others];
  writeList(listPath, list);
  log(`cloudflared ${version} is now the current version.`);
}

/** Marks a listed version as unsafe and names the older ones that are still allowed. */
function withdrawCloudflared({ version, listPath = LIST_PATH, log = console.log }) {
  assertVersion(version);
  const list = readList(listPath);
  const position = list.releases.findIndex((entry) => entry.version === version);
  if (position < 0) {
    throw new Error(`${version} is not in the list`);
  }
  if (position === 0) {
    throw new Error(`${version} is the current version: move to a newer one first`);
  }
  list.releases[position].withdrawn = true;
  writeList(listPath, list);

  log(`cloudflared ${version} is now withdrawn.`);
  const older = list.releases
    .filter((entry) => !entry.withdrawn && compareVersions(entry.version, version) < 0)
    .map((entry) => entry.version);
  log(
    older.length === 0
      ? "No older listed version is still allowed."
      : `Older versions that are still allowed: ${older.join(", ")}. Withdraw each one that has the flaw.`,
  );
}

async function main(args, options = {}) {
  if (args.length === 2 && args[0] === "--withdraw") {
    withdrawCloudflared({ ...options, version: args[1] });
  } else if (args.length === 1 && !args[0].startsWith("-")) {
    await updateCloudflared({ ...options, version: args[0] });
  } else {
    throw new Error("Usage: npm run cloudflared:update -- <version> | --withdraw <version>");
  }
}

module.exports = { BUILDS, updateCloudflared, withdrawCloudflared, main };

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`${error.message}\nThe list was not changed.`);
    process.exitCode = 1;
  });
}
