import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const outRoot = join(root, "artifacts");
const bundleName = `tesla-fleet-plugin-${pkg.version}`;
const bundleDir = join(outRoot, bundleName);
const archive = join(outRoot, `${bundleName}.tgz`);

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed`);
  }
}

rmSync(bundleDir, { recursive: true, force: true });
mkdirSync(bundleDir, { recursive: true });

run(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"]);

const copies = [
  "dist",
  "plugin.json",
  "mcp.json",
  "server.json",
  "skills",
  "scripts/start-stdio.mjs",
  "bin/tesla-fleet-mcp",
  "package.json",
  "package-lock.json",
  "README.md",
  "LICENSE",
  "SECURITY.md",
  "CHANGELOG.md",
  "docs",
];

for (const relative of copies) {
  const source = join(root, relative);
  if (!existsSync(source)) {
    throw new Error(`missing ${relative} for plugin bundle`);
  }
  const destination = join(bundleDir, relative);
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, { recursive: true });
}

run(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--omit=dev", "--ignore-scripts"], bundleDir);

if (!existsSync(join(bundleDir, "dist", "cli.js"))) {
  throw new Error("plugin bundle is missing prebuilt dist/cli.js");
}

rmSync(archive, { force: true });
run("tar", ["-czf", archive, "-C", outRoot, bundleName]);
const checksum = spawnSync("sha256sum", [archive], { encoding: "utf8" });
if (checksum.status === 0 && checksum.stdout) {
  writeFileSync(join(outRoot, `${bundleName}.sha256`), checksum.stdout);
}

process.stdout.write(`Wrote ${archive}\n`);
