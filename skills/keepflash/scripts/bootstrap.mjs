#!/usr/bin/env node

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const bootstrapPath = fileURLToPath(import.meta.url);
const installedSkillRoot = path.resolve(path.dirname(bootstrapPath), "..");
const REPOSITORY_URL =
  "https://github.com/dante-is-shipping/keepflash-skills.git";
const REPOSITORY_REF = "refs/heads/main";
const GIT_LOCAL_TIMEOUT_MS = 3_000;
const GIT_REMOTE_CHECK_TIMEOUT_MS = 3_000;
const GIT_FETCH_TIMEOUT_MS = 15_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_RUNTIME_BYTES = 5 * 1024 * 1024;
const UPDATE_LOCK_STALE_MS = 30_000;
const seedFiles = [
  ["runtime/SKILL.md", "SKILL.md", 0o600],
  ["scripts/keepflash.mjs", "scripts/keepflash.mjs", 0o700],
  ["scripts/setup.mjs", "scripts/setup.mjs", 0o700],
  ["references/tool-contract.md", "references/tool-contract.md", 0o600],
  ["references/troubleshooting.md", "references/troubleshooting.md", 0o600],
];

export function getSkillHome(options = {}) {
  if (options.skillHome) return path.resolve(options.skillHome);
  if (process.env.KEEPFLASH_SKILL_HOME) {
    return path.resolve(process.env.KEEPFLASH_SKILL_HOME);
  }
  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "KeepFlash",
      "skill",
    );
  }
  if (process.platform === "win32") {
    return path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
      "KeepFlash",
      "skill",
    );
  }
  return path.join(
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
    "keepflash",
    "skill",
  );
}

function repositoryUrl() {
  if (
    process.env.KEEPFLASH_SKILL_ALLOW_TEST_REPOSITORY === "1" &&
    process.env.KEEPFLASH_SKILL_REPOSITORY_URL
  ) {
    return process.env.KEEPFLASH_SKILL_REPOSITORY_URL;
  }
  return REPOSITORY_URL;
}

