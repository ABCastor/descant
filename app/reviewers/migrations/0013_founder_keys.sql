-- Kept across the sync that replaces founders. The email digest and generation
-- bind each key to the same identity and proof that issued it.
CREATE TABLE founder_keys (
  hash TEXT PRIMARY KEY NOT NULL,
  founderKey TEXT NOT NULL,
  emailSha256 TEXT NOT NULL,
  label TEXT NOT NULL,
  generation TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  lastUsedAt TEXT,
  revokedAt TEXT
);
CREATE INDEX founder_keys_live ON founder_keys(founderKey, generation, emailSha256, createdAt)
  WHERE revokedAt IS NULL;
