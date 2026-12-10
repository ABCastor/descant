import { liveFounder } from "./founder-password.ts";
import { newToken, sha256Hex, type FounderSession } from "./session.ts";
import type { Env } from "./store.ts";

const PREFIX = "dsk_";
const LAST_USED_MS = 15 * 60_000;

/** The private sync token has its own bearer namespace. Chat keys never reach it. */
export function chatAuthorization(req: Request, path: string): string | null {
  const authorization = req.headers.get("Authorization");
  if (!authorization || !/(?:^|,)[ \t]*Bearer(?=[ \t,]|$)/i.test(authorization)) return null;
  if (path.startsWith("/sync/") && !/(?:^|,)[ \t]*Bearer[ \t]+dsk_/i.test(authorization)) return null;
  return authorization;
}

interface ChatKey {
  hash: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export async function authenticatedChatKey(env: Env, authorization: string): Promise<string | undefined> {
  const token = /^Bearer +(\S+)$/i.exec(authorization)?.[1];
  if (!token || !/^dsk_[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const hash = await sha256Hex(token);
  const key = await env.DB.prepare("SELECT founderKey,emailSha256,generation,lastUsedAt FROM founder_keys WHERE hash=? AND revokedAt IS NULL")
    .bind(hash).first<Pick<ChatKey, "lastUsedAt"> & { founderKey: string; emailSha256: string; generation: string }>();
  if (!key) return undefined;
  const live = await liveFounder(env, key.founderKey);
  if (!live || live.emailSha256 !== key.emailSha256 || (live.generation ?? "none") !== key.generation) return undefined;

  const now = Date.now();
  const cutoff = new Date(now - LAST_USED_MS).toISOString();
  if (key.lastUsedAt === null || key.lastUsedAt <= cutoff) {
    // The predicate also limits writes when concurrent requests read the same old timestamp.
    await env.DB.prepare("UPDATE founder_keys SET lastUsedAt=? WHERE hash=? AND revokedAt IS NULL AND (lastUsedAt IS NULL OR lastUsedAt<=?)")
      .bind(new Date(now).toISOString(), hash, cutoff).run();
  }
  return key.founderKey;
}

export async function createChatKey(env: Env, session: FounderSession, label: string): Promise<string | undefined> {
  const { token, hash } = await newToken(PREFIX);
  // Recheck the proof's identity and generation in the write. A concurrent reset cannot mint a live key.
  const made = await env.DB.prepare(`INSERT INTO founder_keys (hash,founderKey,emailSha256,label,generation,createdAt)
    SELECT ?,f.key,f.emailSha256,?,COALESCE(c.generation,'none'),? FROM founders f LEFT JOIN founder_credentials c ON c.founderKey=f.key
    WHERE f.key=? AND f.emailSha256=? AND COALESCE(c.generation,'none')=?
    AND (SELECT COUNT(*) FROM founders WHERE emailSha256=f.emailSha256)=1`)
    .bind(hash, label, new Date().toISOString(), session.subject, session.emailSha256, session.generation).run();
  return made.meta.changes === 1 ? token : undefined;
}

export async function listChatKeys(env: Env, session: FounderSession): Promise<ChatKey[]> {
  const { results } = await env.DB.prepare(`SELECT hash,label,createdAt,lastUsedAt FROM founder_keys
    WHERE founderKey=? AND emailSha256=? AND generation=? AND revokedAt IS NULL ORDER BY createdAt DESC`)
    .bind(session.subject, session.emailSha256, session.generation).all<ChatKey>();
  return results;
}

export async function revokeChatKey(env: Env, session: FounderSession, hash: string): Promise<void> {
  await env.DB.prepare(`UPDATE founder_keys SET revokedAt=?
    WHERE hash=? AND founderKey=? AND emailSha256=? AND generation=? AND revokedAt IS NULL`)
    .bind(new Date().toISOString(), hash, session.subject, session.emailSha256, session.generation).run();
}
