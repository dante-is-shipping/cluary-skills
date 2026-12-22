#!/usr/bin/env node

import { spawn as nodeSpawn } from "node:child_process";
import crypto from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatResult, redactSecrets } from "./output.mjs";

const DEFAULT_BASE_URL = "https://cluary.com";
const CLUARY_ORIGINS = new Set([
  DEFAULT_BASE_URL,
  "https://staging.cluary.com",
]);
const MCP_PROTOCOL_VERSION = "2025-03-26";

class CluaryCliError extends Error {
  constructor(code, options = {}) {
    super(code, options);
    this.name = "CluaryCliError";
    this.code = code;
    if (options.status) this.status = options.status;
    if (options.details) this.details = options.details;
  }
}

function credentialProfile(env) {
  const profile = env.CLUARY_PROFILE?.trim() || "default";
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(profile))
    throw new CluaryCliError("INVALID_PROFILE");
  return profile;
}

export function getCredentialPath({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  configHome,
} = {}) {
  const profile = credentialProfile(env);
  const filename =
    profile === "default" ? "credentials.json" : `credentials-${profile}.json`;
  if (configHome) {
    return platform === "win32"
      ? path.win32.join(configHome, filename)
      : path.join(configHome, filename);
  }

  if (platform === "win32") {
    const appData =
      env.APPDATA || path.win32.join(homeDir, "AppData", "Roaming");
    return path.win32.join(appData, "Cluary", filename);
  }

  if (platform === "darwin") {
    return path.join(
      homeDir,
      "Library",
      "Application Support",
      "Cluary",
      filename,
    );
  }

  return path.join(
    env.XDG_CONFIG_HOME || path.join(homeDir, ".config"),
    "cluary",
    filename,
  );
}

