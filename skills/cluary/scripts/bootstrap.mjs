#!/usr/bin/env node

// Compatibility for clients that still ask for the installed Skill paths.
import { lstatSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const skillPath = fileURLToPath(new URL("../SKILL.md", import.meta.url));
const cliPath = fileURLToPath(new URL("./cluary.mjs", import.meta.url));
const commands = ["resolve", "check", "status"];

export async function resolveRuntime() {
  for (const file of [skillPath, cliPath]) {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error("INCOMPLETE_INSTALLATION");
    }
  }
  return {
    status: "ready",
    source: "installed",
    revision: "installed",
    skillPath,
    cliPath,
  };
}

export async function runtimeStatus() {
  const { status, source, revision } = await resolveRuntime();
  return {
    status,
    source,
    revision,
    previousRevision: null,
    lastCheckedAt: null,
    lastError: null,
    availableCommands: [...commands],
  };
}

export async function main(argv = process.argv.slice(2)) {
  const [command, flag] = argv;
  if (
    !commands.includes(command) ||
    (argv.length > 1 && flag !== "--json") ||
    argv.length > 2
  ) {
    process.stderr.write(
      "Usage: bootstrap.mjs <resolve|check|status> [--json]\n",
    );
    process.exitCode = 2;
    return;
  }

  const result =
    command === "status" ? await runtimeStatus() : await resolveRuntime();
  process.stdout.write(
    flag === "--json"
      ? `${JSON.stringify(result)}\n`
      : command === "status"
        ? `${result.revision}\n`
        : `${result.skillPath}\n${result.cliPath}\n`,
  );
}

if (
  import.meta.main ??
  (process.argv[1] &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
) {
  main().catch(() => {
    process.stderr.write("INCOMPLETE_INSTALLATION\n");
    process.exitCode = 1;
  });
}
