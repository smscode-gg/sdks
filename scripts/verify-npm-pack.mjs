import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

export const PACKAGE_NAME = "@smscode/sdk";
export const EXPECTED_REPO_URL = "git+https://github.com/smscode-gg/sdks.git";
export const EXPECTED_REPO_DIRECTORY = "packages/sdk-js";
export const REGISTRY_PACKUMENT_URL = "https://registry.npmjs.org/@smscode%2Fsdk";
export const REGISTRY_TIMEOUT_MS = 15_000;
export const MIN_NODE_VERSION = "22.14.0";
export const MIN_NPM_VERSION = "11.5.1";
export const EXPECTED_TARBALL_ENTRIES = Object.freeze([
  "package/LICENSE",
  "package/README.md",
  "package/dist/index.cjs",
  "package/dist/index.d.cts",
  "package/dist/index.d.ts",
  "package/dist/index.js",
  "package/package.json",
]);

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const STABLE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const NUMERIC_IDENT_RE = /^(0|[1-9]\d*)$/;
const PAX_LEN_RE = /^[1-9]\d*$/;
const OCTAL_RE = /^[0-7]+$/;

const TAR_BLOCK_SIZE = 512;
const MAX_TAR_BYTES = 16 * 1024 * 1024;
const TYPEFLAG_AREG = 0x00;
const TYPEFLAG_REG = 0x30;
const TYPEFLAG_PAX = 0x78;
const USTAR_MAGIC = Buffer.from([0x75, 0x73, 0x74, 0x61, 0x72, 0x00]);
const USTAR_VERSION = Buffer.from("00", "ascii");
const GNU_MAGIC = Buffer.from("ustar ", "ascii");
const GNU_VERSION = Buffer.from([0x20, 0x00]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ALLOWED_PAX_KEYS = new Set([
  "path",
  "size",
  "mtime",
  "atime",
  "ctime",
  "uid",
  "gid",
  "uname",
  "gname",
]);

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isAllZero(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function readCString(buf, start, end) {
  let nulIndex = end;
  for (let i = start; i < end; i += 1) {
    if (buf[i] === 0) {
      nulIndex = i;
      break;
    }
  }
  return UTF8_DECODER.decode(buf.subarray(start, nulIndex));
}

function parseOctalField(buf, start, end, fieldName) {
  let trimEnd = end;
  while (trimEnd > start && (buf[trimEnd - 1] === 0 || buf[trimEnd - 1] === 0x20)) {
    trimEnd -= 1;
  }
  let trimStart = start;
  while (trimStart < trimEnd && buf[trimStart] === 0x20) {
    trimStart += 1;
  }
  const raw = buf.subarray(trimStart, trimEnd).toString("latin1");
  if (!OCTAL_RE.test(raw)) {
    throw new Error(`Invalid tar octal ${fieldName}`);
  }
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Out-of-range tar ${fieldName}`);
  }
  return parsed;
}

function parseTarSize(buf, start, end) {
  if ((buf[start] & 0x80) !== 0) {
    // POSIX/GNU base-256 binary size encoding; 0xff denotes negative sizes.
    if (buf[start] !== 0x80) {
      throw new Error("Refused negative or unsupported binary tar size");
    }
    let value = 0n;
    for (let i = start + 1; i < end; i += 1) {
      value = (value << 8n) | BigInt(buf[i]);
    }
    if (value > BigInt(MAX_TAR_BYTES)) {
      throw new Error("Tar entry size exceeds maximum allowed archive size");
    }
    return Number(value);
  }
  return parseOctalField(buf, start, end, "size");
}

function validateHeaderChecksum(header) {
  const stored = parseOctalField(header, 148, 156, "checksum");
  let computed = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    computed += i >= 148 && i < 156 ? 0x20 : header[i];
  }
  if (computed !== stored) {
    throw new Error(`Invalid tar header checksum: stored=${stored} computed=${computed}`);
  }
}

function parsePaxRecords(payload) {
  if (payload.length === 0) {
    throw new Error("Empty PAX extended header payload is not permitted");
  }
  const pax = {};
  let pos = 0;
  while (pos < payload.length) {
    const spaceIdx = payload.indexOf(0x20, pos);
    if (spaceIdx <= pos) {
      throw new Error("Malformed PAX extended header: missing record length separator");
    }
    const lenStr = payload.subarray(pos, spaceIdx).toString("latin1");
    if (!PAX_LEN_RE.test(lenStr)) {
      throw new Error(`Malformed PAX extended header record length: ${lenStr}`);
    }
    const recordLen = Number(lenStr);
    const recordEnd = pos + recordLen;
    if (
      !Number.isSafeInteger(recordLen) ||
      recordEnd <= spaceIdx + 1 ||
      recordEnd > payload.length ||
      payload[recordEnd - 1] !== 0x0a
    ) {
      throw new Error("Malformed PAX extended header record bounds");
    }
    const body = UTF8_DECODER.decode(payload.subarray(spaceIdx + 1, recordEnd - 1));
    const eqIdx = body.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error("Malformed PAX extended header record: missing '='");
    }
    const key = body.slice(0, eqIdx);
    const value = body.slice(eqIdx + 1);
    if (!ALLOWED_PAX_KEYS.has(key)) {
      throw new Error(`Refused unsupported PAX extended header key: ${key}`);
    }
    if (key === "path") {
      if (Object.hasOwn(pax, "path")) {
        throw new Error("Duplicate PAX path record");
      }
      if (value.length === 0 || value.indexOf(String.fromCharCode(0)) !== -1) {
        throw new Error("Invalid PAX path value");
      }
      pax.path = value;
    } else if (key === "size") {
      if (Object.hasOwn(pax, "size")) {
        throw new Error("Duplicate PAX size record");
      }
      if (!NUMERIC_IDENT_RE.test(value)) {
        throw new Error(`Invalid PAX size value: ${value}`);
      }
      const parsedSize = Number(value);
      if (!Number.isSafeInteger(parsedSize) || parsedSize > MAX_TAR_BYTES) {
        throw new Error(`Out-of-range PAX size value: ${value}`);
      }
      pax.size = parsedSize;
    }
    pos = recordEnd;
  }
  return pax;
}

const STRIPPED_NPM_ENV_RE = /^(?:node_auth_token|npm_token|npm_id_token|npm_config_.*)$/i;
const SUBPROCESS_MAX_BUFFER = 10 * 1024 * 1024;
const SUBPROCESS_ERROR_TAIL_CHARS = 2000;
const MINIMAL_NPM_VERSION_ENV_KEYS = ["LANG", "LC_ALL", "TERM"];

/**
 * Return a shallow child environment with npm auth, ID-token, and
 * `npm_config_*` variables removed case-insensitively and a fallback to
 * process.env.PATH when PATH is not a string.
 */
export function stripNpmAuthEnv(env = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (STRIPPED_NPM_ENV_RE.test(key)) continue;
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  if (typeof clean.PATH !== "string") {
    if (typeof process.env.PATH === "string") {
      clean.PATH = process.env.PATH;
    } else {
      delete clean.PATH;
    }
  }
  return clean;
}

function formatErrorDetail(err) {
  if (!(err instanceof Error)) return String(err);
  if (err.cause instanceof Error && err.cause.message) {
    return `${err.message} (${err.cause.message})`;
  }
  return err.message;
}

function createEmptyUserconfigFile(filePath) {
  const resolvedPath = resolve(filePath);
  if (resolvedPath === "/dev/null") {
    throw new Error("Isolated npm userconfig path must not be /dev/null");
  }
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(resolvedPath, flags, 0o600);
  closeSync(fd);
  return resolvedPath;
}

function withIsolatedUserconfig(env, fn) {
  if (typeof env.RUNNER_TEMP === "string" && env.RUNNER_TEMP.length > 0) {
    const runnerTempDir = resolve(env.RUNNER_TEMP);
    let tempStat;
    try {
      tempStat = statSync(runnerTempDir);
    } catch (err) {
      throw new Error(
        `Cannot inspect RUNNER_TEMP directory ${runnerTempDir}: ${formatErrorDetail(err)}`,
      );
    }
    if (!tempStat.isDirectory()) {
      throw new Error(`RUNNER_TEMP must be a directory: ${runnerTempDir}`);
    }
    const emptyNpmrc = createEmptyUserconfigFile(join(runnerTempDir, "empty.npmrc"));
    return fn(emptyNpmrc);
  }
  const scratchDir = mkdtempSync(join(tmpdir(), "verify-npm-pack-npmrc-"));
  try {
    const emptyNpmrc = createEmptyUserconfigFile(join(scratchDir, "empty.npmrc"));
    return fn(emptyNpmrc);
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function runSubprocess(command, args, { cwd, env }) {
  const label = `${command} ${args.join(" ")}`;
  const res = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: SUBPROCESS_MAX_BUFFER,
  });
  if (res.error) {
    throw new Error(`Command failed to start (${label}): ${formatErrorDetail(res.error)}`);
  }
  if (res.signal !== null) {
    throw new Error(`Command terminated by signal ${res.signal} (${label})`);
  }
  if (res.status !== 0) {
    const output = [res.stdout || "", res.stderr || ""].filter(Boolean).join("\n").trim();
    const detail = output.length > 0 ? `: ${output.slice(-SUBPROCESS_ERROR_TAIL_CHARS)}` : "";
    throw new Error(`Command exited with code ${res.status} (${label})${detail}`);
  }
  return res.stdout ?? "";
}

function buildMinimalNpmVersionEnv(env, scratchDir) {
  const minimal = {
    HOME: scratchDir,
    TMPDIR: scratchDir,
  };
  if (typeof env?.PATH === "string") {
    minimal.PATH = env.PATH;
  } else if (typeof process.env.PATH === "string") {
    minimal.PATH = process.env.PATH;
  }
  for (const key of MINIMAL_NPM_VERSION_ENV_KEYS) {
    if (typeof env?.[key] === "string") {
      minimal[key] = env[key];
    }
  }
  return minimal;
}

function readNpmVersion(env) {
  const scratchDir = mkdtempSync(join(tmpdir(), "verify-npm-pack-npmrc-"));
  try {
    const emptyNpmrc = createEmptyUserconfigFile(join(scratchDir, "empty.npmrc"));
    const out = runSubprocess(
      "npm",
      ["--version", "--userconfig", emptyNpmrc, "--globalconfig", "/dev/null"],
      { cwd: scratchDir, env: buildMinimalNpmVersionEnv(env, scratchDir) },
    );
    return out.trim();
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Parse a SemVer 2.0.0 string strictly, rejecting non-strings, whitespace,
 * leading zeros, and malformed prerelease or build metadata identifiers.
 */
export function parseSemver(raw) {
  if (typeof raw !== "string") {
    throw new Error("SemVer value must be a string");
  }
  const match = SEMVER_RE.exec(raw);
  if (!match) {
    throw new Error(`Invalid SemVer 2.0.0 string: ${raw}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    throw new Error(`SemVer numeric component out of safe integer range: ${raw}`);
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ? match[4].split(".") : [],
    build: match[5] ? match[5].split(".") : [],
    raw,
  };
}

/**
 * Compare two SemVer 2.0.0 strings according to SemVer 2.0.0 section 11 precedence.
 * Returns -1 if a < b, 0 if a == b, and 1 if a > b.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = NUMERIC_IDENT_RE.test(ai);
    const bNum = NUMERIC_IDENT_RE.test(bi);
    if (aNum && bNum) {
      const aBig = BigInt(ai);
      const bBig = BigInt(bi);
      return aBig < bBig ? -1 : 1;
    }
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

const MANUAL_FORBIDDEN_WORKFLOW_ENV_KEYS = [
  "GITHUB_ACTIONS",
  "GITHUB_REF",
  "GITHUB_SHA",
  "COMMIT_SHA",
];

function validateReleaseExpectations(env) {
  if (typeof env !== "object" || env === null) {
    throw new Error("Environment object is required");
  }
  const expectedVersion = env.EXPECTED_VERSION;
  if (typeof expectedVersion !== "string" || !STABLE_VERSION_RE.test(expectedVersion)) {
    throw new Error(`EXPECTED_VERSION must be a stable X.Y.Z SemVer (got ${String(expectedVersion)})`);
  }
  parseSemver(expectedVersion);
  const expectedSha256 = env.EXPECTED_SHA256;
  if (typeof expectedSha256 !== "string" || !SHA256_RE.test(expectedSha256)) {
    throw new Error("EXPECTED_SHA256 must be a 64-character lowercase hex SHA-256");
  }
  return { expectedVersion, expectedSha256 };
}

function validateManualInputs(env, manualCommitSha) {
  if (typeof env !== "object" || env === null) {
    throw new Error("Environment object is required");
  }
  for (const key of MANUAL_FORBIDDEN_WORKFLOW_ENV_KEYS) {
    if (typeof env[key] === "string" && env[key].length > 0) {
      throw new Error(`--manual-commit-sha is not permitted when ${key} is set`);
    }
  }
  if (typeof manualCommitSha !== "string" || !COMMIT_SHA_RE.test(manualCommitSha)) {
    throw new Error("--manual-commit-sha must be a 40-character lowercase hex SHA");
  }
  const { expectedVersion, expectedSha256 } = validateReleaseExpectations(env);
  return { commitSha: manualCommitSha, expectedVersion, expectedSha256 };
}

/**
 * Validate required GitHub Actions and release-input environment variables.
 */
export function validateInputs(env) {
  if (typeof env !== "object" || env === null) {
    throw new Error("Environment object is required");
  }
  if (env.GITHUB_REF !== "refs/heads/main") {
    throw new Error(`GITHUB_REF must be refs/heads/main (got ${String(env.GITHUB_REF)})`);
  }
  const commitSha = env.COMMIT_SHA;
  if (typeof commitSha !== "string" || !COMMIT_SHA_RE.test(commitSha)) {
    throw new Error("COMMIT_SHA must be a 40-character lowercase hex SHA");
  }
  if (env.GITHUB_SHA !== commitSha) {
    throw new Error("GITHUB_SHA must exactly match COMMIT_SHA");
  }
  const { expectedVersion, expectedSha256 } = validateReleaseExpectations(env);
  return { commitSha, expectedVersion, expectedSha256 };
}

/**
 * Enforce npm trusted-publishing Node.js (>= 22.14.0) and npm (>= 11.5.1) floors.
 */
export function validateToolVersions({ nodeVersion, npmVersion } = {}) {
  if (compareSemver(nodeVersion, MIN_NODE_VERSION) < 0) {
    throw new Error(`Node version ${nodeVersion} is below minimum ${MIN_NODE_VERSION}`);
  }
  if (compareSemver(npmVersion, MIN_NPM_VERSION) < 0) {
    throw new Error(`npm version ${npmVersion} is below minimum ${MIN_NPM_VERSION}`);
  }
}

/**
 * Validate package.json fields required for public OIDC trusted publishing.
 */
export function validatePackageManifest(manifest, expectedVersion) {
  if (!isPlainObject(manifest)) {
    throw new Error("Package manifest must be a plain JSON object");
  }
  if (typeof expectedVersion !== "string" || !STABLE_VERSION_RE.test(expectedVersion)) {
    throw new Error(`Invalid expectedVersion: ${String(expectedVersion)}`);
  }
  if (manifest.name !== PACKAGE_NAME) {
    throw new Error(`Package name mismatch: expected=${PACKAGE_NAME} actual=${String(manifest.name)}`);
  }
  if (manifest.version !== expectedVersion) {
    throw new Error(
      `Package version mismatch: expected=${expectedVersion} actual=${String(manifest.version)}`,
    );
  }
  if (manifest.private === true || (manifest.private !== undefined && manifest.private !== false)) {
    throw new Error(`Package private field must be omitted or false (got ${String(manifest.private)})`);
  }
  if (Object.hasOwn(manifest, "tag")) {
    throw new Error(
      `Package manifest must not define top-level "tag" (got ${String(manifest.tag)})`,
    );
  }
  if (Object.hasOwn(manifest, "dist")) {
    throw new Error('Package manifest must not define top-level "dist"');
  }
  if (Object.hasOwn(manifest, "repositories")) {
    throw new Error('Package manifest must not define top-level "repositories"');
  }
  if (!isPlainObject(manifest.publishConfig)) {
    throw new Error("Package manifest must define publishConfig object");
  }
  if (manifest.publishConfig.access !== "public") {
    throw new Error(
      `publishConfig.access must be "public" (got ${String(manifest.publishConfig.access)})`,
    );
  }
  const extraPublishConfigKeys = Object.keys(manifest.publishConfig).filter(
    (key) => key !== "access",
  );
  if (extraPublishConfigKeys.length > 0) {
    throw new Error(
      `publishConfig may only contain "access" (found unexpected keys: ${extraPublishConfigKeys.join(", ")})`,
    );
  }
  if (!isPlainObject(manifest.repository)) {
    throw new Error("Package manifest must define repository object");
  }
  if (manifest.repository.url !== EXPECTED_REPO_URL) {
    throw new Error(
      `repository.url mismatch: expected=${EXPECTED_REPO_URL} actual=${String(manifest.repository.url)}`,
    );
  }
  if (manifest.repository.directory !== EXPECTED_REPO_DIRECTORY) {
    throw new Error(
      `repository.directory mismatch: expected=${EXPECTED_REPO_DIRECTORY} actual=${String(manifest.repository.directory)}`,
    );
  }
}

/**
 * Decompress and parse a `.tgz` buffer completely in memory with bounded output,
 * USTAR checksum validation, PAX 'x' support, and refusal of duplicate,
 * non-regular, truncated, or trailing-garbage entries.
 */
export function parseTarGz(tgzBuffer) {
  if (!(tgzBuffer instanceof Uint8Array)) {
    throw new TypeError("tgzBuffer must be a Buffer or Uint8Array");
  }
  const input = Buffer.isBuffer(tgzBuffer)
    ? tgzBuffer
    : Buffer.from(tgzBuffer.buffer, tgzBuffer.byteOffset, tgzBuffer.byteLength);
  const tarBuf = gunzipSync(input, { maxOutputLength: MAX_TAR_BYTES });

  if (tarBuf.length === 0 || tarBuf.length % TAR_BLOCK_SIZE !== 0) {
    throw new Error(`Truncated or misaligned tar stream (${tarBuf.length} bytes)`);
  }

  const entries = new Map();
  let pendingPax = null;
  let offset = 0;
  let sawEndOfArchive = false;

  while (offset < tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (isAllZero(header)) {
      if (pendingPax !== null) {
        throw new Error("Orphaned PAX extended header before end-of-archive");
      }
      if (tarBuf.length - offset < TAR_BLOCK_SIZE * 2) {
        throw new Error("Truncated tar archive: expected at least two end-of-archive zero blocks");
      }
      if (!isAllZero(tarBuf.subarray(offset))) {
        throw new Error("Unparsed non-zero trailing data after tar end-of-archive blocks");
      }
      sawEndOfArchive = true;
      break;
    }

    validateHeaderChecksum(header);

    const magicSlice = header.subarray(257, 263);
    const versionSlice = header.subarray(263, 265);
    const isUstar = magicSlice.equals(USTAR_MAGIC) && versionSlice.equals(USTAR_VERSION);
    const isGnu = magicSlice.equals(GNU_MAGIC) && versionSlice.equals(GNU_VERSION);
    const isV7 = isAllZero(header.subarray(257, 265));
    if (!isUstar && !isGnu && !isV7) {
      throw new Error("Unsupported or corrupt tar header magic");
    }

    const typeflag = header[156];
    const headerSize = parseTarSize(header, 124, 136);

    if (typeflag === TYPEFLAG_PAX) {
      if (pendingPax !== null) {
        throw new Error("Consecutive PAX extended headers are not permitted");
      }
      if (headerSize === 0) {
        throw new Error("Empty PAX extended header payload is not permitted");
      }
      if (headerSize > MAX_TAR_BYTES) {
        throw new Error("PAX extended header exceeds maximum allowed archive size");
      }
      const paddedSize = Math.ceil(headerSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
      const dataStart = offset + TAR_BLOCK_SIZE;
      const dataEnd = dataStart + headerSize;
      const nextOffset = dataStart + paddedSize;
      if (nextOffset > tarBuf.length) {
        throw new Error("Truncated PAX extended header block");
      }
      if (!isAllZero(tarBuf.subarray(dataEnd, nextOffset))) {
        throw new Error("Non-zero trailing padding in PAX extended header block");
      }
      pendingPax = parsePaxRecords(tarBuf.subarray(dataStart, dataEnd));
      offset = nextOffset;
      continue;
    }

    if (typeflag !== TYPEFLAG_REG && typeflag !== TYPEFLAG_AREG) {
      throw new Error(`Refused non-regular tar entry with typeflag 0x${typeflag.toString(16)}`);
    }

    const entrySize = pendingPax?.size ?? headerSize;
    let entryName;
    if (pendingPax?.path !== undefined) {
      entryName = pendingPax.path;
    } else {
      const name = readCString(header, 0, 100);
      if (name.length === 0) {
        throw new Error("Empty tar header name");
      }
      const prefix = isUstar ? readCString(header, 345, 500) : "";
      entryName = prefix ? `${prefix}/${name}` : name;
    }
    pendingPax = null;

    if (entryName.length === 0 || entryName.indexOf(String.fromCharCode(0)) !== -1) {
      throw new Error("Invalid empty or NUL-containing tar entry name");
    }
    if (entries.has(entryName)) {
      throw new Error(`Duplicate tar entry: ${entryName}`);
    }

    const paddedSize = Math.ceil(entrySize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataEnd = dataStart + entrySize;
    const nextOffset = dataStart + paddedSize;
    if (entrySize < 0 || entrySize > MAX_TAR_BYTES || nextOffset > tarBuf.length) {
      throw new Error(`Truncated tar data block for ${entryName}`);
    }
    if (!isAllZero(tarBuf.subarray(dataEnd, nextOffset))) {
      throw new Error(`Non-zero trailing padding in tar data block for ${entryName}`);
    }

    entries.set(entryName, Buffer.from(tarBuf.subarray(dataStart, dataEnd)));
    offset = nextOffset;
  }

  if (pendingPax !== null) {
    throw new Error("Orphaned PAX extended header at end of archive");
  }
  if (!sawEndOfArchive) {
    throw new Error("Truncated tar archive: missing end-of-archive zero blocks");
  }
  return entries;
}

/**
 * Verify raw tarball bytes strictly digest-first: SHA-256 is verified BEFORE any
 * gzip decompression, tar parsing, or JSON parsing.
 */
export function verifyTarballBytes(tgzBuffer, { expectedVersion, expectedSha256 }) {
  if (!(tgzBuffer instanceof Uint8Array)) {
    throw new TypeError("tgzBuffer must be a Buffer or Uint8Array");
  }
  if (typeof expectedVersion !== "string" || !STABLE_VERSION_RE.test(expectedVersion)) {
    throw new Error(`Invalid expectedVersion: ${String(expectedVersion)}`);
  }
  if (typeof expectedSha256 !== "string" || !SHA256_RE.test(expectedSha256)) {
    throw new Error("expectedSha256 must be a 64-character lowercase hex SHA-256");
  }

  const actualSha256 = createHash("sha256").update(tgzBuffer).digest("hex");
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `Tarball sha256 mismatch: expected=${expectedSha256} actual=${actualSha256}`,
    );
  }

  const entries = parseTarGz(tgzBuffer);
  const actualEntries = [...entries.keys()].sort();
  const expectedSet = new Set(EXPECTED_TARBALL_ENTRIES);
  const actualSet = new Set(actualEntries);
  const unexpected = actualEntries.filter((entry) => !expectedSet.has(entry));
  const missing = EXPECTED_TARBALL_ENTRIES.filter((entry) => !actualSet.has(entry));
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      `Tarball entry mismatch: unexpected=[${unexpected.join(", ")}] missing=[${missing.join(", ")}]`,
    );
  }

  const manifestBytes = entries.get("package/package.json");
  let manifest;
  try {
    manifest = JSON.parse(UTF8_DECODER.decode(manifestBytes));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse package/package.json inside tarball: ${detail}`);
  }
  validatePackageManifest(manifest, expectedVersion);

  const shasum = createHash("sha1").update(tgzBuffer).digest("hex");
  const integrity = `sha512-${createHash("sha512").update(tgzBuffer).digest("base64")}`;
  return {
    sha256: actualSha256,
    shasum,
    integrity,
    size: tgzBuffer.byteLength,
    entries: actualEntries,
    manifest,
  };
}

/**
 * Perform a fail-closed, no-redirect fresh registry read and HOLD unless the
 * candidate version is unpublished and strictly greater than both dist-tags.latest
 * and every published non-prerelease, non-deprecated version.
 */
export async function checkRegistryFreshness(
  expectedVersion,
  { fetchImpl = globalThis.fetch, registryUrl = REGISTRY_PACKUMENT_URL, timeoutMs = REGISTRY_TIMEOUT_MS } = {},
) {
  if (typeof expectedVersion !== "string" || !STABLE_VERSION_RE.test(expectedVersion)) {
    throw new Error(`HOLD: expectedVersion must be a stable X.Y.Z SemVer (got ${String(expectedVersion)})`);
  }
  parseSemver(expectedVersion);
  if (typeof fetchImpl !== "function") {
    throw new Error("HOLD: fetchImpl must be a function");
  }
  if (typeof registryUrl !== "string" || registryUrl.length === 0) {
    throw new Error("HOLD: registryUrl must be a non-empty string");
  }
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("HOLD: timeoutMs must be a positive finite number");
  }

  let response;
  let rawBody;
  try {
    response = await fetchImpl(registryUrl, {
      method: "GET",
      redirect: "error",
      headers: {
        "cache-control": "no-cache",
        accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response || typeof response !== "object") {
      throw new Error("missing HTTP response object");
    }
    if (response.redirected === true) {
      throw new Error("redirected HTTP response refused");
    }
    if (response.status !== 200) {
      throw new Error(`unexpected HTTP status ${String(response.status)}`);
    }
    rawBody = await response.text();
  } catch (err) {
    throw new Error(`HOLD: registry freshness check failed for ${registryUrl}: ${formatErrorDetail(err)}`);
  }

  let packument;
  try {
    packument = JSON.parse(rawBody);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`HOLD: registry packument is invalid JSON: ${detail}`);
  }

  if (!isPlainObject(packument)) {
    throw new Error("HOLD: registry packument root must be a JSON object");
  }
  if (packument.name !== PACKAGE_NAME) {
    throw new Error(
      `HOLD: registry packument name mismatch: expected=${PACKAGE_NAME} actual=${String(packument.name)}`,
    );
  }

  const distTags = packument["dist-tags"];
  if (!isPlainObject(distTags) || !Object.hasOwn(distTags, "latest")) {
    throw new Error("HOLD: registry packument missing plain-object dist-tags.latest");
  }
  const latest = distTags.latest;
  try {
    parseSemver(latest);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`HOLD: invalid dist-tags.latest SemVer: ${detail}`);
  }

  const versions = packument.versions;
  if (!isPlainObject(versions)) {
    throw new Error("HOLD: registry packument versions must be a plain object");
  }
  const versionEntries = Object.entries(versions);
  if (versionEntries.length === 0) {
    throw new Error("HOLD: registry packument versions must be a non-empty plain object");
  }

  let highestPublishedStable = null;
  for (const [ver, meta] of versionEntries) {
    let parsed;
    try {
      parsed = parseSemver(ver);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`HOLD: invalid SemVer key in registry versions map: ${detail}`);
    }
    if (!isPlainObject(meta)) {
      throw new Error(`HOLD: registry versions[${ver}] entry must be a plain object`);
    }
    if (!Object.hasOwn(meta, "name") || meta.name !== PACKAGE_NAME) {
      throw new Error(
        `HOLD: registry versions[${ver}].name mismatch: expected=${PACKAGE_NAME} actual=${String(meta.name)}`,
      );
    }
    if (!Object.hasOwn(meta, "version") || meta.version !== ver) {
      throw new Error(
        `HOLD: registry versions[${ver}].version mismatch: expected=${ver} actual=${String(meta.version)}`,
      );
    }
    if (meta.deprecated !== undefined && typeof meta.deprecated !== "string") {
      throw new Error(`HOLD: registry versions[${ver}].deprecated must be a string when present`);
    }
    const isDeprecated = typeof meta.deprecated === "string" && meta.deprecated.length > 0;
    if (parsed.prerelease.length === 0 && !isDeprecated) {
      if (highestPublishedStable === null || compareSemver(ver, highestPublishedStable) > 0) {
        highestPublishedStable = ver;
      }
    }
  }

  if (!Object.hasOwn(versions, latest)) {
    throw new Error(
      `HOLD: registry packument versions missing own entry for dist-tags.latest (${latest})`,
    );
  }

  if (Object.hasOwn(versions, expectedVersion)) {
    throw new Error(`HOLD: version ${expectedVersion} already exists in registry versions`);
  }
  if (compareSemver(expectedVersion, latest) <= 0) {
    throw new Error(
      `HOLD: expected version ${expectedVersion} is not strictly greater than dist-tags.latest (${latest})`,
    );
  }
  if (
    highestPublishedStable !== null &&
    compareSemver(expectedVersion, highestPublishedStable) <= 0
  ) {
    throw new Error(
      `HOLD: expected version ${expectedVersion} is not strictly greater than highestPublishedStable (${highestPublishedStable})`,
    );
  }

  return { latest, highestPublishedStable };
}

function buildRunUrl(env) {
  const runId = env.GITHUB_RUN_ID;
  const repo = env.GITHUB_REPOSITORY;
  if (!runId || !repo) return "n/a";
  const serverUrl = env.GITHUB_SERVER_URL || "https://github.com";
  const attempt = env.GITHUB_RUN_ATTEMPT;
  if (attempt) {
    return `${serverUrl}/${repo}/actions/runs/${runId}/attempts/${attempt}`;
  }
  return `${serverUrl}/${repo}/actions/runs/${runId}`;
}

function formatSummary(fields) {
  return (
    [
      `run_id: ${fields.runId}`,
      `run_attempt: ${fields.runAttempt}`,
      `run_url: ${fields.runUrl}`,
      `commit_sha: ${fields.commitSha}`,
      `version: ${fields.version}`,
      `tarball: ${fields.tarball}`,
      `size: ${fields.size}`,
      `sha256: ${fields.sha256}`,
      `shasum: ${fields.shasum}`,
      `integrity: ${fields.integrity}`,
      `registry_latest_before: ${fields.registryLatestBefore}`,
    ].join("\n") + "\n"
  );
}

function readSingleTarball(dirPath, expectedVersion, dirLabel) {
  if (typeof dirPath !== "string" || dirPath.length === 0) {
    throw new Error(`${dirLabel} must be a non-empty path`);
  }
  const resolvedDir = resolve(dirPath);
  let dirStat;
  try {
    dirStat = lstatSync(resolvedDir);
  } catch (err) {
    throw new Error(`Cannot inspect ${dirLabel} ${resolvedDir}: ${formatErrorDetail(err)}`);
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(
      `${dirLabel} must be a real directory (not a symlink or file): ${resolvedDir}`,
    );
  }

  const expectedFilename = `smscode-sdk-${expectedVersion}.tgz`;
  const dirEntries = readdirSync(resolvedDir);
  if (dirEntries.length !== 1 || dirEntries[0] !== expectedFilename) {
    throw new Error(
      `${dirLabel} must contain exactly one file named ${expectedFilename} (found [${dirEntries.join(", ")}])`,
    );
  }

  const tarballPath = resolve(resolvedDir, expectedFilename);
  const fileStat = lstatSync(tarballPath);
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error(
      `Tarball path must be a regular file (not a symlink or directory): ${tarballPath}`,
    );
  }

  const tgzBuffer = readFileSync(tarballPath);
  return { expectedFilename, tarballPath, tgzBuffer };
}

function prepareOutDir(outDir) {
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new Error("outDir must be a non-empty path");
  }
  const resolvedOutDir = resolve(outDir);
  let outStat = null;
  try {
    outStat = lstatSync(resolvedOutDir);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw new Error(`Cannot inspect outDir ${resolvedOutDir}: ${formatErrorDetail(err)}`);
    }
  }
  if (outStat !== null) {
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      throw new Error(
        `outDir must be a real directory (not a symlink or file): ${resolvedOutDir}`,
      );
    }
    const existing = readdirSync(resolvedOutDir);
    if (existing.length > 0) {
      throw new Error(
        `outDir must be empty before packing: ${resolvedOutDir} (found [${existing.join(", ")}])`,
      );
    }
    return resolvedOutDir;
  }

  mkdirSync(resolvedOutDir, { recursive: true });
  const createdStat = lstatSync(resolvedOutDir);
  if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
    throw new Error(
      `outDir must be a real directory (not a symlink or file): ${resolvedOutDir}`,
    );
  }
  return resolvedOutDir;
}

function emitVerificationSummary({
  env,
  commitSha,
  expectedVersion,
  expectedFilename,
  verified,
  registry,
  deps,
  manual = false,
}) {
  const summary = formatSummary({
    runId: manual ? "manual" : env.GITHUB_RUN_ID || "local",
    runAttempt: manual ? "1" : env.GITHUB_RUN_ATTEMPT || "1",
    runUrl: manual ? "n/a" : buildRunUrl(env),
    commitSha,
    version: expectedVersion,
    tarball: expectedFilename,
    size: verified.size,
    sha256: verified.sha256,
    shasum: verified.shasum,
    integrity: verified.integrity,
    registryLatestBefore: registry.latest,
  });

  const writeStdout = deps.stdout ?? ((text) => process.stdout.write(text));
  writeStdout(summary);
  if (!manual && typeof env.GITHUB_STEP_SUMMARY === "string" && env.GITHUB_STEP_SUMMARY.length > 0) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, summary, "utf8");
  }
  return summary;
}

/**
 * Verify a pre-built tarball artifact directory prior to `npm publish`:
 * validates inputs (workflow env or explicit manual commit SHA), tool floors,
 * directory shape, raw SHA-256 digest first, in-memory archive entries &
 * manifest, and fresh registry state, then emits the verification summary.
 */
export async function verifyArtifactMode({
  tarballDir,
  manualCommitSha,
  env = process.env,
  deps = {},
} = {}) {
  const isManual = manualCommitSha !== undefined;
  const { commitSha, expectedVersion, expectedSha256 } = isManual
    ? validateManualInputs(env, manualCommitSha)
    : validateInputs(env);
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const npmVersion =
    deps.npmVersion ?? (deps.getNpmVersion ? deps.getNpmVersion() : readNpmVersion(env));
  validateToolVersions({ nodeVersion, npmVersion });

  const { expectedFilename, tarballPath, tgzBuffer } = readSingleTarball(
    tarballDir,
    expectedVersion,
    "tarballDir",
  );
  const verified = verifyTarballBytes(tgzBuffer, { expectedVersion, expectedSha256 });
  const registry = await checkRegistryFreshness(expectedVersion, {
    fetchImpl: deps.fetchImpl,
    registryUrl: deps.registryUrl,
    timeoutMs: deps.timeoutMs,
  });

  const summary = emitVerificationSummary({
    env,
    commitSha,
    expectedVersion,
    expectedFilename,
    verified,
    registry,
    deps,
    manual: isManual,
  });

  return {
    commitSha,
    version: expectedVersion,
    tarball: expectedFilename,
    tarballPath,
    size: verified.size,
    sha256: verified.sha256,
    shasum: verified.shasum,
    integrity: verified.integrity,
    registryLatestBefore: registry.latest,
    highestPublishedStable: registry.highestPublishedStable,
    summary,
  };
}

/**
 * Build, test, pack in an isolated npm environment, verify the tarball
 * strictly digest-first, check fresh registry state, write GITHUB_OUTPUT,
 * and emit the verification summary to stdout and GITHUB_STEP_SUMMARY.
 */
export async function buildMode({
  outDir,
  repoRoot = process.cwd(),
  env = process.env,
  deps = {},
} = {}) {
  const { commitSha, expectedVersion, expectedSha256 } = validateInputs(env);
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const npmVersion =
    deps.npmVersion ?? (deps.getNpmVersion ? deps.getNpmVersion() : readNpmVersion(env));
  validateToolVersions({ nodeVersion, npmVersion });

  if (typeof repoRoot !== "string" || repoRoot.length === 0) {
    throw new Error("repoRoot must be a non-empty path");
  }
  const sdkDir = join(resolve(repoRoot), "packages", "sdk-js");
  const pkgPath = join(sdkDir, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(UTF8_DECODER.decode(readFileSync(pkgPath)));
  } catch (err) {
    throw new Error(`Failed to read ${pkgPath}: ${formatErrorDetail(err)}`);
  }
  validatePackageManifest(pkg, expectedVersion);

  const resolvedOutDir = prepareOutDir(outDir);
  const childEnv = stripNpmAuthEnv(env);

  const bunSteps = [
    ["install", "--frozen-lockfile"],
    ["run", "check:types"],
    ["run", "build"],
    ["run", "test"],
  ];
  for (const args of bunSteps) {
    runSubprocess("bun", args, { cwd: sdkDir, env: childEnv });
  }

  withIsolatedUserconfig(env, (emptyNpmrc) => {
    runSubprocess(
      "npm",
      [
        "pack",
        "--userconfig",
        emptyNpmrc,
        "--globalconfig",
        "/dev/null",
        "--pack-destination",
        resolvedOutDir,
      ],
      { cwd: sdkDir, env: childEnv },
    );
  });

  const { expectedFilename, tarballPath, tgzBuffer } = readSingleTarball(
    resolvedOutDir,
    expectedVersion,
    "outDir",
  );
  const verified = verifyTarballBytes(tgzBuffer, { expectedVersion, expectedSha256 });
  const registry = await checkRegistryFreshness(expectedVersion, {
    fetchImpl: deps.fetchImpl,
    registryUrl: deps.registryUrl,
    timeoutMs: deps.timeoutMs,
  });

  if (typeof env.GITHUB_OUTPUT === "string" && env.GITHUB_OUTPUT.length > 0) {
    if (tarballPath.includes("\r") || tarballPath.includes("\n")) {
      throw new Error(
        "Refused GITHUB_OUTPUT write: tarball_path must not contain carriage return or newline characters",
      );
    }
    appendFileSync(env.GITHUB_OUTPUT, `tarball_path=${tarballPath}\n`, "utf8");
  }

  const summary = emitVerificationSummary({
    env,
    commitSha,
    expectedVersion,
    expectedFilename,
    verified,
    registry,
    deps,
  });

  return {
    commitSha,
    version: expectedVersion,
    tarball: expectedFilename,
    tarballPath,
    size: verified.size,
    sha256: verified.sha256,
    shasum: verified.shasum,
    integrity: verified.integrity,
    registryLatestBefore: registry.latest,
    highestPublishedStable: registry.highestPublishedStable,
    summary,
  };
}

/**
 * Parse CLI flags fail-closed and dispatch to the selected verification mode.
 * No CLI flag or environment variable may override the npm registry URL.
 */
export async function runCli(argv, env = process.env, deps = {}) {
  if (!Array.isArray(argv)) {
    throw new TypeError("argv must be an array of strings");
  }

  let mode = null;
  let tarballDir = null;
  let outDir = null;
  let manualCommitSha = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--verify-artifact") {
      if (mode !== null) {
        throw new Error(`Conflicting or duplicate mode flag: ${arg}`);
      }
      mode = "verify-artifact";
    } else if (arg === "--build") {
      if (mode !== null) {
        throw new Error(`Conflicting or duplicate mode flag: ${arg}`);
      }
      mode = "build";
    } else if (arg === "--tarball-dir") {
      if (tarballDir !== null) {
        throw new Error("Duplicate --tarball-dir flag");
      }
      const next = argv[i + 1];
      if (typeof next !== "string" || next.length === 0 || next.startsWith("-")) {
        throw new Error("--tarball-dir requires a directory path value");
      }
      tarballDir = next;
      i += 1;
    } else if (arg === "--out-dir") {
      if (outDir !== null) {
        throw new Error("Duplicate --out-dir flag");
      }
      const next = argv[i + 1];
      if (typeof next !== "string" || next.length === 0 || next.startsWith("-")) {
        throw new Error("--out-dir requires a directory path value");
      }
      outDir = next;
      i += 1;
    } else if (arg === "--manual-commit-sha") {
      if (manualCommitSha !== null) {
        throw new Error("Duplicate --manual-commit-sha flag");
      }
      const next = argv[i + 1];
      if (typeof next !== "string" || next.length === 0 || next.startsWith("-")) {
        throw new Error("--manual-commit-sha requires a 40-character lowercase hex commit SHA");
      }
      manualCommitSha = next;
      i += 1;
    } else {
      throw new Error(`Unknown or unsupported CLI argument: ${arg}`);
    }
  }

  if (mode === "verify-artifact") {
    if (tarballDir === null) {
      throw new Error("--verify-artifact requires --tarball-dir <dir>");
    }
    if (outDir !== null) {
      throw new Error("--out-dir cannot be combined with --verify-artifact");
    }
    return verifyArtifactMode({
      tarballDir,
      manualCommitSha: manualCommitSha ?? undefined,
      env,
      deps,
    });
  }
  if (mode === "build") {
    if (outDir === null) {
      throw new Error("--build requires --out-dir <dir>");
    }
    if (tarballDir !== null) {
      throw new Error("--tarball-dir cannot be combined with --build");
    }
    if (manualCommitSha !== null) {
      throw new Error("--manual-commit-sha cannot be combined with --build");
    }
    return buildMode({ outDir, repoRoot: deps.repoRoot, env, deps });
  }
  throw new Error(
    "Missing required mode flag: expected --build --out-dir <dir> or --verify-artifact --tarball-dir <dir>",
  );
}

const isMain =
  typeof process.argv[1] === "string" &&
  process.argv[1].length > 0 &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runCli(process.argv.slice(2), process.env).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
