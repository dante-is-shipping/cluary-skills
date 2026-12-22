import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const skillRoot = path.resolve(import.meta.dirname, "..");
const bootstrapPath = path.join(skillRoot, "scripts", "bootstrap.mjs");
const installed = {
  status: "ready",
  source: "installed",
  revision: "installed",
  skillPath: path.join(skillRoot, "SKILL.md"),
  cliPath: path.join(skillRoot, "scripts", "cluary.mjs"),
};

async function workspace(t) {
  const home = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "cluary-offline-"),
  );
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function bootstrap(home, args, script = bootstrapPath) {
  // No executable search path, inherited credentials, or external fetch.
  // On supported Node versions, deny writes, subprocesses and cache reads too.
  const flags = process.allowedNodeEnvironmentFlags.has("--permission")
    ? ["--permission", `--allow-fs-read=${path.dirname(path.dirname(script))}`]
    : [];
  if (process.allowedNodeEnvironmentFlags.has("--no-experimental-fetch")) {
    flags.push("--no-experimental-fetch");
  }
  return spawnSync(process.execPath, [...flags, script, ...args], {
    cwd: home,
    env: {
      PATH: "",
      HOME: home,
      CLUARY_SKILL_HOME: home,
      CLUARY_SKILL_ALLOW_TEST_REPOSITORY: "1",
      CLUARY_SKILL_REPOSITORY_URL: path.join(home, "untrusted"),
    },
    encoding: "utf8",
    timeout: 5000,
  });
}

test("the installable package exposes exactly one discoverable Skill", async () => {
  const files = await readdir(skillRoot, { recursive: true });
  assert.deepEqual(
    files.filter((file) => path.basename(file) === "SKILL.md"),
    ["SKILL.md"],
  );
});

test("resolve and check use only installed files, ignoring stale or hostile cache entries", async (t) => {
  const home = await workspace(t);
  const state = JSON.stringify({
    source: "github",
    activeRevision: "../../untrusted",
    previousRevision: "old",
    lastCheckedAt: new Date().toISOString(),
  });
  await writeFile(path.join(home, "state.json"), state);
  for (const command of ["resolve", "check"]) {
    const result = bootstrap(home, [command, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), installed);
  }
  assert.equal(await readFile(path.join(home, "state.json"), "utf8"), state);
  assert.deepEqual(await readdir(home), ["state.json"]);
});

test("offline status and plain output require no cache and never offer rollback", async (t) => {
  const home = await workspace(t);
  const status = bootstrap(home, ["status", "--json"]);
  assert.equal(status.status, 0, status.stderr);
  const info = JSON.parse(status.stdout);
  assert.equal(info.source, "installed");
  assert.equal(info.previousRevision, null);
  assert.deepEqual(info.availableCommands, ["resolve", "check", "status"]);
  assert.equal(bootstrap(home, ["status"]).stdout, "installed\n");
  assert.equal(
    bootstrap(home, ["resolve"]).stdout,
    `${installed.skillPath}\n${installed.cliPath}\n`,
  );
  for (const args of [
    ["rollback", "--json"],
    ["resolve", "--path", home],
  ]) {
    const rejected = bootstrap(home, args);
    assert.equal(rejected.status, 2);
    assert.equal(rejected.stdout, "");
  }
  assert.deepEqual(await readdir(home), []);
});

async function partialInstall(home) {
  const scripts = path.join(home, "scripts");
  await mkdir(scripts);
  await writeFile(path.join(home, "SKILL.md"), "# Cluary");
  const script = path.join(scripts, "bootstrap.mjs");
  await copyFile(bootstrapPath, script);
  return script;
}

test("incomplete installs fail closed without searching for replacement code", async (t) => {
  const home = await workspace(t);
  const script = await partialInstall(home);
  const result = bootstrap(home, ["resolve", "--json"], script);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "INCOMPLETE_INSTALLATION\n");
});

test(
  "a symlinked client cannot redirect resolution to another file",
  { skip: process.platform === "win32" },
  async (t) => {
    const home = await workspace(t);
    const script = await partialInstall(home);
    await symlink(script, path.join(home, "scripts", "cluary.mjs"));
    const result = bootstrap(home, ["check", "--json"], script);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "INCOMPLETE_INSTALLATION\n");
  },
);

test("importing setup performs no authorization or network calls", async (t) => {
  const home = await workspace(t);
  const setup = new URL("../scripts/setup.mjs", import.meta.url).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `globalThis.fetch = async () => { throw new Error("unexpected request"); };
       await import(${JSON.stringify(setup)});`,
    ],
    { cwd: home, env: { HOME: home, PATH: "" }, encoding: "utf8", timeout: 5000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.deepEqual(await readdir(home), []);
});
