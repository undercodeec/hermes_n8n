-- Expand only: NULL means unknown historical origin, not WhatsApp.
-- No backfill, default, or channel inference from lead/conversation foreign keys.
-- This does not enable social channels; fail closed before accepting social tasks
-- until explicit channel writers and guards are implemented and validated.
ALTER TABLE "tasks" ADD COLUMN "originChannel" VARCHAR(32);
