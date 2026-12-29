"use strict";
/**
 * Stops a release that would ship a cloudflared close to the end of support: Cloudflare supports
 * a release for one year. Fails when the current version in the list was published more than nine
 * months ago. It reads the list only and makes no request.
 *
 *   npm run cloudflared:age
 */
const fs = require("fs");
const path = require("path");

const LIST_PATH = path.join(__dirname, "..", "src", "services", "cloudflared", "cloudflaredReleases.json");
const MAX_AGE_MONTHS = 9;

/** `date` plus whole months, held to the last day of the month where that day does not exist. */
function addMonths(date, months) {
  const result = new Date(date.getTime());
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return result;
}

/** Throws when the current version is too old, or when its age cannot be told. */
function checkCloudflaredAge({ listPath = LIST_PATH, now = new Date() } = {}) {
  const current = JSON.parse(fs.readFileSync(listPath, "utf8")).releases?.[0];
  const published = new Date(current?.publishedAt ?? NaN);
  if (Number.isNaN(published.getTime())) {
    throw new Error("The current cloudflared version has no publication date");
  }
  if (now > addMonths(published, MAX_AGE_MONTHS)) {
    throw new Error(
      `cloudflared ${current.version} was published on ${current.publishedAt.slice(0, 10)}, ` +
        `more than ${MAX_AGE_MONTHS} months ago. Move to a newer tested version with: ` +
        "npm run cloudflared:update -- <version>",
    );
  }
  return current.version;
}

/** Returns the exit status of the command. */
function main({ log = console.log, error = console.error, ...options } = {}) {
  try {
    log(`cloudflared ${checkCloudflaredAge(options)} is recent enough to release.`);
    return 0;
  } catch (failure) {
    error(failure.message);
    return 1;
  }
}

module.exports = { checkCloudflaredAge, main };

if (require.main === module) {
  process.exitCode = main();
}