export async function readCredential(options = {}) {
  const credentialPath = getCredentialPath(options);

  try {
    await checkCredentialLocation(credentialPath);
    const value = JSON.parse(await readFile(credentialPath, "utf8"));
    if (!value || typeof value.token !== "string" || !value.token.trim()) {
      return null;
    }

    return {
      token: value.token.trim(),
      baseUrl: normalizeBaseUrl(value.baseUrl),
      createdAt:
        typeof value.createdAt === "string" ? value.createdAt : undefined,
    };
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

// Reject links before touching permissions. Never change a linked file or
// load a token from an unrelated file selected by a stale profile.
async function checkCredentialLocation(file) {
  const directory = await lstat(path.dirname(file));
  const owned = (entry) =>
    typeof process.getuid !== "function" || entry.uid === process.getuid();
  if (!directory.isDirectory() || !owned(directory)) {
    throw new CluaryCliError("UNSAFE_CREDENTIAL_PATH");
  }
  const entry = await lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (entry && (!entry.isFile() || !owned(entry) || entry.nlink !== 1)) {
    throw new CluaryCliError("UNSAFE_CREDENTIAL_PATH");
  }
}

export async function writeCredential({ credential, ...options }) {
  if (!credential?.token?.trim()) {
    throw new CluaryCliError("INVALID_CREDENTIAL");
  }

  const credentialPath = getCredentialPath(options);
  const directory = path.dirname(credentialPath);
  const body = `${JSON.stringify(
    {
      token: credential.token.trim(),
      baseUrl: normalizeBaseUrl(credential.baseUrl),
      createdAt: credential.createdAt || new Date().toISOString(),
    },
    null,
    2,
  )}\n`;

  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkCredentialLocation(credentialPath);
  if (options.platform !== "win32" && process.platform !== "win32") {
    await chmod(directory, 0o700);
  }
  if (options.exclusive) {
    await writeFile(credentialPath, body, { mode: 0o600, flag: "wx" });
  } else {
    const temporary = `${credentialPath}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporary, body, { mode: 0o600, flag: "wx" });
      await rename(temporary, credentialPath);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  return credentialPath;
}

// A domain change must be deliberate. Never inspect unrelated profiles or
// forward a saved token through an HTTP redirect.
async function migrateCredential(file, previousOrigin, options) {
  const env = options.env ?? process.env;
  if (env.CLUARY_ACCESS_TOKEN?.trim() || env.CLUARY_BASE_URL?.trim()) {
    throw new CluaryCliError("MIGRATION_OVERRIDE");
  }
  let source;
  try {
    const origin = new URL(previousOrigin);
    if (
      origin.protocol !== "https:" ||
      origin.origin !== previousOrigin ||
      !path.isAbsolute(file)
    )
      throw new Error();
    const info = await lstat(file);
    if (!info.isFile() || info.size > 16_384) throw new Error();
    source = JSON.parse(await readFile(file, "utf8"));
    if (
      source?.baseUrl !== previousOrigin ||
      typeof source.token !== "string" ||
      !/^kf_mcp_live_[A-Za-z0-9_-]+$/.test(source.token)
    )
      throw new Error();
  } catch {
    throw new CluaryCliError("MIGRATION_SOURCE_INVALID");
  }
  await writeCredential({
    ...credentialOptions(options),
    exclusive: true,
    credential: {
      token: source.token,
      baseUrl: DEFAULT_BASE_URL,
      createdAt:
        typeof source.createdAt === "string" ? source.createdAt : undefined,
    },
  });
}

export async function deleteCredential(options = {}) {
  await rm(getCredentialPath(options), { force: true });
}

export async function resolveCredential(options = {}) {
  const env = options.env ?? process.env;
  const envToken = env.CLUARY_ACCESS_TOKEN?.trim();

  if (envToken) {
    return {
      token: envToken,
      source: "environment",
      baseUrl: normalizeBaseUrl(env.CLUARY_BASE_URL || options.baseUrl),
    };
  }

  const fileCredential = await readCredential(options);
  if (!fileCredential) return null;
  const requested = options.baseUrl || env.CLUARY_BASE_URL;
  if (requested && normalizeBaseUrl(requested) !== fileCredential.baseUrl)
    throw new CluaryCliError("CREDENTIAL_ORIGIN_MISMATCH");

  return {
    ...fileCredential,
    source: "file",
  };
}

export function openBrowserUrl(
  url,
  { platform = process.platform, spawn = nodeSpawn } = {},
) {
  const parsed = authorizationUrl(url);

  let command;
  let args;

  if (platform === "darwin") {
    command = "open";
    args = [parsed.toString()];
  } else if (platform === "win32") {
    command = "rundll32.exe";
    args = ["url.dll,FileProtocolHandler", parsed.toString()];
  } else {
    command = "xdg-open";
    args = [parsed.toString()];
  }

  const child = spawn(command, args, {
    env: Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(PATH|HOME|USER|LANG|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|SYSTEMROOT|USERPROFILE|TEMP|TMP|TMPDIR)$/i.test(
          key,
        ),
      ),
    ),
    detached: true,
    shell: false,
    stdio: "ignore",
  });
  child.once?.("error", () => {
    /* The verification URL has already been printed. */
  });
  child.unref();
  return true;
}

export async function login(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (env.CLUARY_ACCESS_TOKEN?.trim())
    throw new CluaryCliError("MANAGED_TOKEN");
  const profile = credentialProfile(env);
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  const write =
    options.write ?? ((value) => process.stderr.write(`${value}\n`));
  const openBrowser =
    options.openBrowser ??
    ((url) =>
      openBrowserUrl(url, {
        platform: options.platform,
        spawn: options.spawn,
      }));
  const saved = await readCredential(credentialOptions(options));
  const baseUrl = normalizeBaseUrl(
    options.baseUrl || env.CLUARY_BASE_URL || saved?.baseUrl,
  );
  if (saved && saved.baseUrl !== baseUrl)
    throw new CluaryCliError("CREDENTIAL_ORIGIN_MISMATCH");

  const started = await fetchImpl(`${baseUrl}/api/agent-access/device/code`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "Accept-Language": /^zh/i.test(
        env.CLUARY_LOCALE || env.LC_ALL || env.LANG || "",
      )
        ? "zh"
        : "en",
    },
    body: JSON.stringify({
      client_name: (
        options.clientName ||
        env.CLUARY_CLIENT_NAME?.trim() ||
        (profile === "default" ? "Cluary Skill" : `Cluary · ${profile}`)
      ).slice(0, 80),
    }),
  });
  const authorization = await readJsonResponse(started);

  if (
    !started.ok ||
    typeof authorization.device_code !== "string" ||
    typeof authorization.user_code !== "string"
  ) {
    throw new CluaryCliError("DEVICE_AUTH_START_FAILED", {
      status: started.status,
    });
  }

  const verificationUrl = authorizationUrl(
    authorization.verification_uri_complete || authorization.verification_uri,
    baseUrl,
    authorization.user_code,
  ).href;

  write(`Open this URL to authorize Cluary: ${verificationUrl}`);
  write(`Authorization code: ${authorization.user_code}`);

  try {
    if (env.CLUARY_NO_BROWSER !== "1") await openBrowser(verificationUrl);
  } catch {
    write("The browser did not open automatically. Use the URL above.");
  }

  const expiresIn = positiveNumber(authorization.expires_in, 600);
  const deadline = now() + expiresIn * 1_000;
  let intervalSeconds = nonNegativeNumber(authorization.interval, 5);

  while (now() < deadline) {
    await sleep(intervalSeconds * 1_000);

    const polled = await fetchImpl(`${baseUrl}/api/agent-access/device/token`, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        device_code: authorization.device_code,
      }),
    });
    const payload = await readJsonResponse(polled);

    if (
      polled.ok &&
      typeof payload.access_token === "string" &&
      payload.access_token
    ) {
      const credential = {
        token: payload.access_token,
        baseUrl,
        createdAt: new Date().toISOString(),
      };
      await writeCredential({ credential, ...credentialOptions(options) });
      write("Cluary authorization saved. Returning to the original request.");
      return { ...credential, source: "file" };
    }

    if (payload.error === "authorization_pending") {
      continue;
    }
    if (payload.error === "slow_down") {
      intervalSeconds += 5;
      continue;
    }
    if (payload.error === "access_denied") {
      throw new CluaryCliError("ACCESS_DENIED");
    }
    if (payload.error === "expired_token") {
      throw new CluaryCliError("EXPIRED_TOKEN");
    }
    if (payload.error === "invalid_grant") {
      throw new CluaryCliError("INVALID_GRANT");
    }

    throw new CluaryCliError("DEVICE_AUTH_POLL_FAILED", {
      status: polled.status,
    });
  }

  throw new CluaryCliError("EXPIRED_TOKEN");
}

export async function logout(options = {}) {
  const write =
    options.write ?? ((value) => process.stdout.write(`${value}\n`));
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const credential = await resolveCredential(options);

  if (!credential) {
    write("Cluary is already logged out.");
    return { loggedOut: true, source: null };
  }

  try {
    const response = await fetchImpl(
      `${credential.baseUrl}/api/agent-access/current`,
      {
        method: "DELETE",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${credential.token}`,
          Accept: "application/json",
        },
      },
    );

    if (response.status !== 204) {
      throw new CluaryCliError("REMOTE_LOGOUT_FAILED", {
        status: response.status,
      });
    }
  } catch (error) {
    throw new CluaryCliError("LOGOUT_INCOMPLETE", { cause: error });
  }

  if (credential.source === "file") {
    await deleteCredential(credentialOptions(options));
    write("Cluary access was revoked and the local credential was removed.");
  } else {
    write(
      "Cluary access was revoked. Remove CLUARY_ACCESS_TOKEN from the parent environment.",
    );
  }

  return { loggedOut: true, source: credential.source };
}

