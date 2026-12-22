import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

const skillRoot = path.resolve(import.meta.dirname, "..");
const bootstrapPath = path.join(skillRoot, "scripts", "bootstrap.mjs");

async function findSkillManifests(directory, root = directory) {
  const manifests = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      manifests.push(...(await findSkillManifests(entryPath, root)));
    } else if (entry.name === "SKILL.md") {
      manifests.push(path.relative(root, entryPath));
    }
  }
  return manifests;
}

async function run(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  return {
    exitCode,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
}

async function git(cwd, ...args) {
  const result = await run("git", args, { cwd });
  assert.equal(result.exitCode, 0, result.stderr);
  return result.stdout.trim();
}

async function createFixtureRepository(directory, marker = "first") {
  const repository = path.join(directory, "remote");
  await mkdir(repository, { recursive: true });
  await git(repository, "init", "--initial-branch=main");
  await git(repository, "config", "user.name", "Cluary Test");
  await git(repository, "config", "user.email", "cluary-test@example.com");
  const runtimeRoot = path.join(repository, "skills", "cluary");
  await mkdir(path.join(runtimeRoot, "runtime"), { recursive: true });
  await mkdir(path.join(runtimeRoot, "scripts"), { recursive: true });
  await mkdir(path.join(runtimeRoot, "references"), { recursive: true });
  await writeFile(
    path.join(runtimeRoot, "runtime", "instructions.md"),
    `# Cluary\n\n${marker}\n`,
  );
  await writeFile(
    path.join(runtimeRoot, "scripts", "cluary.mjs"),
    `console.log(${JSON.stringify(marker)});\n`,
  );
  await writeFile(
    path.join(runtimeRoot, "scripts", "setup.mjs"),
    "console.log('setup');\n",
  );
  await writeFile(
    path.join(runtimeRoot, "references", "tool-contract.md"),
    "# Tool contract\n",
  );
  await writeFile(
    path.join(runtimeRoot, "references", "troubleshooting.md"),
    "# Troubleshooting\n",
  );
  await git(repository, "add", ".");
  await git(repository, "commit", "-m", marker);
  return { repository, revision: await git(repository, "rev-parse", "HEAD") };
}

async function commitFixtureRevision(repository, marker) {
  await writeFile(
    path.join(repository, "skills", "cluary", "scripts", "cluary.mjs"),
    `console.log(${JSON.stringify(marker)});\n`,
  );
  await git(repository, "add", ".");
  await git(repository, "commit", "-m", marker);
  return git(repository, "rev-parse", "HEAD");
}

async function runBootstrap(
  args,
  { skillHome, repository, updateDisabled } = {},
) {
  return run(process.execPath, [bootstrapPath, ...args], {
    cwd: skillRoot,
    env: {
      ...process.env,
      CLUARY_SKILL_HOME: skillHome,
      CLUARY_SKILL_UPDATE_DISABLED: updateDisabled ? "1" : "0",
      CLUARY_SKILL_ALLOW_TEST_REPOSITORY: "1",
      CLUARY_SKILL_REPOSITORY_URL: repository,
    },
  });
}

test("the installable package exposes exactly one discoverable Skill", async () => {
  const manifests = await findSkillManifests(skillRoot);
  assert.deepEqual(manifests, ["SKILL.md"]);
});

test("resolve installs the current GitHub revision before returning runtime paths", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cluary-git-update-"),
  );
  try {
    const { repository, revision } = await createFixtureRepository(directory);
    const result = await runBootstrap(["resolve", "--json"], {
      skillHome: path.join(directory, "home"),
      repository,
    });

    assert.equal(result.exitCode, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.status, "ready");
    assert.equal(payload.source, "github");
    assert.equal(payload.revision, revision);
    assert.equal(payload.updatedFrom, "seed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rollback restores the previous revision until GitHub advances", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cluary-git-update-"),
  );
  try {
    const { repository, revision: firstRevision } =
      await createFixtureRepository(directory);
    const options = {
      skillHome: path.join(directory, "home"),
      repository,
    };
    assert.equal(
      (await runBootstrap(["resolve", "--json"], options)).exitCode,
      0,
    );

    const secondRevision = await commitFixtureRevision(repository, "second");
    const cached = await runBootstrap(["resolve", "--json"], options);
    assert.equal(JSON.parse(cached.stdout).revision, firstRevision);
    const updated = await runBootstrap(["check", "--json"], options);
    assert.equal(updated.exitCode, 0, updated.stderr);
    assert.equal(JSON.parse(updated.stdout).revision, secondRevision);
    assert.equal(JSON.parse(updated.stdout).updatedFrom, firstRevision);

    const rolledBack = await runBootstrap(["rollback", "--json"], options);
    assert.equal(rolledBack.exitCode, 0, rolledBack.stderr);
    assert.deepEqual(JSON.parse(rolledBack.stdout), {
      status: "rolled-back",
      revision: firstRevision,
      suppressedRevision: secondRevision,
    });

    const resolved = await runBootstrap(["resolve", "--json"], options);
    assert.equal(resolved.exitCode, 0, resolved.stderr);
    assert.equal(JSON.parse(resolved.stdout).revision, firstRevision);
    assert.equal(JSON.parse(resolved.stdout).updatedFrom, undefined);

    const thirdRevision = await commitFixtureRevision(repository, "third");
    const advanced = await runBootstrap(["check", "--json"], options);
    assert.equal(advanced.exitCode, 0, advanced.stderr);
    assert.equal(JSON.parse(advanced.stdout).revision, thirdRevision);
    assert.equal(JSON.parse(advanced.stdout).updatedFrom, firstRevision);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("status reports the shared Git revision state", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cluary-git-update-"),
  );
  try {
    const skillHome = path.join(directory, "home");
    const seeded = await runBootstrap(["resolve", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    assert.equal(seeded.exitCode, 0, seeded.stderr);

    const status = await runBootstrap(["status", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.deepEqual(JSON.parse(status.stdout), {
      status: "ready",
      revision: "seed",
      previousRevision: null,
      source: "seed",
      lastCheckedAt: null,
      lastError: null,
      availableCommands: ["resolve", "check", "status", "rollback"],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Git failure keeps the compatible runtime without leaking command details", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cluary-git-update-"),
  );
  try {
    const result = await runBootstrap(["resolve", "--json"], {
      skillHome: path.join(directory, "home"),
      repository: path.join(directory, "missing-private-repository"),
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.status, "ready");
    assert.equal(payload.revision, "seed");
    assert.equal(payload.updateWarning, "GIT_UPDATE_FAILED");
    assert.doesNotMatch(result.stdout, /missing-private-repository|git fetch/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unsafe cross-platform runtime paths are rejected before activation", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cluary-git-update-"),
  );
  try {
    const { repository } = await createFixtureRepository(directory);
    await writeFile(
      path.join(
        repository,
        "skills",
        "cluary",
        "runtime",
        "invalid:name.md",
      ),
      "invalid\n",
    );
    await git(repository, "add", ".");
    await git(repository, "commit", "-m", "unsafe path");

    const result = await runBootstrap(["resolve", "--json"], {
      skillHome: path.join(directory, "home"),
      repository,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.revision, "seed");
    assert.equal(payload.updateWarning, "GIT_UPDATE_FAILED");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
