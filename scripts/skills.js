import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { br0wserHome } from "./sessions.js";

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BUNDLED_SKILL_ROOT = path.join(PACKAGE_ROOT, "skills", "br0wser");
export const SKILL_TARGETS = ["agents", "claude", "codex"];
// Marks a copy br0wser installed, with the version it came from
const VERSION_FILE = ".br0wser-version";

export const packageVersion = () => JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version;

const getClaudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
const getCodexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

const resolveSkillPaths = () => ({
  sharedSkill: path.join(os.homedir(), ".agents", "skills", "br0wser"),
  claudeSkill: path.join(getClaudeHome(), "skills", "br0wser"),
  legacyCodexSkill: path.join(getCodexHome(), "skills", "br0wser"),
});

export const formatSkillTargets = () => {
  const { sharedSkill, claudeSkill, legacyCodexSkill } = resolveSkillPaths();
  return [
    "Skill install targets (pick one):",
    `  agents  Claude Code and Codex. Installs ${sharedSkill} and links ${claudeSkill} to it`,
    `  claude  Claude Code only. Installs ${claudeSkill}`,
    `  codex   Codex only. Installs ${sharedSkill}`,
    `  Each target removes br0wser from the skill folders it doesn't use, including ${legacyCodexSkill}`,
  ];
};

const copyTree = (sourceRoot, targetRoot) => {
  fs.mkdirSync(targetRoot, { recursive: true });
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
    const sourcePath = path.join(sourceRoot, entry.name);
    const targetPath = path.join(targetRoot, entry.name);
    if (entry.isDirectory()) copyTree(sourcePath, targetPath);
    else fs.copyFileSync(sourcePath, targetPath);
  }
};

// Swap in a full copy so an agent reading the skill never sees a half-copied folder
const replaceSkill = (target) => {
  const suffix = `${process.pid}-${Date.now()}`;
  const temp = `${target}.tmp-${suffix}`;
  copyTree(BUNDLED_SKILL_ROOT, temp);
  fs.writeFileSync(path.join(temp, VERSION_FILE), `${packageVersion()}\n`);
  const old = `${target}.old-${suffix}`;
  const hadCopy = Boolean(fs.lstatSync(target, { throwIfNoEntry: false }));
  if (hadCopy) fs.renameSync(target, old);
  fs.renameSync(temp, target);
  if (hadCopy) fs.rmSync(old, { recursive: true, force: true });
};

const removeSkill = (skillPath) => {
  if (!fs.lstatSync(skillPath, { throwIfNoEntry: false })) return;
  fs.rmSync(skillPath, { recursive: true, force: true });
  console.log(`removed-skill=${skillPath}`);
};

export const installSkills = (target) => {
  if (!fs.existsSync(BUNDLED_SKILL_ROOT)) throw new Error(`Bundled skill files were not found at ${BUNDLED_SKILL_ROOT}`);
  const claudeHome = getClaudeHome();
  if (target === "claude" && !fs.existsSync(claudeHome)) {
    throw new Error(`Claude Code home not found at ${claudeHome}. Set up Claude Code or set CLAUDE_CONFIG_DIR, then run this again.`);
  }

  const { sharedSkill, claudeSkill, legacyCodexSkill } = resolveSkillPaths();
  const installedSkill = target === "claude" ? claudeSkill : sharedSkill;
  console.log(`target=${target}`);

  // Remove before installing so a skills folder linked to another one can't delete the new copy
  removeSkill(legacyCodexSkill);
  if (target === "claude") removeSkill(sharedSkill);
  if (target === "codex") removeSkill(claudeSkill);
  if (target === "agents") fs.rmSync(claudeSkill, { recursive: true, force: true });

  fs.rmSync(installedSkill, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(installedSkill), { recursive: true });
  replaceSkill(installedSkill);
  console.log(`installed-skill=${installedSkill}`);

  if (target === "agents") {
    if (fs.existsSync(claudeSkill)) {
      console.log(`claude-skill=${claudeSkill} already reads the shared copy through a linked skills folder`);
    } else if (fs.existsSync(claudeHome)) {
      fs.mkdirSync(path.dirname(claudeSkill), { recursive: true });
      fs.symlinkSync(sharedSkill, claudeSkill, "dir");
      console.log(`linked-skill=${claudeSkill} -> ${sharedSkill}`);
    } else {
      console.log(`skipped-claude-link=Claude Code home not found at ${claudeHome}. Set up Claude Code, then run this again to link the skill`);
    }
  }

  console.log(`skill-md=${path.join(installedSkill, "SKILL.md")}`);
  console.log(`references=${path.join(installedSkill, "references")}`);
};

const compareVersions = (left, right) => {
  const parse = (version) => version.split("-")[0].split(".").map(Number);
  const [a, b] = [parse(left), parse(right)];
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) - (b[index] || 0);
  }
  return 0;
};

// Refresh copies br0wser installed that are behind this version. The lock keeps parallel agents from copying at once
export const refreshInstalledSkills = () => {
  const version = packageVersion();
  const { sharedSkill, claudeSkill } = resolveSkillPaths();
  const stale = [sharedSkill, claudeSkill].filter((target) => {
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return false;
    try {
      return compareVersions(fs.readFileSync(path.join(target, VERSION_FILE), "utf8").trim(), version) < 0;
    } catch {
      return false;
    }
  });
  if (stale.length === 0) return;

  fs.mkdirSync(br0wserHome(), { recursive: true, mode: 0o700 });
  const lockPath = path.join(br0wserHome(), "skill-refresh.lock");
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
  } catch {
    // A lock this old belongs to a copy that died partway, so the next run can take over
    const age = Date.now() - (fs.statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (age > 60000) fs.rmSync(lockPath, { force: true });
    return;
  }
  try {
    for (const target of stale) {
      replaceSkill(target);
      console.error(`br0wser updated its skill at ${target} to ${version}`);
    }
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
};