async function mcpRequest(
  method,
  params,
  { token, baseUrl = DEFAULT_BASE_URL, fetch: fetchImpl = globalThis.fetch },
) {
  const url = `${normalizeBaseUrl(baseUrl)}/api/mcp`;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  async function send(method, params, id) {
    const response = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      headers: { ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }).catch((cause) => {
      throw new CluaryCliError("NETWORK_ERROR", { cause });
    });
    if (!response.ok) {
      const code =
        {
          401: "UNAUTHORIZED",
          403: "MCP_FORBIDDEN",
          429: "RATE_LIMITED",
          503: "SERVICE_UNAVAILABLE",
        }[response.status] ?? "MCP_HTTP_ERROR";
      throw new CluaryCliError(code, { status: response.status });
    }
    return response;
  }
  const init = await send(
    "initialize",
    {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "cluary-skill", version: "1.2.0" },
    },
    1,
  );
  const { protocolVersion } = await parseMcpResponse(init);
  if (!["2025-03-26", "2025-06-18", "2025-11-25"].includes(protocolVersion))
    throw new CluaryCliError("UNSUPPORTED_PROTOCOL");
  headers["MCP-Protocol-Version"] = protocolVersion;
  const sessionId = init.headers.get("Mcp-Session-Id");
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  const ready = await send("notifications/initialized", {});
  await ready.body?.cancel();
  return parseMcpResponse(await send(method, params, 2));
}

export async function callMcpTool(toolName, argumentsValue, options) {
  try {
    return await mcpRequest(
      "tools/call",
      { name: toolName, arguments: argumentsValue },
      options,
    );
  } catch (error) {
    if (
      ["MCP_PROTOCOL_ERROR", "MCP_TOOL_ERROR"].includes(error.code) &&
      /unknown tool|tool .*not found|no such tool/i.test(error.details ?? "")
    ) {
      throw new CluaryCliError("SERVER_CAPABILITY_UNAVAILABLE", {
        details: toolName,
      });
    }
    throw error;
  }
}

export async function listMcpTools(options) {
  const result = await mcpRequest("tools/list", {}, options);
  if (!Array.isArray(result?.tools)) {
    throw new CluaryCliError("INVALID_MCP_RESPONSE");
  }
  return result.tools
    .map((tool) => tool?.name)
    .filter((name) => typeof name === "string");
}

export async function parseMcpResponse(response) {
  const text = await response.text();
  const contentType = response.headers.get("content-type") || "";
  let envelope;

  if (contentType.includes("text/event-stream")) {
    const messages = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line && line !== "[DONE]")
      .map((line) => JSON.parse(line));
    envelope =
      messages.findLast((message) => message?.result || message?.error) ??
      messages.at(-1);
  } else {
    envelope = JSON.parse(text);
  }

  if (!envelope || typeof envelope !== "object") {
    throw new CluaryCliError("INVALID_MCP_RESPONSE");
  }
  if (envelope.error) {
    throw new CluaryCliError("MCP_PROTOCOL_ERROR", {
      details: sanitizeMcpErrorDetails(envelope.error.message),
    });
  }

  const result = envelope.result;
  if (!result || typeof result !== "object") {
    throw new CluaryCliError("INVALID_MCP_RESPONSE");
  }
  if (result.isError === true) {
    const text = result.content?.find(
      (item) => item?.type === "text" && typeof item.text === "string",
    )?.text;
    const structured = result.structuredContent;
    const details = structured?.code
      ? [structured.code, structured.message, structured.resolution]
          .filter(Boolean)
          .join(" ")
      : text;
    throw new CluaryCliError("MCP_TOOL_ERROR", {
      details: sanitizeMcpErrorDetails(details),
    });
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent;
  }

  const textContent = result.content?.find(
    (item) => item?.type === "text" && typeof item.text === "string",
  )?.text;
  if (textContent === undefined) {
    return result.content ?? result;
  }

  try {
    return JSON.parse(textContent);
  } catch {
    return textContent;
  }
}

export async function callToolWithAuthorizationRetry(
  toolName,
  argumentsValue,
  dependencies = {},
) {
  const getCredential =
    dependencies.resolveCredential ?? (() => resolveCredential(dependencies));
  const performLogin = dependencies.login ?? login;
  const performToolCall =
    dependencies.callTool ??
    ((name, args, credential) =>
      callMcpTool(name, args, {
        token: credential.token,
        baseUrl: credential.baseUrl,
        fetch: dependencies.fetch,
      }));
  // Optional discovery for hosts that already have a tool catalogue.
  const listTools = dependencies.listTools;

  const performCompatibleToolCall = async (credential) => {
    if (listTools) {
      const availableTools = await listTools(credential);
      if (!availableTools.includes(toolName)) {
        throw new CluaryCliError("SERVER_CAPABILITY_UNAVAILABLE", {
          details: toolName,
        });
      }
    }
    return performToolCall(toolName, argumentsValue, credential);
  };

  const credential = await getCredential();
  if (!credential) {
    return performCompatibleToolCall(await performLogin(dependencies));
  }

  try {
    return await performCompatibleToolCall(credential);
  } catch (error) {
    if (error?.status !== 401) throw error;
    if (credential.source === "environment") {
      throw new CluaryCliError("INVALID_ENV_TOKEN", { cause: error });
    }
  }

  // A new grant can belong to a different library. Require the caller to
  // check the destination before submitting a write under that grant.
  if (
    [
      "cluary_create_note",
      "cluary_create_image_note",
      "cluary_prepare_image_upload",
      "cluary_update_note",
    ].includes(toolName)
  ) {
    throw new CluaryCliError("WRITE_REAUTH_REQUIRED");
  }
  const refreshedCredential = await performLogin({
    ...dependencies,
    baseUrl: credential.baseUrl,
  });
  if (
    normalizeBaseUrl(refreshedCredential.baseUrl) !==
    normalizeBaseUrl(credential.baseUrl)
  )
    throw new CluaryCliError("CREDENTIAL_ORIGIN_MISMATCH");
  return performCompatibleToolCall(refreshedCredential);
}

