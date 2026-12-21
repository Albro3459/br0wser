import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkArgs } from "../scripts/agent-browser.js";
import { packageRoot } from "./helpers.js";

const skillRoot = path.join(packageRoot, "skills", "br0wser");
const markdownFiles = (directory) => fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const file = path.join(directory, entry.name);
  if (entry.isDirectory()) return markdownFiles(file);
  return entry.name.endsWith(".md") ? [file] : [];
});
const docs = [...markdownFiles(skillRoot), path.join(packageRoot, "README.md")];

test("agent-browser's docs in the skill match the pinned version", () => {
  const result = spawnSync(process.execPath, [path.join(packageRoot, "tools", "sync-agent-browser-docs.js"), "--check"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("every documented command passes the passthrough's checks", () => {
  const command = /br0wser <?[a-z0-9_-]+>?(?:\s|")?\s*--\s+(.+)/;
  let checked = 0;
  for (const file of docs) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const match = line.match(command);
      if (!match) continue;
      const args = match[1].replace(/\s+#.*$/, "").replace(/`.*$/, "").match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      assert.doesNotThrow(() => checkArgs(args.map((arg) => arg.replace(/^["']|["']$/g, ""))), `${path.relative(packageRoot, file)}: ${line}`);
      checked += 1;
    }
  }
  assert.ok(checked > 100, `Only ${checked} commands found`);
});

test("docs never tell agents to run agent-browser directly", () => {
  for (const file of docs) {
    let inCode = false;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (/^\s*```/.test(line)) inCode = !inCode;
      const direct = inCode ? /(^|[\s|;&($])(npx )?agent-browser [a-z-]/.test(line) : /`(npx )?agent-browser [a-z-]/.test(line);
      assert.ok(!direct, `${path.relative(packageRoot, file)}: ${line}`);
    }
  }
});

test("every link between docs points to a file that exists", () => {
  for (const file of docs) {
    for (const [, target] of fs.readFileSync(file, "utf8").matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/.test(target)) continue;
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), target)), `${path.relative(packageRoot, file)} links to ${target}`);
    }
  }
});
