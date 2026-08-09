#!/usr/bin/env node

import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEED_VERSION = "1.0.0";
const BOOTSTRAP_VERSION = "1.0.0";
const DEFAULT_MANIFEST_URL =
  "https://keepflash.com/api/agent-access/skill/manifest?channel=stable";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;
const MANIFEST_CACHE_MS = 15 * 60 * 1000;
const UPDATE_LOCK_STALE_MS = 30_000;
const bootstrapPath = fileURLToPath(import.meta.url);
const installedSkillRoot = path.resolve(path.dirname(bootstrapPath), "..");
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
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"),
    "keepflash",
    "skill",
  );
}

async function writeJsonAtomic(targetPath, value) {
  const temporaryPath = `${targetPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  await rename(temporaryPath, targetPath);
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
      await writeFile(
        path.join(lockPath, "owner.json"),
        `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
        { mode: 0o600 },
      );
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const lockStat = await stat(lockPath);
        if (Date.now() - lockStat.mtimeMs > UPDATE_LOCK_STALE_MS) {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if (statError?.code === "ENOENT") continue;
        throw statError;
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

async function installSeed(skillHome) {
  const versionDirectory = path.join(skillHome, "versions", SEED_VERSION);
  const temporaryDirectory = `${versionDirectory}.${process.pid}.tmp`;
  await rm(temporaryDirectory, { recursive: true, force: true });
  await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
  const activeFiles = {};
  for (const [sourceRelative, targetRelative, mode] of seedFiles) {
    const sourcePath = path.join(installedSkillRoot, sourceRelative);
    const targetPath = path.join(temporaryDirectory, targetRelative);
    const content = await readFile(sourcePath);
    await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    await writeFile(targetPath, content, { mode });
    await chmod(targetPath, mode);
    activeFiles[targetRelative] = sha256(content);
  }
  await mkdir(path.dirname(versionDirectory), { recursive: true, mode: 0o700 });
  await rename(temporaryDirectory, versionDirectory);
  const state = {
    schemaVersion: 1,
    activeVersion: SEED_VERSION,
    previousVersion: null,
    releaseSequence: 1,
    activeFiles,
    previousFiles: null,
    channel: "stable",
    source: "seed",
    lastCheckedAt: null,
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

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value || "");
  if (!match) throw new Error("INVALID_VERSION");
  return match.slice(1).map(Number);
}

function compareVersions(left, right) {
  const leftParts = parseVersion(left);
  const rightParts = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) {
      return leftParts[index] > rightParts[index] ? 1 : -1;
    }
  }
  return 0;
}

function trustedReleaseKeys() {
  if (process.env.KEEPFLASH_SKILL_ALLOW_TEST_KEYS === "1") {
    try {
      return JSON.parse(
        process.env.KEEPFLASH_SKILL_TRUSTED_RELEASE_KEYS || "{}",
      );
    } catch {
      throw new Error("INVALID_TEST_KEYRING");
    }
  }
  const trustDirectory = process.env.KEEPFLASH_SKILL_TRUST_DIR
    ? path.resolve(process.env.KEEPFLASH_SKILL_TRUST_DIR)
    : path.join(installedSkillRoot, "trust");
  let roots;
  let keyring;
  try {
    roots = JSON.parse(
      readFileSync(path.join(trustDirectory, "root-public-keys.json"), "utf8"),
    );
    keyring = JSON.parse(
      readFileSync(path.join(trustDirectory, "release-keyring.json"), "utf8"),
    );
  } catch {
    throw new Error("TRUST_KEYRING_UNAVAILABLE");
  }
  if (
    roots?.schemaVersion !== 1 ||
    !Array.isArray(roots?.keys) ||
    keyring?.schemaVersion !== 1 ||
    !Array.isArray(keyring?.keys) ||
    typeof keyring?.signature !== "string"
  ) {
    throw new Error("INVALID_TRUST_KEYRING");
  }
  const root = roots.keys.find((item) => item?.keyId === keyring.rootKeyId);
  if (!root?.publicKey) throw new Error("UNTRUSTED_ROOT_KEY");
  const { signature, ...unsignedKeyring } = keyring;
  if (
    !crypto.verify(
      null,
      Buffer.from(canonicalJson(unsignedKeyring)),
      root.publicKey,
      Buffer.from(signature, "base64"),
    )
  ) {
    throw new Error("INVALID_KEYRING_SIGNATURE");
  }
  const now = Date.now();
  const keys = {};
  for (const item of keyring.keys) {
    const notBefore = Date.parse(item?.notBefore);
    const expiresAt = Date.parse(item?.expiresAt);
    if (
      !/^[A-Za-z0-9._-]{1,100}$/.test(item?.keyId || "") ||
      typeof item?.publicKey !== "string" ||
      !Number.isFinite(notBefore) ||
      !Number.isFinite(expiresAt) ||
      now < notBefore ||
      now >= expiresAt ||
      expiresAt - notBefore > 90 * 24 * 60 * 60 * 1000
    ) {
      continue;
    }
    keys[item.keyId] = item.publicKey;
  }
  return keys;
}

function assertSafeUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`INVALID_${label}_URL`);
  }
  const testHttp =
    (process.env.KEEPFLASH_SKILL_ALLOW_TEST_KEYS === "1" ||
      process.env.KEEPFLASH_SKILL_ALLOW_INSECURE_LOCALHOST === "1") &&
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !testHttp) {
    throw new Error(`${label}_URL_REQUIRES_HTTPS`);
  }
  return url;
}

async function readLimitedResponse(response, maximumBytes, label) {
  if (!response.ok) throw new Error(`${label}_HTTP_${response.status}`);
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new Error(`${label}_TOO_LARGE`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > maximumBytes) {
    throw new Error(`${label}_TOO_LARGE`);
  }
  return bytes;
}

function verifyManifest(manifest, expectedChannel) {
  if (
    manifest?.schemaVersion !== 1 ||
    manifest?.skillId !== "keepflash" ||
    !/^(stable|beta)$/.test(manifest?.channel || "") ||
    !Number.isSafeInteger(manifest?.releaseSequence) ||
    manifest.releaseSequence < 1 ||
    typeof manifest?.signature !== "string" ||
    typeof manifest?.signingKeyId !== "string"
  ) {
    throw new Error("INVALID_MANIFEST");
  }
  if (manifest.channel !== expectedChannel) {
    throw new Error("MANIFEST_CHANNEL_MISMATCH");
  }
  parseVersion(manifest.version);
  if (Date.parse(manifest.expiresAt) <= Date.now()) {
    throw new Error("MANIFEST_EXPIRED");
  }
  if (
    compareVersions(
      BOOTSTRAP_VERSION,
      manifest.compatibility?.minBootstrapVersion,
    ) < 0
  ) {
    throw new Error("BOOTSTRAP_UPDATE_REQUIRED");
  }
  if (
    compareVersions(
      process.versions.node,
      manifest.compatibility?.minNodeVersion,
    ) < 0
  ) {
    throw new Error("NODE_UPDATE_REQUIRED");
  }
  parseVersion(manifest.compatibility?.minSkillVersion);
  const publicKey = trustedReleaseKeys()[manifest.signingKeyId];
  if (!publicKey) throw new Error("UNTRUSTED_SIGNING_KEY");
  const { signature, ...unsignedManifest } = manifest;
  const verified = crypto.verify(
    null,
    Buffer.from(canonicalJson(unsignedManifest)),
    publicKey,
    Buffer.from(signature, "base64"),
  );
  if (!verified) throw new Error("INVALID_MANIFEST_SIGNATURE");
  assertSafeUrl(manifest.artifact?.url, "ARTIFACT");
  if (
    !/^[a-f0-9]{64}$/.test(manifest.artifact?.sha256 || "") ||
    !Number.isSafeInteger(manifest.artifact?.size) ||
    manifest.artifact.size < 1 ||
    manifest.artifact.size > MAX_BUNDLE_BYTES
  ) {
    throw new Error("INVALID_ARTIFACT_METADATA");
  }
  return manifest;
}