// Pin the private bucket, not every tenant on R2. On a storage migration,
// recompute with: printf %s "$R2_BUCKET_HOSTNAME" | shasum -a 256
const STORAGE_HOST_HASH =
  "b22c29ecfcd35d6c5eec3fc0fe8b014ccfc7152068e744d93f21d7eb208180b1";

function isCluaryStorageUrl(url, hostHash = STORAGE_HOST_HASH) {
  const signatures = url.searchParams.getAll("X-Amz-Signature");
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.hash &&
    url.pathname.length > 1 &&
    /^cluary\.[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(url.hostname) &&
    crypto.createHash("sha256").update(url.hostname).digest("hex") ===
      hostHash &&
    signatures.length === 1 &&
    /^[a-f0-9]{64}$/i.test(signatures[0])
  );
}

const previewExtensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
]);

async function previewAsset(assetId, dependencies) {
  const asset = await callToolWithAuthorizationRetry(
    "cluary_get_asset_access_url",
    { assetId },
    dependencies,
  );
  let directory, filePath;
  try {
    const url = new URL(asset.url);
    const extension = previewExtensions.get(asset.mimeType);
    if (
      asset.assetId !== assetId ||
      !extension ||
      !Number.isSafeInteger(asset.size) ||
      asset.size < 1 ||
      asset.size > 5 * 1024 * 1024 ||
      !isCluaryStorageUrl(url, dependencies.storageHostHash)
    )
      throw new Error();

    const fetchImpl = dependencies.fetch ?? globalThis.fetch;
    const response = await fetchImpl(url, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    const length = response.headers.get("content-length");
    const type = response.headers
      .get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    if (
      response.status !== 200 ||
      response.redirected ||
      !response.body ||
      type !== asset.mimeType ||
      (length !== null && Number(length) !== asset.size)
    ) {
      await response.body?.cancel();
      throw new Error();
    }

    // A missing or misleading Content-Length must not bypass the byte cap.
    const bytes = Buffer.alloc(asset.size);
    let offset = 0;
    for await (const chunk of response.body) {
      if (chunk.byteLength > bytes.length - offset) throw new Error();
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (offset !== asset.size || detectImageMimeType(bytes) !== asset.mimeType)
      throw new Error();

    directory = await mkdtemp(
      path.join(path.resolve(os.tmpdir()), "cluary-image-"),
    );
    filePath = path.join(
      directory,
      `preview-${crypto.randomUUID()}.${extension}`,
    );
    await writeFile(filePath, bytes, { flag: "wx", mode: 0o600 });
    return { filePath, mimeType: asset.mimeType, sizeBytes: offset };
  } catch {
    // Never expose the URL in a network error, raw MCP result or file name.
    if (filePath) await unlink(filePath).catch(() => {});
    if (directory) await rmdir(directory).catch(() => {});
    throw new CluaryCliError("IMAGE_PREVIEW_FAILED");
  }
}

async function cleanupPreview(filePath) {
  const directory = path.dirname(filePath);
  try {
    if (
      path.resolve(filePath) !== filePath ||
      path.dirname(directory) !== path.resolve(os.tmpdir()) ||
      !/^cluary-image-[A-Za-z0-9]{6}$/.test(path.basename(directory)) ||
      !/^preview-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(png|jpg|gif|webp|avif)$/.test(
        path.basename(filePath),
      )
    )
      throw new Error();
    const dir = await lstat(directory);
    if (!dir.isDirectory()) throw new Error();
    const file = await lstat(filePath);
    if (!file.isFile() || file.nlink !== 1) throw new Error();
    if (
      process.platform !== "win32" &&
      [dir, file].some(
        (item) => item.uid !== process.getuid() || (item.mode & 0o077) !== 0,
      )
    )
      throw new Error();
    await unlink(filePath);
    await rmdir(directory);
  } catch {
    throw new CluaryCliError("IMAGE_CLEANUP_FAILED");
  }
}

export async function uploadImageFile(input, dependencies = {}) {
  const filePath = path.resolve(requiredInputText(input?.filePath, "filePath"));
  const purpose = normalizeUploadPurpose(input?.purpose);
  const idempotencyKey = requiredInputText(
    input?.idempotencyKey,
    "idempotencyKey",
  );
  let bytes;

  try {
    bytes = await readFile(filePath);
  } catch (error) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: `Unable to read image file: ${error?.code ?? "unknown error"}.`,
    });
  }

  const maximumBytes = 5 * 1024 * 1024;
  if (bytes.length === 0 || bytes.length > maximumBytes) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: "Image files must be between 1 byte and 5 MB.",
    });
  }

  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: "Image must be JPEG, PNG, WebP, GIF, or AVIF.",
    });
  }

  const fileName = path.basename(filePath);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const prepared = await callToolWithAuthorizationRetry(
    "cluary_prepare_image_upload",
    {
      purpose,
      fileName,
      mimeType,
      sizeBytes: bytes.length,
      sha256,
      idempotencyKey,
    },
    dependencies,
  );

  if (
    typeof prepared?.uploadId !== "string" ||
    typeof prepared?.uploadUrl !== "string"
  ) {
    throw new CluaryCliError("INVALID_MCP_RESPONSE");
  }

  let uploadUrl;
  try {
    uploadUrl = new URL(prepared.uploadUrl);
  } catch {
    throw new CluaryCliError("INVALID_MCP_RESPONSE");
  }
  if (!isCluaryStorageUrl(uploadUrl, dependencies.storageHostHash)) {
    throw new CluaryCliError("INVALID_MCP_RESPONSE");
  }

  const fetchImpl = dependencies.fetch ?? globalThis.fetch;
  const uploaded = await fetchImpl(uploadUrl, {
    method: "PUT",
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(30_000),
    headers: normalizeUploadHeaders(prepared.requiredHeaders, mimeType),
    body: bytes,
  }).catch(() => {
    throw new CluaryCliError("IMAGE_UPLOAD_FAILED");
  });
  if (!uploaded.ok || uploaded.redirected) {
    throw new CluaryCliError("IMAGE_UPLOAD_FAILED", {
      status: uploaded.status,
    });
  }

  return {
    status: "uploaded",
    uploadId: prepared.uploadId,
    fileName,
    mimeType,
    sizeBytes: bytes.length,
    sha256,
  };
}

