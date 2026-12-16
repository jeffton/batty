import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateDirPath } from "./options";

interface TokenPayload {
  issuedAt: number;
  expiresAt: number;
  jti?: string;
}

interface RevokedSessionsFile {
  revoked: Record<string, number>;
}

const REVOKED_FILE_NAME = "revoked-sessions.json";
const inMemoryRevoked = new Map<string, Map<string, number>>();
const fileRevokedCache = new Map<
  string,
  { ino: number; mtimeMs: number; size: number; revoked: Map<string, number> }
>();

function encode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

function sign(secret: string, payload: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function revocationKey(secret: string, token: string): string {
  return sign(secret, `revoke:${token}`);
}

function revokedFilePath(battyDir: string): string {
  return path.join(stateDirPath(battyDir), REVOKED_FILE_NAME);
}

function pruneMap(map: Map<string, number>, now: number): void {
  for (const [key, expiresAt] of map) {
    if (!Number.isFinite(expiresAt) || expiresAt <= now) map.delete(key);
  }
}

function readRevokedFromDisk(battyDir: string, now: number): Map<string, number> {
  const filePath = revokedFilePath(battyDir);
  let stats: fs.Stats;
  try {
    stats = fs.statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      fileRevokedCache.delete(filePath);
      return new Map();
    }
    throw error;
  }
  const cached = fileRevokedCache.get(filePath);
  if (
    cached &&
    cached.ino === stats.ino &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.size === stats.size
  ) {
    pruneMap(cached.revoked, now);
    return cached.revoked;
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<RevokedSessionsFile>;
  const revoked = new Map<string, number>();
  for (const [key, expiresAt] of Object.entries(parsed.revoked ?? {})) {
    if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > now) {
      revoked.set(key, expiresAt);
    }
  }
  fileRevokedCache.set(filePath, {
    ino: stats.ino,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    revoked,
  });
  return revoked;
}

function persistRevokedToDisk(battyDir: string, tokenKey: string, expiresAt: number): void {
  const now = Date.now();
  const dir = stateDirPath(battyDir);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = revokedFilePath(battyDir);
  const existing = new Map(readRevokedFromDisk(battyDir, now));
  existing.set(tokenKey, expiresAt);
  pruneMap(existing, now);
  const data: RevokedSessionsFile = { revoked: Object.fromEntries(existing) };
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(data)}\n`, { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, filePath);
    const stats = fs.statSync(filePath);
    fileRevokedCache.set(filePath, {
      ino: stats.ino,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      revoked: existing,
    });
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Ignore cleanup error if rename already succeeded.
    }
  }
}

function isTokenRevoked(secret: string, token: string, battyDir?: string): boolean {
  const now = Date.now();
  const key = revocationKey(secret, token);
  const mem = inMemoryRevoked.get(secret);
  if (mem) {
    const exp = mem.get(key);
    if (exp !== undefined) {
      if (exp > now) return true;
      mem.delete(key);
    }
  }
  if (battyDir) {
    const disk = readRevokedFromDisk(battyDir, now);
    const exp = disk.get(key);
    if (exp !== undefined && exp > now) return true;
  }
  return false;
}

export function createAuthToken(secret: string, ttlMs = 1000 * 60 * 60 * 24 * 30): string {
  const now = Date.now();
  const payload: TokenPayload = {
    issuedAt: now,
    expiresAt: now + ttlMs,
    jti: crypto.randomBytes(16).toString("base64url"),
  };
  const encodedPayload = encode(JSON.stringify(payload));
  const signature = sign(secret, encodedPayload);
  return `${encodedPayload}.${signature}`;
}

// Tokens rotate on login; the installation has exactly one authenticated owner.
export function draftOwnerScope(secret: string): string {
  return sign(secret, "draft-owner");
}

export function authCacheScope(
  secret: string,
  token: string,
): { cacheScope: string; cacheExpiresAt: number } {
  const payload = JSON.parse(decode(token.split(".")[0]!)) as TokenPayload;
  return { cacheScope: sign(secret, `local-cache:${token}`), cacheExpiresAt: payload.expiresAt };
}

function parseVerifiedTokenExpiresAt(secret: string, token?: string): number | undefined {
  if (!token) return undefined;

  const [encodedPayload, providedSignature, extra] = token.split(".");
  if (!encodedPayload || !providedSignature || extra !== undefined) return undefined;

  const expectedSignature = sign(secret, encodedPayload);
  const expected = Buffer.from(expectedSignature);
  const actual = Buffer.from(providedSignature);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual))
    return undefined;

  try {
    const payload = JSON.parse(decode(encodedPayload)) as TokenPayload;
    return Number.isFinite(payload.expiresAt) && payload.expiresAt > Date.now()
      ? payload.expiresAt
      : undefined;
  } catch {
    return undefined;
  }
}

export function authTokenExpiresAt(
  secret: string,
  token?: string,
  battyDir?: string,
): number | undefined {
  const expiresAt = parseVerifiedTokenExpiresAt(secret, token);
  if (expiresAt === undefined || !token) return undefined;
  if (isTokenRevoked(secret, token, battyDir)) return undefined;
  return expiresAt;
}

export function verifyAuthToken(secret: string, token?: string, battyDir?: string): boolean {
  return authTokenExpiresAt(secret, token, battyDir) !== undefined;
}

const logoutListeners = new Map<string, Set<() => void>>();

/** Close live channels for this cookie when the token is logged out or revoked. */
export function onAuthTokenLogout(secret: string, token: string, close: () => void): () => void {
  const key = sign(secret, `logout:${token}`);
  let listeners = logoutListeners.get(key);
  if (!listeners) logoutListeners.set(key, (listeners = new Set()));
  listeners.add(close);
  return () => {
    listeners.delete(close);
    if (!listeners.size && logoutListeners.get(key) === listeners) logoutListeners.delete(key);
  };
}

export function notifyAuthTokenLogout(secret: string, token?: string): void {
  if (!token) return;
  const key = sign(secret, `logout:${token}`);
  const listeners = logoutListeners.get(key);
  logoutListeners.delete(key);
  for (const close of listeners ?? []) close();
}

export function revokeAuthToken(secret: string, token?: string, battyDir?: string): void {
  if (!token) return;
  const expiresAt = parseVerifiedTokenExpiresAt(secret, token);
  if (expiresAt !== undefined) {
    const key = revocationKey(secret, token);
    let mem = inMemoryRevoked.get(secret);
    if (!mem) inMemoryRevoked.set(secret, (mem = new Map()));
    pruneMap(mem, Date.now());
    mem.set(key, expiresAt);
  }
  try {
    if (battyDir && expiresAt !== undefined)
      persistRevokedToDisk(battyDir, revocationKey(secret, token), expiresAt);
  } finally {
    notifyAuthTokenLogout(secret, token);
  }
}
