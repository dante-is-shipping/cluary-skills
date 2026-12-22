import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { formatCliError, main } from "../scripts/cluary.mjs";

const hostname = `cluary.${"0".repeat(32)}.r2.cloudflarestorage.com`;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const signature = "a".repeat(64);
const url = `https://${hostname}/image?X-Amz-Signature=${signature}`;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR3kAAAAASUVORK5CYII=",
  "base64",
);
const image = {
  assetId: "test-image",
  fileName: "../../private-file-name.png",
  mimeType: "image/png",
  size: png.length,
  url,
};
const preview = ["asset-image", "--id", image.assetId];
const cleanup = (filePath) => ["asset-cleanup", "--file", filePath];
const response = (body = png, headers = {}) =>
  new Response(body, {
    headers: { "Content-Type": "image/png", ...headers },
  });

function fixture(asset = image) {
  const writes = [];
  const requests = [];
  const dependencies = {
    storageHostHash: hash(hostname),
    resolveCredential: async () => ({
      token: "test-only",
      source: "environment",
    }),
    async callTool(name, args) {
      assert.equal(name, "cluary_get_asset_access_url");
      assert.deepEqual(args, { assetId: image.assetId });
      return asset;
    },
    async fetch(requestUrl, options) {
      requests.push({ url: requestUrl.href, options });
      return response();
    },
    write(value) {
      writes.push(value);
    },
  };
  return { writes, requests, dependencies };
}

test("a signed image stays inside the client and only a private preview is returned", async (t) => {
  const { writes, requests, dependencies } = fixture();
  await main(preview, dependencies);
  const { filePath } = JSON.parse(writes[0]);
  const directory = path.dirname(filePath);
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0]), {
    filePath,
    mimeType: "image/png",
    sizeBytes: png.length,
  });
  assert.doesNotMatch(writes[0], /private-file-name|https:|X-Amz|test-only/);
  assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
  assert.match(path.basename(filePath), /^preview-.+\.png$/);
  assert.deepEqual(await readFile(filePath), png);
  if (process.platform !== "win32") {
    assert.equal((await lstat(directory)).mode & 0o777, 0o700);
    assert.equal((await lstat(filePath)).mode & 0o777, 0o600);
  }
  assert.equal(requests.length, 1);
  const [{ url: target, options }] = requests;
  assert.equal(target, url);
  assert.equal(options.method, "GET");
  assert.equal(options.credentials, "omit");
  assert.equal(options.redirect, "error");
  assert.equal(options.cache, "no-store");
  assert.equal(options.headers, undefined);
  assert.ok(options.signal instanceof AbortSignal);
  await main(cleanup(filePath), dependencies);
  assert.deepEqual(JSON.parse(writes[1]), { removed: true });
  assert.equal(requests.length, 1);
  await assert.rejects(lstat(directory), { code: "ENOENT" });
});

test("the old command cannot print credentials or request a URL", async () => {
  const { writes, requests, dependencies } = fixture();
  await assert.rejects(
    main(["asset-url", "--id", image.assetId], dependencies),
    {
      code: "UNKNOWN_COMMAND",
    },
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(requests, []);
});

test("reject unrelated buckets, malformed signatures and invalid metadata before downloading", async () => {
  for (const item of [
    { url: url.replace("https:", "http:") },
    { url: url.replace(hostname, "127.0.0.1") },
    { url: url.replace(hostname, hostname + ".example.org") },
    { url: url.replace(hostname, "user:password@" + hostname) },
    { url: url.replace(hostname, hostname + ":8080") },
    { url: url.replace("0", "1") },
    { url: url.split("?")[0] },
    { url: url + "&X-Amz-Signature=" + signature },
    { url: url + "#extra" },
    { url: "invalid" },
    { mimeType: "image/svg+xml" },
    { assetId: "another-asset" },
    { size: 5 * 1024 * 1024 + 1 },
    { size: 0 },
    { size: "7" },
  ]) {
    const { writes, requests, dependencies } = fixture({ ...image, ...item });
    await assert.rejects(main(preview, dependencies), {
      code: "IMAGE_PREVIEW_FAILED",
    });
    assert.deepEqual(requests, []);
    assert.deepEqual(writes, []);
  }
  const { requests, dependencies } = fixture();
  delete dependencies.storageHostHash;
  await assert.rejects(main(preview, dependencies), {
    code: "IMAGE_PREVIEW_FAILED",
  });
  assert.deepEqual(requests, []);
});

test("network errors, redirects, wrong image types and byte mismatches fail without secrets", async () => {
  for (const fetch of [
    async () => {
      throw new Error("Timed out: " + url);
    },
    async () => Response.redirect("https://example.org/other"),
    async () => response(png, { "content-type": "text/html" }),
    async () => response(png, { "content-length": "999999999" }),
    async () => response(Buffer.alloc(png.length)),
    async () => response(png.subarray(0, -1)),
    async () => response(Buffer.concat([png, png])),
  ]) {
    const { writes, dependencies } = fixture();
    await assert.rejects(main(preview, { ...dependencies, fetch }), (error) => {
      assert.equal(error.code, "IMAGE_PREVIEW_FAILED");
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(formatCliError(error), /X-Amz|https:|test-only/);
      return true;
    });
    assert.deepEqual(writes, []);
  }
});

test("preview cleanup cannot follow a link or recursively delete unrelated files", async (t) => {
  const { writes, dependencies } = fixture();
  await main(preview, dependencies);
  const { filePath } = JSON.parse(writes[0]);
  const directory = path.dirname(filePath);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const other = path.join(directory, "unrelated.png");
  await writeFile(other, "keep", { mode: 0o600 });
  const refused = { code: "IMAGE_CLEANUP_FAILED" };
  await assert.rejects(main(cleanup(other), dependencies), refused);
  await assert.rejects(
    main(
      cleanup(
        directory +
          "/../" +
          path.basename(directory) +
          "/" +
          path.basename(filePath),
      ),
      dependencies,
    ),
    refused,
  );
  if (process.platform !== "win32") {
    await unlink(filePath);
    await symlink(other, filePath);
    await assert.rejects(main(cleanup(filePath), dependencies), refused);
    assert.equal((await lstat(filePath)).isSymbolicLink(), true);
    await unlink(filePath);
    await writeFile(filePath, png, { mode: 0o600 });
  }
  await assert.rejects(main(cleanup(filePath), dependencies), refused);
  assert.equal(await readFile(other, "utf8"), "keep");
});
