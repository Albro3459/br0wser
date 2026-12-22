#!/usr/bin/env node
// Copies agent-browser's docs into br0wser's skill with commands rewritten for br0wser. Run after bumping agent-browser
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const agentBrowserRoot = path.dirname(require.resolve("agent-browser/package.json"));
const source = path.join(agentBrowserRoot, "skill-data", "core");
const outputDirectory = path.join(packageRoot, "skills", "br0wser", "references", "agent-browser");
const version = JSON.parse(fs.readFileSync(path.join(agentBrowserRoot, "package.json"), "utf8")).version;

// Output name, source file, sections to drop by heading, and text to replace before converting
const FILES = [
  ["core.md", "SKILL.md", ["Always use your own session", "Attach to a running browser", "Load more when you need it", "Keep a login across runs", "Parallel browsers"], [
    ["Detailed flags, edge cases, and specialized workflows live in references and other skills; [Load more when you need it](#load-more-when-you-need-it) says which one to load for what.", "Detailed flags, edge cases, and specialized workflows live in the other files in this folder."],
    ["Load `references/authentication.md` for `--no-navigate`, credential provider plugins, and importing a logged-in browser.", "Load `references/authentication.md` for `--no-navigate` and credential provider plugins."],
  ]],
  ["commands.md", "references/commands.md", ["Linux dependencies", "Personal Agent Protocol join", "Browser installation", "MCP Server", "Configuration files", "Environment Variables"], [
    ["For quick start and common patterns, see SKILL.md.", "For quick start and common patterns, see core.md."],
  ]],
  ["authentication.md", "references/authentication.md", ["Contents", "Import Auth from Your Browser", "Persistent Profiles", "Session Persistence"], [
    ["**Related**: [session-management.md](session-management.md) for state persistence details, [SKILL.md](../SKILL.md) for quick start.", "**Related**: [SKILL.md](../SKILL.md) for quick start."],
    ['echo "Complete 2FA in the browser window..."', "# br0wser focus <session> brings the window forward. Then ask the user to finish 2FA"],
    // Clearing cookies would sign the persistent session out
    ["\n3. **Clean up after automation**\n   ```bash\n   agent-browser cookies clear\n   rm -f ./auth-state.json\n   ```\n", "\n"],
    ["4. **Use short-lived sessions for CI/CD**", "3. **Use short-lived sessions for CI/CD**"],
  ]],
  ["snapshot-refs.md", "references/snapshot-refs.md", ["Contents"]],
  ["streaming.md", "references/streaming.md", ["Contents"]],
  ["trust-boundaries.md", "references/trust-boundaries.md", []],
  ["video-recording.md", "references/video-recording.md", ["Contents"]],
  ["profiling.md", "references/profiling.md", ["Contents"]],
];
const KEPT = new Set(FILES.map(([output]) => output));

// Code lines, list items and paragraphs that use these would leave the session's browser
const DENIED = [
  /--session\b/, /--namespace\b/, /--cdp\b/, /--auto-connect/, /--no-auto-connect/, /(^|\s)-p </, /--provider\b/,
  /--engine\b/, /--headed\b/, /--profile\b/, /--restore\b/, /--session-name\b/, /\bconnect \d/, /`connect\b/,
  /agent-browser (close|quit|exit|connect|inspect|install|upgrade)\b/, /\bwindow new\b/, /AGENT_BROWSER_SESSION\b/,
  /AGENT_BROWSER_CDP\b/, /`close`/, /skills get/, /\bsession id\b/, /--webgpu\b/, /webgpu\.md/, /cookies clear/,
];
const isDenied = (text) => DENIED.some((pattern) => pattern.test(text));

const COMMAND = /(^|[\s|;&(`$])(?:npx )?agent-browser(?= )/g;
const rewriteCommands = (text) => text.replace(COMMAND, "$1br0wser <session> --");
const rewriteInlineCode = (text) => text.replace(/`[^`]*`/g, (code) => rewriteCommands(code));

// agent-browser's SKILL.md is core.md here. Links to docs that weren't copied keep only their text
const rewriteLinks = (text) => text
  .replace(/\[([^\]]*)\]\((?:\.\.\/|references\/)?([A-Za-z-]+\.md)(#[^)]*)?\)/g, (match, label, file, anchor = "") => {
    const name = file === "SKILL.md" ? "core.md" : file;
    if (!KEPT.has(name)) return label;
    return `[${label === "SKILL.md" ? name : label}](${name}${anchor})`;
  })
  .replace(/`references\/([a-z-]+\.md)`/g, (match, file) => (KEPT.has(file) ? `\`${file}\`` : match));