export function buildToolCall(argv) {
  const [command, ...rest] = argv;
  const flags = commandFlags(command, rest);

  if (command === "context") {
    return {
      toolName: "cluary_get_context",
      arguments: compactObject({
        query: requiredTextFlag(flags, "query"),
        maxTokens: integerFlag(flags, "max-tokens"),
        spaceIds: arrayFlag(flags, "space"),
        noteTypes: arrayFlag(flags, "type"),
      }),
    };
  }

  if (command === "search") {
    return {
      toolName: "cluary_search_notes",
      arguments: compactObject({
        query: requiredTextFlag(flags, "query"),
        mode: stringFlag(flags, "mode"),
        limit: integerFlag(flags, "limit", { max: 50 }),
        cursor: stringFlag(flags, "cursor"),
        spaceIds: arrayFlag(flags, "space"),
        noteTypes: arrayFlag(flags, "type"),
      }),
    };
  }

  if (command === "list") {
    return {
      toolName: "cluary_list_notes",
      arguments: compactObject({
        limit: integerFlag(flags, "limit", { max: 50 }),
        cursor: stringFlag(flags, "cursor"),
        spaceIds: arrayFlag(flags, "space"),
        noteTypes: arrayFlag(flags, "type"),
      }),
    };
  }

  if (command === "read") {
    return {
      toolName: "cluary_read_note",
      arguments: compactObject({
        noteId: requiredFlag(flags, "id"),
        maxTokens: integerFlag(flags, "max-tokens"),
        includeBlocks: booleanFlag(flags, "for-edit") ?? false,
        cursor: stringFlag(flags, "cursor"),
        includeMetadata: true,
        includeImageAssets: booleanFlag(flags, "images"),
      }),
    };
  }

  if (command === "create") {
    const body = stringFlag(flags, "body");
    const blocksJson = stringFlag(flags, "blocks-json");
    const markdown = stringFlag(flags, "markdown");
    const markdownFile = stringFlag(flags, "markdown-file");
    const contentInputCount = [body, blocksJson, markdown, markdownFile].filter(
      (value) => value !== undefined,
    ).length;
    if (contentInputCount > 1) {
      throw new CluaryCliError("INVALID_ARGUMENTS", {
        details:
          "Use only one of --body, --markdown, --markdown-file, or --blocks-json.",
      });
    }

    const markdownContent =
      markdownFile !== undefined
        ? readMarkdownInputFile(markdownFile)
        : validateMarkdownInput(markdown);
    const blocks =
      blocksJson !== undefined
        ? jsonArrayFlag(flags, "blocks-json")
        : body !== undefined
          ? bodyToParagraphBlocks(body)
          : markdownContent === undefined
            ? []
            : undefined;

    return {
      toolName: "cluary_create_note",
      arguments: compactObject({
        title: stringFlag(flags, "title"),
        spaceId: stringFlag(flags, "space"),
        markdown: markdownContent,
        blocks,
        attachments: attachmentFlags(flags),
        idempotencyKey: requiredFlag(flags, "idempotency-key"),
      }),
    };
  }

  if (command === "create-image-note") {
    return {
      toolName: "cluary_create_image_note",
      arguments: compactObject({
        uploadId: requiredFlag(flags, "upload-id"),
        title: stringFlag(flags, "title"),
        descriptionMarkdown: stringFlag(flags, "description-markdown"),
        spaceId: stringFlag(flags, "space"),
        sourceUrl: stringFlag(flags, "source-url"),
        idempotencyKey: requiredFlag(flags, "idempotency-key"),
      }),
    };
  }

  if (command === "update") {
    return {
      toolName: "cluary_update_note",
      arguments: compactObject({
        noteId: requiredFlag(flags, "id"),
        baseRevision: requiredIntegerFlag(flags, "base-revision"),
        title: stringFlag(flags, "title"),
        operations: jsonArrayFlag(flags, "operations-json", { nonEmpty: true }),
        idempotencyKey: requiredFlag(flags, "idempotency-key"),
      }),
    };
  }

  if (command === "spaces") {
    assertNoFlags(flags);
    return {
      toolName: "cluary_list_spaces",
      arguments: {},
    };
  }

  throw new CluaryCliError("UNKNOWN_COMMAND");
}

