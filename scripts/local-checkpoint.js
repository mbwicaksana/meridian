#!/usr/bin/env node

import { spawnSync } from "node:child_process";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });

  if (result.status !== 0) {
    const stderr = (result.stderr || "").trim();
    throw new Error(stderr || `${command} ${args.join(" ")} failed`);
  }

  return (result.stdout || "").trim();
}

function timestampLabel() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function printUsage() {
  process.stdout.write(
    [
      "Usage:",
      "  npm run wf:checkpoint -- \"your message\"",
      "",
      "Examples:",
      "  npm run wf:checkpoint -- \"tune screening thresholds\"",
      "  npm run wf:checkpoint",
    ].join("\n") + "\n",
  );
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    printUsage();
    return;
  }

  const inside = run("git", ["rev-parse", "--is-inside-work-tree"]);
  if (inside !== "true") {
    throw new Error("Current directory is not a git work tree.");
  }

  const status = run("git", ["status", "--porcelain"]);
  if (!status) {
    process.stdout.write("No changes to checkpoint. Working tree is clean.\n");
    return;
  }

  const message = args.join(" ").trim() || `checkpoint: ${timestampLabel()}`;

  run("git", ["add", "-A"]);
  run("git", ["commit", "-m", message], { stdio: ["ignore", "inherit", "inherit"] });

  const last = run("git", ["log", "-1", "--oneline"]);
  const shortStatus = run("git", ["status", "-sb"]);

  process.stdout.write(`\nCreated checkpoint:\n${last}\n\n${shortStatus}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`Checkpoint failed: ${error.message}\n`);
  process.exit(1);
}
