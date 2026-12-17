-- Real footage and quality: per-scene plans, clip history, sound, quality gate.
-- Idempotent: the app also applies this itself on first use (src/lib/footageSchema.ts).
ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "multiVoice" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "secondVoice" TEXT;
ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "soundEffects" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "backgroundMusic" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "VideoProject" ADD COLUMN IF NOT EXISTS "qualityScore" INTEGER;
ALTER TABLE "VideoProject" ADD COLUMN IF NOT EXISTS "qualityNotes" TEXT;
ALTER TABLE "VideoProject" ADD COLUMN IF NOT EXISTS "qualityRounds" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "VideoProject" ADD COLUMN IF NOT EXISTS "musicUrl" TEXT;
ALTER TABLE "VideoProject" ADD COLUMN IF NOT EXISTS "musicCredit" TEXT;
ALTER TABLE "Scene" ADD COLUMN IF NOT EXISTS "plan" JSONB;
ALTER TABLE "Scene" ADD COLUMN IF NOT EXISTS "clipKey" TEXT;
ALTER TABLE "Scene" ADD COLUMN IF NOT EXISTS "clipHasAudio" BOOLEAN;
ALTER TABLE "Scene" ADD COLUMN IF NOT EXISTS "clipCredit" TEXT;
ALTER TABLE "Scene" ADD COLUMN IF NOT EXISTS "clipStartSeconds" DOUBLE PRECISION;
ALTER TABLE "Scene" ADD COLUMN IF NOT EXISTS "sfxUrl" TEXT;
ALTER TABLE "Scene" ADD COLUMN IF NOT EXISTS "sfxLabel" TEXT;
ALTER TABLE "Scene" ADD COLUMN IF NOT EXISTS "sfxCredit" TEXT;
CREATE TABLE IF NOT EXISTS "ClipUsage" (
    "id" TEXT NOT NULL,
    "clipKey" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "sceneId" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ClipUsage_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ClipUsage_sceneId_clipKey_key" ON "ClipUsage"("sceneId", "clipKey");
CREATE INDEX IF NOT EXISTS "ClipUsage_clipKey_usedAt_idx" ON "ClipUsage"("clipKey", "usedAt");
ALTER TABLE "ClipUsage" ENABLE ROW LEVEL SECURITY;