export async function main(argv, dependencies = {}) {
  const write =
    dependencies.write ?? ((value) => process.stdout.write(`${value}\n`));
  const [command, subcommand] = argv;

  if (!command || command === "help" || command === "--help") {
    write(usage());
    return;
  }

  if (command === "auth" && subcommand === "migrate") {
    if (argv.length !== 4) throw new CluaryCliError("MIGRATION_SOURCE_INVALID");
    await migrateCredential(argv[2], argv[3], dependencies);
    write(
      `Copied the credential locally for ${DEFAULT_BASE_URL}. No connection was attempted.`,
    );
    return;
  }
  if (command === "auth" && argv.length !== 2)
    throw new CluaryCliError("INVALID_ARGUMENTS");
  if (command === "auth" && subcommand === "login") {
    await login({ ...dependencies, write });
    return;
  }
  if (command === "auth" && subcommand === "logout") {
    await logout({ ...dependencies, write });
    return;
  }
  if (command === "status") {
    const flags = commandFlags("status", argv.slice(1));
    const credential = await (
      dependencies.resolveCredential ?? resolveCredential
    )(dependencies);
    const status = {
      configured: !!credential,
      verified: false,
      source: credential?.source,
      baseUrl: credential?.baseUrl,
      profile:
        credential?.source === "environment"
          ? undefined
          : credentialProfile(dependencies.env ?? process.env),
    };
    if (credential && flags.has("verify")) {
      try {
        const result = await (dependencies.callTool ?? callMcpTool)(
          "cluary_list_spaces",
          {},
          { ...credential, fetch: dependencies.fetch },
        );
        if (!Array.isArray(result?.spaces))
          throw new CluaryCliError("INVALID_MCP_RESPONSE");
        status.verified = true;
        status.connectionName = result.connectionName;
        status.spaceCount = result.spaces.length;
        if (result.spaces.every((s) => typeof s.canCreateNote === "boolean")) {
          status.permissions = Object.fromEntries(
            ["canCreateNote", "canCreateImageNote", "canUpdateNote"].map(
              (key) => [key, result.spaces.some((space) => space[key])],
            ),
          );
        }
      } catch (error) {
        status.error =
          error.status === 401
            ? credential.source === "environment"
              ? "INVALID_ENV_TOKEN"
              : "UNAUTHORIZED"
            : (error.code ?? "VERIFICATION_FAILED");
      }
    }
    write(formatResult(status));
    return;
  }
  if (command === "asset-image") {
    const flags = commandFlags(command, argv.slice(1));
    const result = await previewAsset(
      requiredTextFlag(flags, "id"),
      dependencies,
    );
    write(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "asset-cleanup") {
    const flags = commandFlags(command, argv.slice(1));
    await cleanupPreview(requiredFlag(flags, "file"));
    write(JSON.stringify({ removed: true }));
    return;
  }
  if (command === "upload-image") {
    const flags = commandFlags(command, argv.slice(1));
    const result = await uploadImageFile(
      {
        filePath: requiredFlag(flags, "file"),
        purpose: requiredFlag(flags, "purpose"),
        idempotencyKey: requiredFlag(flags, "idempotency-key"),
      },
      dependencies,
    );
    write(formatResult(result));
    return;
  }

  const tool = buildToolCall(argv);
  const result = await callToolWithAuthorizationRetry(
    tool.toolName,
    tool.arguments,
    dependencies,
  );
  write(formatResult(result, { remote: true }));
}

export function formatCliError(error) {
  const messages = {
    EEXIST: "An existing Cluary credential was left unchanged.",
    UNSAFE_CREDENTIAL_PATH:
      "Cluary requires an owned, regular credential file in a private directory.",
    INVALID_BASE_URL: "Use the HTTPS origin for Cluary production or staging.",
    INVALID_AUTHORIZATION_URL:
      "Cluary returned an unexpected authorization link. Login stopped.",
    CREDENTIAL_ORIGIN_MISMATCH:
      "Choose the Cluary profile for the configured origin.",
    IMAGE_UPLOAD_FAILED:
      "Image upload failed. Reuse the same key only for an identical retry.",
    MIGRATION_OVERRIDE:
      "Unset CLUARY_ACCESS_TOKEN and CLUARY_BASE_URL before migrating.",
    MIGRATION_SOURCE_INVALID:
      "Check the previous credential file and its HTTPS origin, or use auth login.",
    WRITE_REAUTH_REQUIRED:
      "Sign in again and verify the destination before retrying this write.",
    INVALID_PROFILE:
      "Use a lowercase profile name containing letters, digits, underscores or hyphens.",
    MANAGED_TOKEN:
      "A managed credential is set. Use status --verify to check it.",
    INVALID_ARGUMENTS: "Invalid arguments. Run --help for supported commands.",
    UNAUTHORIZED:
      "Authorization was rejected. Verify your connection in Cluary Settings.",
    NETWORK_ERROR:
      "Could not reach Cluary. Check the connection. Retry an uncertain write only with the original idempotency key.",
    MCP_FORBIDDEN:
      "MCP access denied. Check the configured origin and permissions.",
    RATE_LIMITED: "Too many requests. Retry later.",
    SERVICE_UNAVAILABLE:
      "Cluary is temporarily unavailable. Retry with the same credentials.",
    MCP_HTTP_ERROR: `Cluary returned HTTP ${error?.status}. Check the endpoint.`,
    UNSUPPORTED_PROTOCOL:
      "This MCP protocol version is unsupported. Check for a Skill update.",
    INVALID_MCP_RESPONSE: "The MCP endpoint returned an invalid response.",
    ACCESS_DENIED: "Cluary authorization was denied.",
    EXPIRED_TOKEN: "Cluary authorization expired. Run the request again.",
    INVALID_GRANT: "This Cluary authorization request is no longer valid.",
    INVALID_ENV_TOKEN:
      "CLUARY_ACCESS_TOKEN is invalid. Remove or replace it; browser authorization is disabled while it is set.",
    LOGOUT_INCOMPLETE:
      "LOGOUT_INCOMPLETE: remote revocation failed, so the local credential was kept.",
    IMAGE_PREVIEW_FAILED:
      "Could not safely load this Cluary image. Open the note in Cluary instead.",
    IMAGE_CLEANUP_FAILED:
      "Could not remove the preview. Check the exact filePath from asset-image.",
    UNKNOWN_COMMAND: "Unknown Cluary command. Run with --help.",
  };
  if (
    (error?.code === "MCP_TOOL_ERROR" ||
      error?.code === "MCP_PROTOCOL_ERROR") &&
    error.details
  ) {
    return `Cluary command failed: ${error.details}`;
  }
  if (error?.code === "INVALID_ARGUMENTS" && error.details) {
    return `Invalid Cluary command arguments: ${error.details}`;
  }
  if (error?.code === "SERVER_CAPABILITY_UNAVAILABLE" && error.details) {
    return `Cluary server capability is not deployed yet: ${error.details}. Other compatible features remain available.`;
  }
  return messages[error?.code] || "Cluary command failed.";
}

function credentialOptions(options) {
  return {
    env: options.env,
    platform: options.platform,
    homeDir: options.homeDir,
    configHome: options.configHome,
  };
}

function normalizeBaseUrl(value) {
  const raw =
    typeof value === "string" && value.trim() ? value.trim() : DEFAULT_BASE_URL;
  const origin = raw.replace(/\/$/, "");
  if (!CLUARY_ORIGINS.has(origin)) {
    throw new CluaryCliError("INVALID_BASE_URL");
  }
  return origin;
}

function authorizationUrl(value, origin, code) {
  try {
    const parsed = new URL(value);
    const urlCode = parsed.searchParams.get("code");
    if (
      !CLUARY_ORIGINS.has(parsed.origin) ||
      (origin && parsed.origin !== origin) ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      !/^\/(?:en|zh)\/agent-access\/authorize$/.test(parsed.pathname) ||
      (code !== undefined &&
        !/^KF-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code)) ||
      (parsed.search &&
        (!/^\?code=KF-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(
          parsed.search,
        ) ||
          (code !== undefined && urlCode !== code)))
    )
      throw new Error();
    return parsed;
  } catch {
    throw new CluaryCliError("INVALID_AUTHORIZATION_URL");
  }
}