function safeBundlePath(value) {
  if (typeof value !== "string" || value.includes("\\")) return false;
  if (value === "SKILL.md") return true;
  if (/^(scripts|references)\/[A-Za-z0-9._-]+\.(mjs|md)$/.test(value)) {
    return true;
  }
  if (/^assets\/[A-Za-z0-9._/-]+$/.test(value)) {
    return !value.split("/").includes("..");
  }
  return false;
}

function parseBundle(bytes, manifest) {
  if (
    bytes.length !== manifest.artifact.size ||
    sha256(bytes) !== manifest.artifact.sha256
  ) {
    throw new Error("ARTIFACT_INTEGRITY_MISMATCH");
  }
  let bundle;
  try {
    bundle = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("INVALID_BUNDLE_JSON");
  }
  if (
    bundle?.schemaVersion !== 1 ||
    bundle?.skillId !== "keepflash" ||
    bundle?.version !== manifest.version ||
    bundle?.releaseSequence !== manifest.releaseSequence ||
    !Array.isArray(bundle?.files) ||
    bundle.files.length < 2 ||
    bundle.files.length > 100
  ) {
    throw new Error("INVALID_BUNDLE");
  }
  const seen = new Set();
  for (const file of bundle.files) {
    if (
      !safeBundlePath(file?.path) ||
      seen.has(file.path) ||
      ![0o600, 0o700].includes(file?.mode) ||
      !/^[a-f0-9]{64}$/.test(file?.sha256 || "") ||
      typeof file?.contentBase64 !== "string"
    ) {
      throw new Error("INVALID_BUNDLE_FILE");
    }
    const content = Buffer.from(file.contentBase64, "base64");
    if (content.length > 1024 * 1024 || sha256(content) !== file.sha256) {
      throw new Error("BUNDLE_FILE_INTEGRITY_MISMATCH");
    }
    seen.add(file.path);
    file.content = content;
  }
  for (const requiredPath of ["SKILL.md", "scripts/keepflash.mjs"]) {
    if (!seen.has(requiredPath)) throw new Error("INCOMPLETE_BUNDLE");
  }
  return bundle;
}

