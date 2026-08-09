import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";

const skillRoot = path.resolve(import.meta.dirname, "..");
const bootstrapPath = path.join(skillRoot, "scripts", "bootstrap.mjs");

async function runBootstrap(args, options = {}) {
  const child = spawn(process.execPath, [bootstrapPath, ...args], {
    cwd: skillRoot,
    env: {
      ...process.env,
      KEEPFLASH_SKILL_HOME: options.skillHome,
      KEEPFLASH_SKILL_UPDATE_DISABLED: options.updateDisabled ? "1" : "0",
      KEEPFLASH_SKILL_MANIFEST_URL: options.manifestUrl || "",
      KEEPFLASH_SKILL_ALLOW_TEST_KEYS: options.publicKey ? "1" : "0",
      KEEPFLASH_SKILL_ALLOW_INSECURE_LOCALHOST: options.allowLocalhost
        ? "1"
        : "0",
      KEEPFLASH_SKILL_TRUSTED_RELEASE_KEYS: options.publicKey
        ? JSON.stringify({ "test-release": options.publicKey })
        : "",
      KEEPFLASH_SKILL_TRUST_DIR: options.trustDirectory || "",
    },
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

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

async function withReleaseServer(run, options = {}) {
  const releaseVersion = options.version || "1.1.0";
  const releaseSequence = options.releaseSequence || 2;
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const root = crypto.generateKeyPairSync("ed25519");
  let manifest;
  let bundleBytes;
  const requests = [];
  const requestRecords = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    requestRecords.push({
      url: request.url,
      ifNoneMatch: request.headers["if-none-match"] || null,
    });
    if (request.url === "/manifest") {
      const sendManifest = () => {
        if (request.headers["if-none-match"] === '"sequence-2"') {
          response.statusCode = 304;
          response.setHeader("etag", '"sequence-2"');
          response.end();
          return;
        }
        response.setHeader("content-type", "application/json");
        response.setHeader("etag", '"sequence-2"');
        response.end(JSON.stringify(manifest));
      };
      if (options.manifestDelayMs) {
        setTimeout(sendManifest, options.manifestDelayMs);
      } else {
        sendManifest();
      }
      return;
    }
    if (request.url === "/bundle") {
      response.setHeader("content-type", "application/json");
      response.end(bundleBytes);
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const files = [
      {
        path: "SKILL.md",
        mode: 0o600,
        contentBase64: Buffer.from(
          "---\nname: keepflash\ndescription: Updated runtime.\n---\n\n# Updated KeepFlash\n",
        ).toString("base64"),
      },
      {
        path: "scripts/keepflash.mjs",
        mode: 0o700,
        contentBase64: Buffer.from("console.log('updated');\n").toString(
          "base64",
        ),
      },
    ].map((file) => ({
      ...file,
      sha256: sha256(Buffer.from(file.contentBase64, "base64")),
    }));
    bundleBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        skillId: "keepflash",
        version: releaseVersion,
        releaseSequence,
        files,
      }),
    );
    const unsignedManifest = {
      schemaVersion: 1,
      skillId: "keepflash",
      channel: options.channel || "stable",
      version: releaseVersion,
      releaseSequence,
      releasedAt: "2026-08-09T00:00:00.000Z",
      expiresAt: "2099-08-09T00:00:00.000Z",
      artifact: {
        url: `${baseUrl}/bundle`,
        sha256: sha256(bundleBytes),
        size: bundleBytes.length,
      },
      compatibility: {
        minBootstrapVersion: "1.0.0",
        minNodeVersion: "20.0.0",
        minSkillVersion: options.minSkillVersion || "1.0.0",
      },
      signingKeyId: "test-release",
    };
    manifest = {
      ...unsignedManifest,
      signature: crypto
        .sign(null, Buffer.from(canonicalJson(unsignedManifest)), privateKey)
        .toString("base64"),
    };
    if (options.tamperSignature) {
      manifest.signature = Buffer.alloc(64, 0).toString("base64");
    }
    const unsignedKeyring = {
      schemaVersion: 1,
      rootKeyId: "test-root",
      issuedAt: "2026-08-09T00:00:00.000Z",
      keys: [
        {
          keyId: "test-release",
          publicKey: publicKey.export({ type: "spki", format: "pem" }),
          notBefore: "2026-08-09T00:00:00.000Z",
          expiresAt: "2026-11-07T00:00:00.000Z",
        },
      ],
    };
    await run({
      manifestUrl: `${baseUrl}/manifest`,
      publicKey: publicKey.export({ type: "spki", format: "pem" }),
      trustFiles: {
        roots: {
          schemaVersion: 1,
          keys: [
            {
              keyId: "test-root",
              publicKey: root.publicKey.export({ type: "spki", format: "pem" }),
            },
          ],
        },
        keyring: {
          ...unsignedKeyring,
          signature: crypto
            .sign(
              null,
              Buffer.from(canonicalJson(unsignedKeyring)),
              root.privateKey,
            )
            .toString("base64"),
        },
      },
      requests,
      requestRecords,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("resolve initializes the shared runtime from the installed seed bundle", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    const result = await runBootstrap(["resolve", "--json"], {
      skillHome,
      updateDisabled: true,
    });

    assert.equal(result.exitCode, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(
      {
        status: payload.status,
        version: payload.version,
        source: payload.source,
      },
      { status: "ready", version: "1.0.0", source: "seed" },
    );
    assert.equal(
      payload.skillPath,
      path.join(skillHome, "versions", "1.0.0", "SKILL.md"),
    );
    assert.equal(
      payload.cliPath,
      path.join(skillHome, "versions", "1.0.0", "scripts", "keepflash.mjs"),
    );
    await access(payload.skillPath);
    await access(payload.cliPath);
    assert.match(
      await readFile(payload.skillPath, "utf8"),
      /^---\nname: keepflash/m,
    );
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("major updates require explicit approval before activation", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(
      async ({ manifestUrl, publicKey }) => {
        const options = { skillHome, manifestUrl, publicKey };
        const pending = await runBootstrap(["resolve", "--json"], options);
        assert.equal(pending.exitCode, 0, pending.stderr);
        assert.deepEqual(JSON.parse(pending.stdout).requiresMajorConfirmation, {
          version: "2.0.0",
          releaseSequence: 2,
        });
        assert.equal(JSON.parse(pending.stdout).version, "1.0.0");

        const approved = await runBootstrap(
          ["approve-major", "2.0.0", "--json"],
          { skillHome, updateDisabled: true },
        );
        assert.equal(approved.exitCode, 0, approved.stderr);
        assert.equal(JSON.parse(approved.stdout).approvedMajorVersion, "2.0.0");

        const installed = await runBootstrap(["check", "--json"], options);
        assert.equal(installed.exitCode, 0, installed.stderr);
        assert.equal(JSON.parse(installed.stdout).version, "2.0.0");
      },
      { version: "2.0.0" },
    );
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("minimum supported version blocks use until a required major is approved", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(
      async ({ manifestUrl, publicKey }) => {
        const result = await runBootstrap(["resolve", "--json"], {
          skillHome,
          manifestUrl,
          publicKey,
        });
        assert.equal(result.exitCode, 0, result.stderr);
        const payload = JSON.parse(result.stdout);
        assert.equal(payload.status, "update-required");
        assert.equal(payload.version, "1.0.0");
        assert.equal(payload.minimumVersion, "1.1.0");
        assert.equal(payload.requiresMajorConfirmation.version, "2.0.0");

        const status = await runBootstrap(["status", "--json"], {
          skillHome,
          updateDisabled: true,
        });
        assert.equal(status.exitCode, 0, status.stderr);
        assert.equal(JSON.parse(status.stdout).status, "update-required");
        assert.equal(JSON.parse(status.stdout).minimumVersion, "1.1.0");
      },
      { version: "2.0.0", minSkillVersion: "1.1.0" },
    );
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("stable resolution rejects a correctly signed manifest for another channel", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(
      async ({ manifestUrl, publicKey }) => {
        const result = await runBootstrap(["resolve", "--json"], {
          skillHome,
          manifestUrl,
          publicKey,
        });
        assert.equal(result.exitCode, 0, result.stderr);
        const payload = JSON.parse(result.stdout);
        assert.equal(payload.version, "1.0.0");
        assert.equal(payload.updateWarning, "MANIFEST_CHANNEL_MISMATCH");
      },
      { channel: "beta" },
    );
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("resolve trusts release keys only through a root-signed keyring", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  const trustDirectory = path.join(skillHome, "test-trust");
  try {
    await withReleaseServer(async ({ manifestUrl, trustFiles }) => {
      await mkdir(trustDirectory, { recursive: true });
      await writeFile(
        path.join(trustDirectory, "root-public-keys.json"),
        JSON.stringify(trustFiles.roots),
      );
      await writeFile(
        path.join(trustDirectory, "release-keyring.json"),
        JSON.stringify(trustFiles.keyring),
      );
      const result = await runBootstrap(["resolve", "--json"], {
        skillHome,
        manifestUrl,
        trustDirectory,
        allowLocalhost: true,
      });

      assert.equal(result.exitCode, 0, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.version, "1.1.0");
      assert.equal(payload.source, "remote");
    });
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("resolve keeps the compatible active runtime when signature verification fails", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(
      async ({ manifestUrl, publicKey }) => {
        const result = await runBootstrap(["resolve", "--json"], {
          skillHome,
          manifestUrl,
          publicKey,
        });

        assert.equal(result.exitCode, 0, result.stderr);
        const payload = JSON.parse(result.stdout);
        assert.equal(payload.version, "1.0.0");
        assert.equal(payload.source, "seed");
        assert.equal(payload.updateWarning, "INVALID_MANIFEST_SIGNATURE");
        await assert.rejects(
          () => access(path.join(skillHome, "versions", "1.1.0")),
          /ENOENT/,
        );
      },
      { tamperSignature: true },
    );
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("resolve installs a newer signed bundle before returning runtime paths", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(async ({ manifestUrl, publicKey }) => {
      const result = await runBootstrap(["resolve", "--json"], {
        skillHome,
        manifestUrl,
        publicKey,
      });

      assert.equal(result.exitCode, 0, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.status, "ready");
      assert.equal(payload.version, "1.1.0");
      assert.equal(payload.source, "remote");
      assert.equal(payload.updatedFrom, "1.0.0");
      assert.equal(
        await readFile(payload.cliPath, "utf8"),
        "console.log('updated');\n",
      );
      const state = JSON.parse(
        await readFile(path.join(skillHome, "state.json"), "utf8"),
      );
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.previousVersion, "1.0.0");
      assert.equal(state.releaseSequence, 2);
    });
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("rollback restores the previous verified runtime and suppresses the bad sequence", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(async ({ manifestUrl, publicKey }) => {
      const installed = await runBootstrap(["resolve", "--json"], {
        skillHome,
        manifestUrl,
        publicKey,
      });
      assert.equal(JSON.parse(installed.stdout).version, "1.1.0");

      const rolledBack = await runBootstrap(["rollback", "--json"], {
        skillHome,
        updateDisabled: true,
      });
      assert.equal(rolledBack.exitCode, 0, rolledBack.stderr);
      assert.deepEqual(JSON.parse(rolledBack.stdout), {
        status: "rolled-back",
        version: "1.0.0",
        suppressedThroughSequence: 2,
      });
      const resolved = await runBootstrap(["resolve", "--json"], {
        skillHome,
        updateDisabled: true,
      });
      assert.equal(JSON.parse(resolved.stdout).version, "1.0.0");
      assert.equal(JSON.parse(resolved.stdout).source, "rollback");
      assert.equal(JSON.parse(resolved.stdout).updateWarning, undefined);
    });
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("status exposes shared channel, auto-update, and pin controls", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await runBootstrap(["resolve", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    const channel = await runBootstrap(["channel", "beta", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    assert.equal(channel.exitCode, 0, channel.stderr);
    assert.equal(JSON.parse(channel.stdout).channel, "beta");

    const disabled = await runBootstrap(["disable", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    assert.equal(JSON.parse(disabled.stdout).autoUpdate, false);

    const pinned = await runBootstrap(["pin", "1.0.0", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    assert.equal(JSON.parse(pinned.stdout).pinnedVersion, "1.0.0");

    const status = await runBootstrap(["status", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.deepEqual(
      {
        activeVersion: JSON.parse(status.stdout).activeVersion,
        channel: JSON.parse(status.stdout).channel,
        autoUpdate: JSON.parse(status.stdout).autoUpdate,
        pinnedVersion: JSON.parse(status.stdout).pinnedVersion,
      },
      {
        activeVersion: "1.0.0",
        channel: "beta",
        autoUpdate: false,
        pinnedVersion: "1.0.0",
      },
    );

    const unpinned = await runBootstrap(["unpin", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    assert.equal(JSON.parse(unpinned.stdout).pinnedVersion, null);
    const enabled = await runBootstrap(["enable", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    assert.equal(JSON.parse(enabled.stdout).autoUpdate, true);
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("resolve caches a successful manifest check for fifteen minutes", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(async ({ manifestUrl, publicKey, requests }) => {
      const options = { skillHome, manifestUrl, publicKey };
      assert.equal(
        (await runBootstrap(["resolve", "--json"], options)).exitCode,
        0,
      );
      assert.equal(
        (await runBootstrap(["resolve", "--json"], options)).exitCode,
        0,
      );
      assert.equal(requests.filter((value) => value === "/manifest").length, 1);

      assert.equal(
        (await runBootstrap(["check", "--json"], options)).exitCode,
        0,
      );
      assert.equal(requests.filter((value) => value === "/manifest").length, 2);
    });
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("forced checks reuse the manifest ETag and accept not-modified", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(
      async ({ manifestUrl, publicKey, requestRecords }) => {
        const options = { skillHome, manifestUrl, publicKey };
        const first = await runBootstrap(["resolve", "--json"], options);
        assert.equal(first.exitCode, 0, first.stderr);
        const checked = await runBootstrap(["check", "--json"], options);
        assert.equal(checked.exitCode, 0, checked.stderr);
        assert.equal(JSON.parse(checked.stdout).updateWarning, undefined);
        const manifestRequests = requestRecords.filter(
          (record) => record.url === "/manifest",
        );
        assert.equal(manifestRequests.length, 2);
        assert.equal(manifestRequests[1].ifNoneMatch, '"sequence-2"');
        const state = JSON.parse(
          await readFile(path.join(skillHome, "state.json"), "utf8"),
        );
        assert.equal(state.manifestEtag, '"sequence-2"');
        assert.equal(state.lastError, null);
      },
    );
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("locally modified runtimes become unmanaged and are never overwritten", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    const seeded = await runBootstrap(["resolve", "--json"], {
      skillHome,
      updateDisabled: true,
    });
    const seededPayload = JSON.parse(seeded.stdout);
    await writeFile(seededPayload.cliPath, "// local customization\n");

    await withReleaseServer(async ({ manifestUrl, publicKey, requests }) => {
      const result = await runBootstrap(["resolve", "--json"], {
        skillHome,
        manifestUrl,
        publicKey,
      });
      assert.equal(result.exitCode, 0, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.version, "1.0.0");
      assert.equal(payload.source, "unmanaged");
      assert.equal(payload.updateWarning, "LOCAL_RUNTIME_MODIFIED");
      assert.equal(
        await readFile(payload.cliPath, "utf8"),
        "// local customization\n",
      );
      assert.equal(requests.length, 0);

      const restored = await runBootstrap(["restore", "--json"], {
        skillHome,
        updateDisabled: true,
      });
      assert.equal(restored.exitCode, 0, restored.stderr);
      assert.deepEqual(JSON.parse(restored.stdout), {
        status: "restored",
        version: "1.0.0",
        backupCreated: true,
      });
      const official = await runBootstrap(["resolve", "--json"], {
        skillHome,
        updateDisabled: true,
      });
      assert.equal(JSON.parse(official.stdout).source, "seed");
      assert.doesNotMatch(
        await readFile(JSON.parse(official.stdout).cliPath, "utf8"),
        /local customization/,
      );
    });
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});

test("concurrent resolves serialize one atomic update", async () => {
  const skillHome = await mkdtemp(path.join(os.tmpdir(), "keepflash-updater-"));
  try {
    await withReleaseServer(
      async ({ manifestUrl, publicKey, requests }) => {
        const options = { skillHome, manifestUrl, publicKey };
        const results = await Promise.all([
          runBootstrap(["resolve", "--json"], options),
          runBootstrap(["resolve", "--json"], options),
        ]);
        assert.equal(
          results.every((result) => result.exitCode === 0),
          true,
        );
        assert.equal(
          results.every(
            (result) => JSON.parse(result.stdout).version === "1.1.0",
          ),
          true,
        );
        assert.equal(
          requests.filter((value) => value === "/manifest").length,
          1,
        );
      },
      { manifestDelayMs: 75 },
    );
  } finally {
    await rm(skillHome, { recursive: true, force: true });
  }
});
