-- Approved creators whose videos a channel may clip, with their permission record.
-- Idempotent: the studio also applies this itself on first use (src/lib/ensureSchema.ts).
CREATE TABLE IF NOT EXISTS "ClipCreator" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "youtubeChannelId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "permissionProof" TEXT NOT NULL,
    "permissionDate" TIMESTAMP(3),
    "terms" TEXT,
    "creditLine" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "autoClip" BOOLEAN NOT NULL DEFAULT false,
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClipCreator_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ClipCreator_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ClipCreator_channelId_youtubeChannelId_key" ON "ClipCreator"("channelId", "youtubeChannelId");
ALTER TABLE "ClipCreator" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ClipJob" ADD COLUMN IF NOT EXISTS "creatorId" TEXT;
ALTER TABLE "ClipJob" ADD COLUMN IF NOT EXISTS "autoCreated" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ClipJob" DROP CONSTRAINT IF EXISTS "ClipJob_creatorId_fkey";
ALTER TABLE "ClipJob" ADD CONSTRAINT "ClipJob_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "ClipCreator"("id") ON DELETE SET NULL ON UPDATE CASCADE;