async function writeJsonAtomic(targetPath, value) {
  const temporaryPath = `${targetPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(temporaryPath, targetPath);
}

async function exists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function withUpdateLock(skillHome, run) {
  const lockPath = path.join(skillHome, "update.lock");
  const deadline = Date.now() + 12_000;
  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const lockStat = await stat(lockPath).catch(() => null);
      if (lockStat && Date.now() - lockStat.mtimeMs > UPDATE_LOCK_STALE_MS) {
        await rm(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error("UPDATE_LOCK_TIMEOUT");
      await sleep(50);
    }
  }
  try {
    return await run();
  } finally {
    await rm(lockPath, { recursive: true, force: true });
  }
}

async function runGit(args, options = {}) {
  const result = await execFileAsync("git", args, {
    encoding: options.binary ? null : "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: options.maxBuffer || MAX_RUNTIME_BYTES + 1024 * 1024,
    timeout: options.timeout || GIT_LOCAL_TIMEOUT_MS,
    windowsHide: true,
  });
  return result.stdout;
}

async function installSeed(skillHome) {
  const versionDirectory = path.join(skillHome, "versions", "seed");
  if (!(await exists(versionDirectory))) {
    const temporaryDirectory = `${versionDirectory}.${process.pid}.tmp`;
    await rm(temporaryDirectory, { recursive: true, force: true });
    await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
    for (const [sourceRelative, targetRelative, mode] of seedFiles) {
      const content = await readFile(
        path.join(installedSkillRoot, sourceRelative),
      );
      const targetPath = path.join(temporaryDirectory, targetRelative);
      await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      await writeFile(targetPath, content, { mode });
      await chmod(targetPath, mode);
    }
    await mkdir(path.dirname(versionDirectory), {
      recursive: true,
      mode: 0o700,
    });
    await rename(temporaryDirectory, versionDirectory);
  }
  const state = {
    schemaVersion: 1,
    activeRevision: "seed",
    previousRevision: null,
    source: "seed",
    lastCheckedAt: null,
    lastError: null,
  };
  await writeJsonAtomic(path.join(skillHome, "state.json"), state);
  return state;
}

async function readState(skillHome) {
  try {
    return JSON.parse(
      await readFile(path.join(skillHome, "state.json"), "utf8"),
    );
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function getOrInstallState(skillHome) {
  await mkdir(skillHome, { recursive: true, mode: 0o700 });
  return (await readState(skillHome)) || installSeed(skillHome);
}

async function ensureRepository(skillHome) {
  const repository = path.join(skillHome, "repository.git");
  if (!(await exists(repository))) {
    const temporaryRepository = `${repository}.${process.pid}.tmp`;
    await rm(temporaryRepository, { recursive: true, force: true });
    await runGit(["init", "--bare", temporaryRepository]);
    await runGit([
      "-C",
      temporaryRepository,
      "remote",
      "add",
      "origin",
      repositoryUrl(),
    ]);
    await rename(temporaryRepository, repository);
  }
  await runGit([
    "-C",
    repository,
    "remote",
    "set-url",
    "origin",
    repositoryUrl(),
  ]);
  return repository;
}

function runtimeTargetPath(repositoryPath) {
  const prefix = "skills/keepflash/";
  if (!repositoryPath.startsWith(prefix)) return null;
  const relativePath = repositoryPath.slice(prefix.length);
  let targetPath;
  if (relativePath.startsWith("runtime/")) {
    targetPath = relativePath.slice("runtime/".length);
  } else if (relativePath.startsWith("references/")) {
    targetPath = relativePath;
  } else if (
    relativePath.startsWith("scripts/") &&
    relativePath !== "scripts/bootstrap.mjs"
  ) {
    targetPath = relativePath;
  } else {
    return null;
  }
  const parts = targetPath.split("/");
  if (
    !targetPath ||
    targetPath.startsWith("/") ||
    targetPath.includes("\\") ||
    parts.some(
      (part) =>
        !/^[A-Za-z0-9._-]+$/.test(part) ||
        part === "." ||
        part === ".." ||
        part.endsWith(".") ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(part),
    )
  ) {
    throw new Error("INVALID_RUNTIME_PATH");
  }
  return targetPath;
}

async function listRuntimeFiles(repository, revision) {
  const output = await runGit([
    "-C",
    repository,
    "ls-tree",
    "-r",
    "-z",
    revision,
    "--",
    "skills/keepflash/runtime",
    "skills/keepflash/references",
    "skills/keepflash/scripts",
  ]);
  const files = [];
  const targets = new Set();
  for (const record of output.split("\0")) {
    if (!record) continue;
    const match = /^(100644|100755) blob [a-f0-9]+\t(.+)$/.exec(record);
    if (!match) throw new Error("INVALID_RUNTIME_TREE_ENTRY");
    const targetPath = runtimeTargetPath(match[2]);
    if (!targetPath) continue;
    if (targets.has(targetPath)) throw new Error("DUPLICATE_RUNTIME_PATH");
    targets.add(targetPath);
    files.push({
      sourcePath: match[2],
      targetPath,
      mode: match[1] === "100755" ? 0o700 : 0o600,
    });
  }
  for (const requiredPath of ["SKILL.md", "scripts/keepflash.mjs"]) {
    if (!targets.has(requiredPath)) throw new Error("INCOMPLETE_RUNTIME");
  }
  if (files.length > 100) throw new Error("RUNTIME_FILE_LIMIT_EXCEEDED");
  return files;
}

async function installRevision(skillHome, repository, revision, state) {
  const versionDirectory = path.join(skillHome, "versions", revision);
  if (!(await exists(versionDirectory))) {
    const files = await listRuntimeFiles(repository, revision);
    const temporaryDirectory = `${versionDirectory}.${process.pid}.tmp`;
    await rm(temporaryDirectory, { recursive: true, force: true });
    await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
    let totalBytes = 0;
    try {
      for (const file of files) {
        const content = await runGit(
          ["-C", repository, "show", `${revision}:${file.sourcePath}`],
          { binary: true, maxBuffer: MAX_FILE_BYTES + 1024 },
        );
        if (content.length > MAX_FILE_BYTES)
          throw new Error("RUNTIME_FILE_TOO_LARGE");
        totalBytes += content.length;
        if (totalBytes > MAX_RUNTIME_BYTES)
          throw new Error("RUNTIME_TOO_LARGE");
        const targetPath = path.join(temporaryDirectory, file.targetPath);
        await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
        await writeFile(targetPath, content, { mode: file.mode });
        await chmod(targetPath, file.mode);
      }
      await rename(temporaryDirectory, versionDirectory);
    } catch (error) {
      await rm(temporaryDirectory, { recursive: true, force: true });
      throw error;
    }
  }
  const nextState = {
    ...state,
    activeRevision: revision,
    previousRevision: state.activeRevision,
    source: "github",
    lastCheckedAt: new Date().toISOString(),
    lastError: null,
  };
  await writeJsonAtomic(path.join(skillHome, "state.json"), nextState);
  return nextState;
}

async function updateFromRepository(skillHome, state) {
  if (process.env.KEEPFLASH_SKILL_UPDATE_DISABLED === "1") return state;
  const remoteOutput = String(
    await runGit(["ls-remote", repositoryUrl(), REPOSITORY_REF], {
      timeout: GIT_REMOTE_CHECK_TIMEOUT_MS,
    }),
  ).trim();
  const remoteMatch = /^([a-f0-9]{40,64})\s+refs\/heads\/main$/.exec(
    remoteOutput,
  );
  if (!remoteMatch) throw new Error("INVALID_GIT_REVISION");
  if (
    remoteMatch[1] === state.activeRevision ||
    remoteMatch[1] === state.suppressedRevision
  ) {
    const checkedState = {
      ...state,
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
    };
    await writeJsonAtomic(path.join(skillHome, "state.json"), checkedState);
    return checkedState;
  }
  const repository = await ensureRepository(skillHome);
  await runGit(
    [
      "-C",
      repository,
      "fetch",
      "--force",
      "--depth=1",
      "--no-tags",
      "origin",
      `+${REPOSITORY_REF}:refs/remotes/origin/main`,
    ],
    { timeout: GIT_FETCH_TIMEOUT_MS },
  );
  const revision = String(
    await runGit(["-C", repository, "rev-parse", "refs/remotes/origin/main"]),
  ).trim();
  if (!/^[a-f0-9]{40,64}$/.test(revision))
    throw new Error("INVALID_GIT_REVISION");
  if (
    revision === state.activeRevision ||
    revision === state.suppressedRevision
  ) {
    const checkedState = {
      ...state,
      lastCheckedAt: new Date().toISOString(),
      lastError: null,
    };
    await writeJsonAtomic(path.join(skillHome, "state.json"), checkedState);
    return checkedState;
  }
  return installRevision(skillHome, repository, revision, state);
}

export async function resolveRuntime(options = {}) {
  const skillHome = getSkillHome(options);
  await mkdir(skillHome, { recursive: true, mode: 0o700 });
  return withUpdateLock(skillHome, async () => {
    let state = await getOrInstallState(skillHome);
    const startingRevision = state.activeRevision;
    let updateWarning;
    try {
      state = await updateFromRepository(skillHome, state);
    } catch {
      updateWarning = "GIT_UPDATE_FAILED";
      state = {
        ...state,
        lastCheckedAt: new Date().toISOString(),
        lastError: updateWarning,
      };
      await writeJsonAtomic(path.join(skillHome, "state.json"), state);
    }
    const versionDirectory = path.join(
      skillHome,
      "versions",
      state.activeRevision,
    );
    return {
      status: "ready",
      revision: state.activeRevision,
      source: state.source,
      skillPath: path.join(versionDirectory, "SKILL.md"),
      cliPath: path.join(versionDirectory, "scripts", "keepflash.mjs"),
      ...(startingRevision !== state.activeRevision
        ? { updatedFrom: startingRevision }
        : {}),
      ...(updateWarning ? { updateWarning } : {}),
    };
  });
}

export async function rollbackRuntime(options = {}) {
  const skillHome = getSkillHome(options);
  await mkdir(skillHome, { recursive: true, mode: 0o700 });
  return withUpdateLock(skillHome, async () => {
    const state = await getOrInstallState(skillHome);
    if (!state.previousRevision) throw new Error("NO_PREVIOUS_REVISION");
    await readFile(
      path.join(skillHome, "versions", state.previousRevision, "SKILL.md"),
      "utf8",
    );
    const nextState = {
      ...state,
      activeRevision: state.previousRevision,
      previousRevision: state.activeRevision,
      source: "rollback",
      suppressedRevision: state.activeRevision,
      lastError: null,
    };
    await writeJsonAtomic(path.join(skillHome, "state.json"), nextState);
    return {
      status: "rolled-back",
      revision: nextState.activeRevision,
      suppressedRevision: nextState.suppressedRevision,
    };
  });
}

export async function runtimeStatus(options = {}) {
  const skillHome = getSkillHome(options);
  const state = await getOrInstallState(skillHome);
  return {
    status: "ready",
    revision: state.activeRevision,
    previousRevision: state.previousRevision || null,
    source: state.source,
    lastCheckedAt: state.lastCheckedAt || null,
    lastError: state.lastError || null,
    availableCommands: ["resolve", "check", "status", "rollback"],
  };
}

function printUsage() {
  process.stderr.write(
    "Usage: bootstrap.mjs <resolve|check|status|rollback> [--json]\n",
  );
}

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0];
  if (!/^(resolve|check|status|rollback)$/.test(command || "")) {
    printUsage();
    process.exitCode = 2;
    return;
  }
  const result =
    command === "rollback"
      ? await rollbackRuntime()
      : command === "status"
        ? await runtimeStatus()
        : await resolveRuntime();
  process.stdout.write(
    argv.includes("--json")
      ? `${JSON.stringify(result)}\n`
      : ["rollback", "status"].includes(command)
        ? `${result.revision}\n`
        : `${result.skillPath}\n${result.cliPath}\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === bootstrapPath) {
  main().catch((error) => {
    process.stderr.write(
      `KEEPFLASH_SKILL_UPDATE_FAILED: ${error?.message || "unknown error"}\n`,
    );
    process.exitCode = 1;
  });
}