async function installBundle(skillHome, state, manifest, bundle, manifestEtag) {
  const versionDirectory = path.join(skillHome, "versions", manifest.version);
  const temporaryDirectory = `${versionDirectory}.${process.pid}.tmp`;
  await rm(temporaryDirectory, { recursive: true, force: true });
  await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
  try {
    for (const file of bundle.files) {
      const targetPath = path.join(temporaryDirectory, file.path);
      await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      await writeFile(targetPath, file.content, { mode: file.mode });
      await chmod(targetPath, file.mode);
    }
    await mkdir(path.dirname(versionDirectory), {
      recursive: true,
      mode: 0o700,
    });
    await rm(versionDirectory, { recursive: true, force: true });
    await rename(temporaryDirectory, versionDirectory);
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
  const nextState = {
    ...state,
    activeVersion: manifest.version,
    previousVersion: state.activeVersion,
    releaseSequence: manifest.releaseSequence,
    activeFiles: Object.fromEntries(
      bundle.files.map((file) => [file.path, file.sha256]),
    ),
    previousFiles: state.activeFiles || null,
    source: "remote",
    lastCheckedAt: new Date().toISOString(),
    manifestEtag: manifestEtag || null,
    approvedMajorVersion: null,
    pendingMajorVersion: null,
    pendingMajorSequence: null,
    minimumVersionRequired: null,
    lastError: null,
  };
  await writeJsonAtomic(path.join(skillHome, "state.json"), nextState);
  return nextState;
}

async function hasManagedRuntimeIntegrity(skillHome, state) {
  if (!state?.activeFiles || typeof state.activeFiles !== "object")
    return false;
  const versionDirectory = path.join(
    skillHome,
    "versions",
    state.activeVersion,
  );
  try {
    for (const [relativePath, expectedHash] of Object.entries(
      state.activeFiles,
    )) {
      if (
        !safeBundlePath(relativePath) ||
        !/^[a-f0-9]{64}$/.test(expectedHash)
      ) {
        return false;
      }
      const content = await readFile(path.join(versionDirectory, relativePath));
      if (sha256(content) !== expectedHash) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function checkForUpdate(skillHome, state, options = {}) {
  if (
    process.env.KEEPFLASH_SKILL_UPDATE_DISABLED === "1" ||
    state.autoUpdate === false
  ) {
    return state;
  }
  const lastCheckedAt = Date.parse(state.lastCheckedAt);
  if (
    !options.forceCheck &&
    Number.isFinite(lastCheckedAt) &&
    Date.now() - lastCheckedAt < MANIFEST_CACHE_MS
  ) {
    return state;
  }
  const configuredManifestUrl = process.env.KEEPFLASH_SKILL_MANIFEST_URL;
  const manifestUrl = assertSafeUrl(
    configuredManifestUrl || DEFAULT_MANIFEST_URL,
    "MANIFEST",
  );
  if (!configuredManifestUrl) {
    manifestUrl.searchParams.set("channel", state.channel || "stable");
  }
  const manifestHeaders = { accept: "application/json" };
  if (state.manifestEtag) manifestHeaders["if-none-match"] = state.manifestEtag;
  const manifestResponse = await fetch(manifestUrl, {
    headers: manifestHeaders,
    signal: AbortSignal.timeout(800),
  });
  if (manifestResponse.status === 304) {
    const checkedState = {
      ...state,
      lastCheckedAt: new Date().toISOString(),
      manifestEtag: manifestResponse.headers.get("etag") || state.manifestEtag,
      lastError: null,
    };
    await writeJsonAtomic(path.join(skillHome, "state.json"), checkedState);
    return checkedState;
  }
  const manifestEtag = manifestResponse.headers.get("etag");
  const manifestBytes = await readLimitedResponse(
    manifestResponse,
    MAX_MANIFEST_BYTES,
    "MANIFEST",
  );
  let manifest;
  try {
    manifest = verifyManifest(
      JSON.parse(manifestBytes.toString("utf8")),
      state.channel || "stable",
    );
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("INVALID_MANIFEST_JSON");
    throw error;
  }
  const minimumVersionRequired =
    compareVersions(
      state.activeVersion,
      manifest.compatibility.minSkillVersion,
    ) < 0
      ? manifest.compatibility.minSkillVersion
      : null;
  if (
    Number.isSafeInteger(state.suppressedThroughSequence) &&
    manifest.releaseSequence <= state.suppressedThroughSequence
  ) {
    const checkedState = {
      ...state,
      lastCheckedAt: new Date().toISOString(),
      manifestEtag: manifestEtag || state.manifestEtag || null,
      minimumVersionRequired,
      lastError: null,
    };
    await writeJsonAtomic(path.join(skillHome, "state.json"), checkedState);
    return checkedState;
  }
  if (state.pinnedVersion && manifest.version !== state.pinnedVersion) {
    const checkedState = {
      ...state,
      lastCheckedAt: new Date().toISOString(),
      manifestEtag: manifestEtag || state.manifestEtag || null,
      minimumVersionRequired,
      lastError: null,
    };
    await writeJsonAtomic(path.join(skillHome, "state.json"), checkedState);
    return checkedState;
  }
  const activeMajor = parseVersion(state.activeVersion)[0];
  const availableMajor = parseVersion(manifest.version)[0];
  if (
    availableMajor > activeMajor &&
    state.approvedMajorVersion !== manifest.version
  ) {
    const pendingState = {
      ...state,
      pendingMajorVersion: manifest.version,
      pendingMajorSequence: manifest.releaseSequence,
      minimumVersionRequired,
      lastCheckedAt: new Date().toISOString(),
      manifestEtag: manifestEtag || state.manifestEtag || null,
      lastError: null,
    };
    await writeJsonAtomic(path.join(skillHome, "state.json"), pendingState);
    return pendingState;
  }
  if ((state.releaseSequence || 0) >= manifest.releaseSequence) {
    const checkedState = {
      ...state,
      lastCheckedAt: new Date().toISOString(),
      manifestEtag: manifestEtag || state.manifestEtag || null,
      minimumVersionRequired,
      lastError: null,
    };
    await writeJsonAtomic(path.join(skillHome, "state.json"), checkedState);
    return checkedState;
  }
  const artifactResponse = await fetch(manifest.artifact.url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  const artifactBytes = await readLimitedResponse(
    artifactResponse,
    Math.min(manifest.artifact.size, MAX_BUNDLE_BYTES),
    "ARTIFACT",
  );
  return installBundle(
    skillHome,
    state,
    manifest,
    parseBundle(artifactBytes, manifest),
    manifestEtag,
  );
}

export async function rollbackRuntime(options = {}) {
  const skillHome = getSkillHome(options);
  const state = await readState(skillHome);
  if (!state?.previousVersion) throw new Error("NO_PREVIOUS_VERSION");
  const previousSkillPath = path.join(
    skillHome,
    "versions",
    state.previousVersion,
    "SKILL.md",
  );
  await readFile(previousSkillPath, "utf8");
  const nextState = {
    ...state,
    activeVersion: state.previousVersion,
    previousVersion: state.activeVersion,
    activeFiles: state.previousFiles,
    previousFiles: state.activeFiles,
    source: "rollback",
    suppressedThroughSequence: state.releaseSequence || 0,
    lastError: null,
  };
  await writeJsonAtomic(path.join(skillHome, "state.json"), nextState);
  return {
    status: "rolled-back",
    version: nextState.activeVersion,
    suppressedThroughSequence: nextState.suppressedThroughSequence,
  };
}

export async function restoreOfficialRuntime(options = {}) {
  const skillHome = getSkillHome(options);
  await mkdir(skillHome, { recursive: true, mode: 0o700 });
  return withUpdateLock(skillHome, async () => {
    const state = await getOrInstallState(skillHome);
    const versionDirectory = path.join(
      skillHome,
      "versions",
      state.activeVersion,
    );
    const backupDirectory = path.join(
      skillHome,
      "unmanaged-backups",
      `${Date.now()}-${state.activeVersion}`,
    );
    await mkdir(path.dirname(backupDirectory), {
      recursive: true,
      mode: 0o700,
    });
    await rename(versionDirectory, backupDirectory);
    await rm(path.join(skillHome, "state.json"), { force: true });
    const restored = await installSeed(skillHome);
    return {
      status: "restored",
      version: restored.activeVersion,
      backupCreated: true,
    };
  });
}

async function getOrInstallState(skillHome) {
  await mkdir(skillHome, { recursive: true, mode: 0o700 });
  return (await readState(skillHome)) || (await installSeed(skillHome));
}

export async function configureRuntime(command, value, options = {}) {
  const skillHome = getSkillHome(options);
  let state = await getOrInstallState(skillHome);
  if (command === "channel") {
    if (!/^(stable|beta)$/.test(value || ""))
      throw new Error("INVALID_CHANNEL");
    state = {
      ...state,
      channel: value,
      lastCheckedAt: null,
      manifestEtag: null,
    };
  } else if (command === "disable") {
    state = { ...state, autoUpdate: false };
  } else if (command === "enable") {
    state = { ...state, autoUpdate: true, lastCheckedAt: null };
  } else if (command === "pin") {
    parseVersion(value);
    await readFile(path.join(skillHome, "versions", value, "SKILL.md"), "utf8");
    state = { ...state, pinnedVersion: value };
  } else if (command === "unpin") {
    state = { ...state, pinnedVersion: null, lastCheckedAt: null };
  } else if (command === "approve-major") {
    parseVersion(value);
    if (state.pendingMajorVersion !== value) {
      throw new Error("MAJOR_VERSION_NOT_PENDING");
    }
    state = {
      ...state,
      approvedMajorVersion: value,
      lastCheckedAt: null,
      manifestEtag: null,
    };
  } else {
    throw new Error("INVALID_CONFIGURATION_COMMAND");
  }
  await writeJsonAtomic(path.join(skillHome, "state.json"), state);
  return {
    status: "configured",
    channel: state.channel || "stable",
    autoUpdate: state.autoUpdate !== false,
    pinnedVersion: state.pinnedVersion || null,
    approvedMajorVersion: state.approvedMajorVersion || null,
  };
}

export async function runtimeStatus(options = {}) {
  const skillHome = getSkillHome(options);
  const state = await getOrInstallState(skillHome);
  return {
    status: state.minimumVersionRequired ? "update-required" : "ready",
    ...(state.minimumVersionRequired
      ? { minimumVersion: state.minimumVersionRequired }
      : {}),
    activeVersion: state.activeVersion,
    previousVersion: state.previousVersion || null,
    releaseSequence: state.releaseSequence || 0,
    channel: state.channel || "stable",
    autoUpdate: state.autoUpdate !== false,
    pinnedVersion: state.pinnedVersion || null,
    source: state.source || "managed",
    lastCheckedAt: state.lastCheckedAt || null,
    lastError: state.lastError || null,
    availableCommands: [
      "resolve",
      "check",
      "status",
      "channel <stable|beta>",
      "enable",
      "disable",
      "pin <version>",
      "unpin",
      "approve-major <version>",
      "rollback",
      "restore",
    ],
  };
}

export async function resolveRuntime(options = {}) {
  const skillHome = getSkillHome(options);
  await mkdir(skillHome, { recursive: true, mode: 0o700 });
  return withUpdateLock(skillHome, async () => {
    let state = await getOrInstallState(skillHome);
    const startingVersion = state.activeVersion;
    let updateWarning;
    if (!(await hasManagedRuntimeIntegrity(skillHome, state))) {
      updateWarning = "LOCAL_RUNTIME_MODIFIED";
      state = {
        ...state,
        source: "unmanaged",
        lastError: updateWarning,
      };
      await writeJsonAtomic(path.join(skillHome, "state.json"), state);
    } else {
      try {
        state = await checkForUpdate(skillHome, state, options);
      } catch (error) {
        updateWarning = error?.message || "UPDATE_CHECK_FAILED";
        state = {
          ...state,
          lastCheckedAt: new Date().toISOString(),
          lastError: updateWarning,
        };
        await writeJsonAtomic(path.join(skillHome, "state.json"), state);
      }
    }
    const version = state.activeVersion || state.version;
    const versionDirectory = path.join(skillHome, "versions", version);
    return {
      status: state.minimumVersionRequired ? "update-required" : "ready",
      version,
      ...(state.minimumVersionRequired
        ? { minimumVersion: state.minimumVersionRequired }
        : {}),
      source: state.source || "managed",
      skillPath: path.join(versionDirectory, "SKILL.md"),
      cliPath: path.join(versionDirectory, "scripts", "keepflash.mjs"),
      ...(startingVersion && startingVersion !== version
        ? { updatedFrom: startingVersion }
        : {}),
      ...(state.pendingMajorVersion
        ? {
            requiresMajorConfirmation: {
              version: state.pendingMajorVersion,
              releaseSequence: state.pendingMajorSequence,
            },
          }
        : {}),
      ...(updateWarning ? { updateWarning } : {}),
    };
  });
}

function printUsage() {
  process.stderr.write(
    "Usage: bootstrap.mjs <resolve|check|status|rollback|restore|channel|enable|disable|pin|unpin|approve-major> [value] [--json]\n",
  );
}

export async function main(argv = process.argv.slice(2)) {
  const [command] = argv;
  const commands = [
    "resolve",
    "check",
    "status",
    "rollback",
    "restore",
    "channel",
    "enable",
    "disable",
    "pin",
    "unpin",
    "approve-major",
  ];
  if (!commands.includes(command)) {
    printUsage();
    process.exitCode = 2;
    return;
  }
  let result;
  if (command === "rollback") result = await rollbackRuntime();
  else if (command === "restore") result = await restoreOfficialRuntime();
  else if (command === "status") result = await runtimeStatus();
  else if (
    ["channel", "enable", "disable", "pin", "unpin", "approve-major"].includes(
      command,
    )
  ) {
    result = await configureRuntime(command, argv[1]);
  } else result = await resolveRuntime({ forceCheck: command === "check" });
  process.stdout.write(
    argv.includes("--json")
      ? `${JSON.stringify(result)}\n`
      : ["resolve", "check"].includes(command)
        ? `${result.skillPath}\n${result.cliPath}\n`
        : `${result.version || result.activeVersion || result.status}\n`,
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
