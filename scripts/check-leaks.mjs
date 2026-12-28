#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const VIN_RE = /\b(?:5YJ|7SA|LRW|XP7)[A-HJ-NPR-Z0-9]{14}\b/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const HOME_RE = /\/home\/(?:box|pi)\b/g;
const TOKEN_RE = /\b(?:ya29\.[A-Za-z0-9._-]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9._-]{10,})\b/g;
const ALLOWED_EMAIL_DOMAINS = new Set(["example.com", "example.test", "localhost"]);

const files = execFileSync("git", ["ls-files", "-z"], { cwd: root })
  .toString("utf8")
  .split("\0")
  .filter(Boolean);

const findings = [];

for (const relative of files) {
  if (relative === "package-lock.json" || relative.startsWith("schemas/")) {
    continue;
  }
  let text;
  try {
    text = readFileSync(join(root, relative), "utf8");
  } catch {
    continue;
  }
  for (const match of text.matchAll(VIN_RE)) {
    const vin = match[0].toUpperCase();
    if (!isDummyVin(vin)) {
      findings.push(`${relative}: Tesla VIN ${vin}`);
    }
  }
  for (const match of text.matchAll(EMAIL_RE)) {
    const email = match[0];
    const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
    if (!ALLOWED_EMAIL_DOMAINS.has(domain) && !domain.endsWith(".example.com")) {
      findings.push(`${relative}: email ${email}`);
    }
  }
  for (const match of text.matchAll(HOME_RE)) {
    findings.push(`${relative}: personal path ${match[0]}`);
  }
  for (const match of text.matchAll(TOKEN_RE)) {
    findings.push(`${relative}: token-like secret`);
    void match;
  }
}

if (findings.length > 0) {
  console.error("Leak check failed:");
  for (const finding of findings) {
    console.error(`- ${finding}`);
  }
  process.exit(1);
}

console.log(`Leak check passed (${files.length} tracked files).`);

function isDummyVin(vin) {
  return vin.includes("00000") || vin.endsWith("000001") || vin.endsWith("000002");
}
