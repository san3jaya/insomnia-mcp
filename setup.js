#!/usr/bin/env node
/**
 * insomnia-mcp setup script
 *
 * Run: node setup.js
 *
 * Auto-detects installed editors / AI tools and writes the correct
 * MCP config to each one. Also creates a local insomnia-mcp.config.json.
 */

import fs from "fs";
import path from "path";
import os from "os";
import { execSync } from "child_process";
import readline from "readline";

const HOME = os.homedir();
const PLATFORM = os.platform();
const CWD = process.cwd();

// ─── Helpers ───────────────────────────────────────────────────────────────

const green  = (s) => `\x1b[32m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const cyan   = (s) => `\x1b[36m${s}\x1b[0m`;
const bold   = (s) => `\x1b[1m${s}\x1b[0m`;
const dim    = (s) => `\x1b[2m${s}\x1b[0m`;

function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function writeJSON(filePath, obj) {
  ensureDir(path.dirname(filePath));

  // Merge with existing if present
  let existing = {};
  if (exists(filePath)) {
    try { existing = JSON.parse(fs.readFileSync(filePath, "utf-8")); } catch {}
  }

  // Deep merge at top level + mcpServers / servers / context_servers
  const merged = { ...existing };
  for (const [key, val] of Object.entries(obj)) {
    if (val && typeof val === "object" && !Array.isArray(val) && existing[key]) {
      merged[key] = { ...existing[key], ...val };
    } else {
      merged[key] = val;
    }
  }

  fs.writeFileSync(filePath, JSON.stringify(merged, null, 2) + "\n", "utf-8");
}

function question(rl, prompt) {
  return new Promise((resolve) => rl.question(prompt, resolve));
}

function commandExists(cmd) {
  try { execSync(`which ${cmd} 2>/dev/null`); return true; } catch { return false; }
}

// ─── Insomnia DB detection ─────────────────────────────────────────────────

function detectInsomniaDb() {
  const candidates =
    PLATFORM === "darwin"
      ? [path.join(HOME, "Library", "Application Support", "Insomnia")]
      : PLATFORM === "win32"
      ? [path.join(process.env.APPDATA ?? "", "Insomnia")]
      : [path.join(HOME, ".config", "Insomnia")];

  for (const c of candidates) {
    if (exists(c)) return c;
  }
  return candidates[0]; // return default even if not found
}

// ─── Resolve dist/index.js absolute path ──────────────────────────────────

function resolveDistPath() {
  const distPath = path.join(CWD, "dist", "index.js");
  if (exists(distPath)) return distPath;

  // Try finding it relative to this script
  const scriptDir = path.dirname(new URL(import.meta.url).pathname);
  const fromScript = path.join(scriptDir, "dist", "index.js");
  if (exists(fromScript)) return fromScript;

  return distPath; // return expected path even if not built yet
}

// ─── Tool configs ──────────────────────────────────────────────────────────

function makeStdioEntry(distPath, dbDir) {
  return {
    command: "node",
    args: [distPath],
    env: dbDir ? { INSOMNIA_DB_PATH: dbDir } : {},
  };
}

function makeHttpEntry(port = 3282) {
  return { url: `http://127.0.0.1:${port}/mcp` };
}

// ─── Per-tool writers ──────────────────────────────────────────────────────

const TOOLS = {
  "VS Code": {
    detect: () =>
      commandExists("code") ||
      exists(path.join(HOME, ".vscode")) ||
      exists(path.join(HOME, "Library", "Application Support", "Code")),
    globalConfigPath: () => {
      if (PLATFORM === "darwin")
        return path.join(HOME, "Library", "Application Support", "Code", "User", "mcp.json");
      if (PLATFORM === "win32")
        return path.join(process.env.APPDATA ?? "", "Code", "User", "mcp.json");
      return path.join(HOME, ".config", "Code", "User", "mcp.json");
    },
    projectConfigPath: () => path.join(CWD, ".vscode", "mcp.json"),
    write: (configPath, distPath, dbDir) => {
      writeJSON(configPath, { servers: { insomnia: makeStdioEntry(distPath, dbDir) } });
    },
  },

  "Cursor": {
    detect: () =>
      commandExists("cursor") ||
      exists(path.join(HOME, ".cursor")) ||
      exists(path.join(HOME, "Library", "Application Support", "Cursor")),
    globalConfigPath: () => path.join(HOME, ".cursor", "mcp.json"),
    projectConfigPath: () => path.join(CWD, ".cursor", "mcp.json"),
    write: (configPath, distPath, dbDir) => {
      writeJSON(configPath, { mcpServers: { insomnia: makeStdioEntry(distPath, dbDir) } });
    },
  },

  "Windsurf": {
    detect: () =>
      commandExists("windsurf") ||
      exists(path.join(HOME, ".codeium", "windsurf")),
    globalConfigPath: () =>
      path.join(HOME, ".codeium", "windsurf", "mcp_config.json"),
    projectConfigPath: () => null,
    write: (configPath, distPath, dbDir) => {
      writeJSON(configPath, { mcpServers: { insomnia: makeStdioEntry(distPath, dbDir) } });
    },
  },

  "Zed": {
    detect: () =>
      commandExists("zed") ||
      exists(path.join(HOME, ".config", "zed")),
    globalConfigPath: () => path.join(HOME, ".config", "zed", "settings.json"),
    projectConfigPath: () => path.join(CWD, ".zed", "settings.json"),
    write: (configPath, distPath, dbDir) => {
      writeJSON(configPath, {
        context_servers: {
          "insomnia-mcp": {
            command: { path: "node", args: [distPath], env: dbDir ? { INSOMNIA_DB_PATH: dbDir } : {} },
            settings: {},
          },
        },
      });
    },
  },

  "PHPStorm / JetBrains": {
    detect: () =>
      exists(path.join(CWD, ".idea")) ||
      exists(path.join(HOME, ".config", "JetBrains")),
    globalConfigPath: () => null,
    projectConfigPath: () => path.join(CWD, ".idea", "mcp.xml"),
    write: (configPath, distPath, dbDir) => {
      const envAttr = dbDir ? ` envVars="INSOMNIA_DB_PATH=${dbDir}"` : "";
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="McpServersConfig">
    <servers>
      <server name="insomnia-mcp" command="node" args="${distPath}"${envAttr} />
    </servers>
  </component>
</project>
`;
      ensureDir(path.dirname(configPath));
      fs.writeFileSync(configPath, xml, "utf-8");
    },
  },

  "OpenCode": {
    detect: () =>
      commandExists("opencode") ||
      exists(path.join(HOME, ".config", "opencode")),
    globalConfigPath: () => path.join(HOME, ".config", "opencode", "config.json"),
    projectConfigPath: () => null,
    write: (configPath, distPath, dbDir) => {
      writeJSON(configPath, {
        mcp: {
          insomnia: {
            type: "local",
            command: ["node", distPath],
            env: dbDir ? { INSOMNIA_DB_PATH: dbDir } : {},
          },
        },
      });
    },
  },

  "Claude Desktop": {
    detect: () => {
      const paths = [
        path.join(HOME, "Library", "Application Support", "Claude"),
        path.join(HOME, ".config", "Claude"),
        path.join(process.env.APPDATA ?? "", "Claude"),
      ];
      return paths.some(exists);
    },
    globalConfigPath: () => {
      if (PLATFORM === "darwin")
        return path.join(HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json");
      if (PLATFORM === "win32")
        return path.join(process.env.APPDATA ?? "", "Claude", "claude_desktop_config.json");
      return path.join(HOME, ".config", "Claude", "claude_desktop_config.json");
    },
    projectConfigPath: () => null,
    write: (configPath, distPath, dbDir) => {
      writeJSON(configPath, { mcpServers: { insomnia: makeStdioEntry(distPath, dbDir) } });
    },
  },

  "Devin (HTTP mode)": {
    detect: () => false, // can't auto-detect remote Devin
    globalConfigPath: () => null,
    projectConfigPath: () => null,
    write: () => {}, // handled manually
    isHttp: true,
  },
};

// ─── Main ──────────────────────────────────────────────────────────────────

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

console.log("");
console.log(bold("  insomnia-mcp setup"));
console.log(dim("  Configures MCP server for your AI coding tools\n"));

const distPath = resolveDistPath();
const dbDir    = detectInsomniaDb();

// Check if built
if (!exists(distPath)) {
  console.log(yellow("  ⚠  dist/index.js not found. Run 'npm run build' first.\n"));
}

console.log(`  ${dim("Dist path")} : ${cyan(distPath)}`);
console.log(`  ${dim("DB dir")}    : ${cyan(dbDir)}\n`);

const ans = await question(rl, `  Use detected DB path? ${dim(`(${dbDir})`)} [Y/n] `);
const finalDbDir = (ans.trim().toLowerCase() === "n")
  ? (await question(rl, "  Enter DB path: ")).trim()
  : dbDir;

console.log("");

// Write local config file
const localConfig = {
  dbPath: finalDbDir,
  transport: "stdio",
  port: 3282,
  host: "127.0.0.1",
  cors: false,
  authToken: "",
  verbose: false,
};
fs.writeFileSync(
  path.join(CWD, "insomnia-mcp.config.json"),
  JSON.stringify(localConfig, null, 2) + "\n",
  "utf-8"
);
console.log(`  ${green("✓")} Created ${cyan("insomnia-mcp.config.json")}`);

// Detect and configure tools
const detected = [];
const undetected = [];

for (const [name, tool] of Object.entries(TOOLS)) {
  if (tool.isHttp) continue;
  if (tool.detect()) {
    detected.push(name);
  } else {
    undetected.push(name);
  }
}

console.log("");
if (detected.length) {
  console.log(`  Detected tools: ${detected.map((t) => green(t)).join(", ")}`);
} else {
  console.log(`  No tools auto-detected.`);
}

// Ask about each detected tool
for (const name of detected) {
  const tool = TOOLS[name];
  const globalPath = tool.globalConfigPath?.();
  const projectPath = tool.projectConfigPath?.();

  console.log("");
  console.log(`  ${bold(name)}`);

  if (projectPath) {
    const a = await question(rl, `    Write project config? ${dim(`(${projectPath})`)} [Y/n] `);
    if (a.trim().toLowerCase() !== "n") {
      tool.write(projectPath, distPath, finalDbDir);
      console.log(`    ${green("✓")} Written: ${cyan(projectPath)}`);
    }
  }

  if (globalPath) {
    const a = await question(rl, `    Write global config? ${dim(`(${globalPath})`)} [Y/n] `);
    if (a.trim().toLowerCase() !== "n") {
      tool.write(globalPath, distPath, finalDbDir);
      console.log(`    ${green("✓")} Written: ${cyan(globalPath)}`);
    }
  }
}

// Ask about undetected tools
if (undetected.length) {
  console.log("");
  const a = await question(rl, `  Configure undetected tools too? ${dim(`(${undetected.join(", ")})`)} [y/N] `);
  if (a.trim().toLowerCase() === "y") {
    for (const name of undetected) {
      const tool = TOOLS[name];
      const projectPath = tool.projectConfigPath?.();
      const globalPath = tool.globalConfigPath?.();

      if (!projectPath && !globalPath) continue;

      console.log("");
      console.log(`  ${bold(name)}`);

      if (projectPath) {
        const a2 = await question(rl, `    Write project config? [y/N] `);
        if (a2.trim().toLowerCase() === "y") {
          tool.write(projectPath, distPath, finalDbDir);
          console.log(`    ${green("✓")} Written: ${cyan(projectPath)}`);
        }
      }
      if (globalPath) {
        const a2 = await question(rl, `    Write global config? [y/N] `);
        if (a2.trim().toLowerCase() === "y") {
          tool.write(globalPath, distPath, finalDbDir);
          console.log(`    ${green("✓")} Written: ${cyan(globalPath)}`);
        }
      }
    }
  }
}

// Devin HTTP instructions
console.log("");
const devinAns = await question(rl, `  Configure Devin (requires HTTP transport)? [y/N] `);
if (devinAns.trim().toLowerCase() === "y") {
  const portAns = await question(rl, `    Port? [3282] `);
  const port = parseInt(portAns.trim() || "3282", 10);
  const tokenAns = await question(rl, `    Auth token (leave blank to skip)? `);
  const token = tokenAns.trim();

  // Update local config for HTTP
  localConfig.transport = "http";
  localConfig.port = port;
  if (token) localConfig.authToken = token;
  fs.writeFileSync(
    path.join(CWD, "insomnia-mcp.config.json"),
    JSON.stringify(localConfig, null, 2) + "\n",
    "utf-8"
  );

  console.log("");
  console.log(`    ${green("✓")} Updated config for HTTP transport on port ${port}`);
  console.log(`    ${dim("Start server:")} node dist/index.js --transport http --port ${port}${token ? " --auth-token " + token : ""}`);
  console.log(`    ${dim("Devin URL:")}    http://YOUR_SERVER_IP:${port}/mcp`);
  if (token) console.log(`    ${dim("Auth header:")}  Authorization: Bearer ${token}`);
}

// Claude Code
console.log("");
const ccAns = await question(rl, `  Register with Claude Code globally? [y/N] `);
if (ccAns.trim().toLowerCase() === "y") {
  try {
    execSync(`claude mcp add --scope global insomnia node "${distPath}"`, { stdio: "inherit" });
    console.log(`  ${green("✓")} Registered with Claude Code`);
  } catch {
    console.log(`  ${yellow("⚠")} Could not run 'claude' CLI. Add manually:`);
    console.log(`    ${dim(`claude mcp add --scope global insomnia node "${distPath}"`)}`);
  }
}

rl.close();

console.log("");
console.log(`  ${bold(green("Setup complete!"))} Restart your IDE to activate the MCP server.`);
console.log(`  ${dim("Verify with:")} node dist/index.js --transport http --port 3282`);
console.log(`  ${dim("Then visit:")}  http://localhost:3282/health`);
console.log("");
