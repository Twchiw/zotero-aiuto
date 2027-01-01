import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(file, "utf8");
const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));
const version = pkg.version;
const tag = "v" + version;
const repo = process.env.GITHUB_REPOSITORY;
const dryRun = process.argv.includes("--dry-run");
const versionPattern = /^\d{2}\.\d{4}\.[1-9]\d*$/;
const build = ".scaffold/build";
const xpi = pkg.config.addonRef + ".xpi";
const manifests = ["update.json", "update-beta.json"];

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function digest(name, algorithm = "sha256") {
  const bytes = readFileSync(build + "/" + name);
  return algorithm + ":" + createHash(algorithm).update(bytes).digest("hex");
}

function gh(...args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

function validate() {
  check(
    repo && process.env.GITHUB_REF === "refs/tags/" + tag,
    "Expected a matching GitHub tag",
  );
  check(versionPattern.test(version), "Expected YY.MMDD.R");
  const date = new Date(
    Date.UTC(
      2000 + Number(version.slice(0, 2)),
      Number(version.slice(3, 5)) - 1,
      Number(version.slice(5, 7)),
    ),
  );
  check(
    date.toISOString().slice(2, 10).replaceAll("-", "") ===
      version.slice(0, 7).replace(".", ""),
    "Invalid release date",
  );
  check(
    lock.version === version &&
      lock.packages[""].version === version &&
      read("CITATION.cff")
        .split("\n")
        .includes('version: "' + version + '"'),
    "Version files disagree",
  );
  check(
    JSON.parse(read(build + "/addon/manifest.json")).version === version,
    "Built manifest version mismatch",
  );
  const url =
    "https://github.com/" + repo + "/releases/download/" + tag + "/" + xpi;
  const hash = digest(xpi, "sha512");
  for (const name of manifests) {
    const update = JSON.parse(read(build + "/" + name)).addons[
      pkg.config.addonID
    ].updates[0];
    check(
      update.version === version &&
        update.update_link === url &&
        update.update_hash === hash,
      "Invalid " + name,
    );
  }
}

function release(name) {
  return JSON.parse(gh("api", "repos/" + repo + "/releases/tags/" + name));
}

function upload(name, file) {
  gh("release", "upload", name, build + "/" + file);
  check(
    release(name).assets.some(
      (asset) => asset.name === file && asset.digest === digest(file),
    ),
    "Upload verification failed: " + file,
  );
}

function publish() {
  const releases = JSON.parse(
    gh(
      "api",
      "--paginate",
      "--slurp",
      "repos/" + repo + "/releases?per_page=100",
    ),
  ).flat();
  const newer = releases.some((item) => {
    const other = item.tag_name.slice(1);
    if (
      item.draft ||
      !item.tag_name.startsWith("v") ||
      !versionPattern.test(other)
    )
      return false;
    return (
      other.slice(0, 7) > version.slice(0, 7) ||
      (other.slice(0, 7) === version.slice(0, 7) &&
        Number(other.slice(8)) > Number(version.slice(8)))
    );
  });
  check(!newer, "A newer release already exists");
  const existing = releases.find((item) => item.tag_name === tag);
  const updater = releases.find((item) => item.tag_name === "release");
  check(!existing?.draft && !updater?.draft, "Unexpected draft release");
  if (!existing)
    gh(
      "release",
      "create",
      tag,
      "--verify-tag",
      "--title",
      tag,
      "--generate-notes",
    );
  const asset = existing?.assets.find((item) => item.name === xpi);
  if (asset)
    check(asset.digest === digest(xpi), "Existing XPI differs from build");
  else upload(tag, xpi);
  if (!updater)
    gh(
      "release",
      "create",
      "release",
      "--title",
      "Zotero updates",
      "--notes",
      "Zotero update manifests",
      "--latest=false",
    );

  for (const name of manifests) {
    const previous = updater?.assets.find((item) => item.name === name);
    if (previous?.digest === digest(name)) continue;
    if (previous) {
      const backup = name.replace(".json", "-" + previous.id + ".json");
      gh(
        "api",
        "-X",
        "PATCH",
        "repos/" + repo + "/releases/assets/" + previous.id,
        "-f",
        "name=" + backup,
      );
    }
    upload("release", name);
  }
  gh(
    "release",
    "edit",
    "release",
    "--notes",
    "Stable and beta update manifests for " + tag,
  );
}

validate();
if (!dryRun) publish();
console.log((dryRun ? "Validated " : "Published ") + tag);