async function readJsonResponse(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function positiveNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function nonNegativeNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function requiredInputText(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: `${name} is required.`,
    });
  }
  return value.trim();
}

function normalizeUploadPurpose(value) {
  const normalized = requiredInputText(value, "purpose").replaceAll("-", "_");
  if (!["image_note", "note_block"].includes(normalized)) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: "--purpose must be image-note or note-block.",
    });
  }
  return normalized;
}

function detectImageMimeType(bytes) {
  if (
    bytes.length >= 8 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  const header = bytes.subarray(0, 12).toString("ascii");
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) {
    return "image/gif";
  }
  if (header.startsWith("RIFF") && header.slice(8, 12) === "WEBP") {
    return "image/webp";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(4, 8).toString("ascii") === "ftyp" &&
    ["avif", "avis"].includes(bytes.subarray(8, 12).toString("ascii"))
  ) {
    return "image/avif";
  }
  return undefined;
}

function normalizeUploadHeaders(value, mimeType) {
  if (value === undefined) return { "Content-Type": mimeType };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CluaryCliError("INVALID_MCP_RESPONSE");
  }
  const entries = Object.entries(value);
  if (
    entries.length !== 1 ||
    entries[0][0].toLowerCase() !== "content-type" ||
    entries[0][1] !== mimeType
  ) {
    throw new CluaryCliError("INVALID_MCP_RESPONSE");
  }
  return { "Content-Type": mimeType };
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

const commandOptions = new Map(
  Object.entries({
    context: "query max-tokens space type",
    search: "query mode limit cursor space type",
    list: "limit cursor space type",
    read: "id max-tokens images for-edit cursor",
    spaces: "",
    status: "verify",
    create:
      "title space body markdown markdown-file blocks-json attachment idempotency-key",
    update: "id base-revision title operations-json idempotency-key",
    "upload-image": "file purpose idempotency-key",
    "create-image-note":
      "upload-id title description-markdown space source-url idempotency-key",
    "asset-image": "id",
    "asset-cleanup": "file",
  }),
);

function commandFlags(command, args) {
  const options = commandOptions.get(command);
  if (options === undefined) throw new CluaryCliError("UNKNOWN_COMMAND");
  const flags = parseFlags(args);
  for (const key of flags.keys()) {
    if (!options.split(" ").includes(key))
      throw new CluaryCliError("INVALID_ARGUMENTS", {
        details: `Unsupported option for ${command}.`,
      });
  }
  if (
    flags.has("mode") &&
    !["hybrid", "keyword", "semantic"].includes(stringFlag(flags, "mode"))
  )
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: "Use hybrid, keyword or semantic.",
    });
  if (
    arrayFlag(flags, "type")?.some(
      (type) =>
        ![
          "NOTE",
          "IMAGE",
          "PDF",
          "VIDEO",
          "FILE",
          "WEB_CLIP",
          "EXCERPT",
        ].includes(type),
    )
  )
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: "Unsupported note type.",
    });
  return flags;
}