const FENCE = /^\s*```/;
const LIST_ITEM = /^(\s*)([-*]|\d+\.) /;

// Splits markdown into blocks: headings, fenced code, and prose paragraphs
const parseBlocks = (markdown) => {
  const blocks = [];
  const lines = markdown.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (FENCE.test(line)) {
      const code = [line];
      index += 1;
      while (index < lines.length && !FENCE.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      code.push(lines[index] ?? "```");
      blocks.push({ type: "code", lines: code });
    } else if (/^#{1,6} /.test(line)) {
      blocks.push({ type: "heading", level: line.match(/^#+/)[0].length, text: line.replace(/^#+ /, ""), lines: [line] });
    } else if (line.trim() === "") {
      blocks.push({ type: "blank", lines: [line] });
    } else {
      const paragraph = [line];
      while (index + 1 < lines.length && lines[index + 1].trim() !== "" && !FENCE.test(lines[index + 1]) && !/^#{1,6} /.test(lines[index + 1])) {
        index += 1;
        paragraph.push(lines[index]);
      }
      blocks.push({ type: "prose", lines: paragraph });
    }
  }
  return blocks;
};

// A list is filtered item by item. Any other paragraph is one item
const listItems = (lines) => {
  if (!LIST_ITEM.test(lines[0])) return [lines];
  const items = [];
  for (const line of lines) {
    if (LIST_ITEM.test(line) && line.match(LIST_ITEM)[1].length === lines[0].match(LIST_ITEM)[1].length) items.push([line]);
    else items[items.length - 1].push(line);
  }
  return items;
};

const convert = (markdown, droppedSections) => {
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n/, "");
  const output = [];
  let dropLevel = null;
  for (const block of parseBlocks(body)) {
    if (block.type === "heading") {
      if (dropLevel !== null && block.level <= dropLevel) dropLevel = null;
      if (dropLevel === null && droppedSections.includes(block.text)) dropLevel = block.level;
    }
    if (dropLevel !== null) continue;
    if (block.type === "code") {
      const kept = block.lines.filter((line, index) => index === 0 || index === block.lines.length - 1 || !isDenied(line));
      if (kept.length > 2) output.push(...kept.map(rewriteCommands));
      else output.push("");
      continue;
    }
    if (block.type === "prose") {
      const kept = listItems(block.lines).filter((item) => !isDenied(item.join(" "))).flat();
      output.push(...kept.map((line) => rewriteLinks(rewriteInlineCode(line))));
      continue;
    }
    output.push(...block.lines);
  }
  return output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
};

const header = (file) => `<!-- Generated by tools/sync-agent-browser-docs.js from agent-browser ${version} (${file}), Apache-2.0. See LICENSE in this folder. Commands are rewritten for br0wser and parts that would leave the session's browser are removed. Edit the generator, not this file. -->

> From agent-browser ${version}'s docs. Run every command as \`br0wser <session> -- <command>\`, where \`<session>\` is your br0wser session's name. br0wser connects agent-browser to the session's browser, so options that pick or launch a browser, like \`--headed\`, \`--profile\`, \`--proxy\`, \`--executable-path\`, \`--args\` and \`--extension\`, don't apply.

`;

const render = () => {
  const files = new Map();
  for (const [output, input, dropped, replacements = []] of FILES) {
    let markdown = fs.readFileSync(path.join(source, input), "utf8");
    for (const [from, to] of replacements) {
      if (!markdown.includes(from)) throw new Error(`${input} no longer contains: ${from}`);
      markdown = markdown.replace(from, to);
    }
    files.set(output, `${header(input)}${convert(markdown, dropped)}\n`);
  }
  files.set("LICENSE", fs.readFileSync(path.join(agentBrowserRoot, "LICENSE"), "utf8"));
  return files;
};

const main = () => {
  const files = render();
  if (process.argv.includes("--check")) {
    const stale = [...files].filter(([name, text]) => {
      try {
        return fs.readFileSync(path.join(outputDirectory, name), "utf8") !== text;
      } catch {
        return true;
      }
    });
    const extra = fs.existsSync(outputDirectory) ? fs.readdirSync(outputDirectory).filter((name) => !files.has(name)) : [];
    if (stale.length || extra.length) {
      console.error(`Out of date: ${[...stale.map(([name]) => name), ...extra].join(", ")}. Run node tools/sync-agent-browser-docs.js`);
      process.exit(1);
    }
    return;
  }
  fs.rmSync(outputDirectory, { recursive: true, force: true });
  fs.mkdirSync(outputDirectory, { recursive: true });
  for (const [name, text] of files) fs.writeFileSync(path.join(outputDirectory, name), text);
  console.log(`Wrote ${files.size} files to ${outputDirectory}`);
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