function parseFlags(args) {
  const flags = new Map();

  for (let index = 0; index < args.length; index += 1) {
    const part = args[index];
    if (!part?.startsWith("--")) {
      throw new CluaryCliError("INVALID_ARGUMENTS");
    }

    const name = part.slice(2);
    if (["images", "verify", "for-edit"].includes(name)) {
      if (flags.has(name)) throw new CluaryCliError("INVALID_ARGUMENTS");
      flags.set(name, true);
      continue;
    }

    const value = args[index + 1];
    if (!value || value.startsWith("--")) {
      throw new CluaryCliError("INVALID_ARGUMENTS");
    }
    index += 1;
    const current = flags.get(name);
    flags.set(name, current === undefined ? value : [].concat(current, value));
  }

  return flags;
}

function stringFlag(flags, name) {
  const value = flags.get(name);
  if (Array.isArray(value)) {
    throw new CluaryCliError("INVALID_ARGUMENTS");
  }
  return typeof value === "string" ? value : undefined;
}

function requiredFlag(flags, name) {
  const value = stringFlag(flags, name);
  if (!value) throw new CluaryCliError("MISSING_REQUIRED_ARGUMENT");
  return value;
}

function requiredTextFlag(flags, name) {
  const value = requiredFlag(flags, name).trim();
  if (!value) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: `--${name} must contain non-whitespace text.`,
    });
  }
  return value;
}

function integerFlag(flags, name, { max = Number.POSITIVE_INFINITY } = {}) {
  const value = stringFlag(flags, name);
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0 || number > max) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: Number.isFinite(max)
        ? `--${name} must be an integer between 1 and ${max}.`
        : `--${name} must be a positive integer.`,
    });
  }
  return number;
}

function requiredIntegerFlag(flags, name) {
  const value = integerFlag(flags, name);
  if (value === undefined) {
    throw new CluaryCliError("MISSING_REQUIRED_ARGUMENT");
  }
  return value;
}

function jsonArrayFlag(flags, name, { nonEmpty = false } = {}) {
  const value = requiredFlag(flags, name);
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new CluaryCliError("INVALID_ARGUMENTS");
  }
  if (!Array.isArray(parsed) || (nonEmpty && parsed.length === 0)) {
    throw new CluaryCliError("INVALID_ARGUMENTS");
  }
  return parsed;
}

function bodyToParagraphBlocks(body) {
  if (body === undefined) return [];

  return body
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((text) => ({
      type: "paragraph",
      content: [{ type: "text", text, styles: {} }],
    }));
}

function validateMarkdownInput(markdown) {
  if (markdown === undefined) return undefined;
  if (!markdown.trim()) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: "Markdown must contain non-whitespace text.",
    });
  }
  if (markdown.length > 200_000) {
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: "Markdown must be 200,000 characters or fewer.",
    });
  }
  return markdown;
}

function readMarkdownInputFile(filePath) {
  try {
    return validateMarkdownInput(
      readFileSync(path.resolve(filePath), { encoding: "utf8" }),
    );
  } catch (error) {
    if (error instanceof CluaryCliError) throw error;
    throw new CluaryCliError("INVALID_ARGUMENTS", {
      details: `Unable to read --markdown-file: ${error?.code ?? "unknown error"}.`,
    });
  }
}

function arrayFlag(flags, name) {
  const value = flags.get(name);
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value : [value];
}

function attachmentFlags(flags) {
  const values = arrayFlag(flags, "attachment");
  if (!values) return undefined;

  const seen = new Set();
  return values.map((value) => {
    const separator = typeof value === "string" ? value.indexOf("=") : -1;
    const ref = separator > 0 ? value.slice(0, separator).trim() : "";
    const uploadId = separator > 0 ? value.slice(separator + 1).trim() : "";
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(ref) || !uploadId || seen.has(ref)) {
      throw new CluaryCliError("INVALID_ARGUMENTS", {
        details: "Each --attachment must be a unique ref=uploadId pair.",
      });
    }
    seen.add(ref);
    return { ref, uploadId };
  });
}

function booleanFlag(flags, name) {
  return flags.get(name) === true ? true : undefined;
}

function assertNoFlags(flags) {
  if (flags.size > 0) throw new CluaryCliError("INVALID_ARGUMENTS");
}

function compactObject(value) {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  );
}

function sanitizeMcpErrorDetails(value) {
  if (typeof value !== "string") return undefined;
  const normalized = redactSecrets(
    value.replace(/\x1B\[[0-?]*[ -\/]*[@-~]/g, ""),
  )
    .replace(/https?:\/\/[^\s"'<>]+\?[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .trim();
  if (!normalized) return undefined;
  return normalized.slice(0, 2_000);
}

function usage() {
  return [
    "Cluary Skill CLI",
    "",
    "  auth login",
    "  auth logout",
    "  auth migrate <absolute-credential-file> <previous-https-origin>",
    "  status [--verify]",
    "  context --query <text>",
    "  search --query <text>",
    "  list [--limit <1-50>] [--cursor <cursor>] [--space <id>] [--type <type>]",
    "  read --id <noteId> [--images] [--for-edit] [--cursor <cursor>] [--max-tokens <n>]",
    "  spaces",
    "  upload-image --file <path> --purpose <image-note|note-block> --idempotency-key <key>",
    "  create --title <text> [--space <id>] [--body <text> | --markdown <text> | --markdown-file <path> | --blocks-json <json>] --idempotency-key <key>",
    "  create-image-note --upload-id <uploadId> [--title <text>] [--description-markdown <text>] [--space <id>] --idempotency-key <key>",
    "  update --id <noteId> --base-revision <number> --operations-json <json> --idempotency-key <key>",
    "  asset-image --id <assetId>",
    "  asset-cleanup --file <filePath>",
  ].join("\n");
}

if (
  import.meta.main ??
  (process.argv[1] &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
