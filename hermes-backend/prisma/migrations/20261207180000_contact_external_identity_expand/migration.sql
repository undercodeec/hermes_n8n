-- Expand only: preserve contacts.waId NOT NULL, its unique constraint and all
-- existing send paths. Do not infer an actual WABA/phone asset for old records.
-- Fail BEFORE any DDL if legacy data cannot satisfy the new identity check.
-- Do not fabricate a WhatsApp identifier or silently discard such records.
-- Hold contact writers through the preflight and backfill. A failed check or
-- subsequent DDL error rolls the whole migration back, without partial tables.
BEGIN;
LOCK TABLE "contacts" IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "contacts" WHERE length(btrim("waId")) = 0) THEN
        RAISE EXCEPTION 'WhatsApp identity expand requires nonblank contacts.waId; reconcile invalid legacy rows first';
    END IF;
END $$;

CREATE TABLE "contact_external_identities" (
    "id" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contact_external_identities_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "contact_external_identities_nonempty_check" CHECK (
        length(btrim("provider")) > 0 AND length(btrim("channel")) > 0
        AND length(btrim("assetId")) > 0 AND length(btrim("externalId")) > 0
    )
);

CREATE UNIQUE INDEX "contact_external_identities_scope_key"
    ON "contact_external_identities"("provider", "channel", "assetId", "externalId");
CREATE INDEX "contact_external_identities_contactId_idx"
    ON "contact_external_identities"("contactId");
ALTER TABLE "contact_external_identities" ADD CONSTRAINT "contact_external_identities_contactId_fkey"
    FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Reserved namespace, not a provider asset. An actual scoped WhatsApp identity
-- may only be associated by an explicit verified linking step in a later phase.
INSERT INTO "contact_external_identities" ("id", "contactId", "provider", "channel", "assetId", "externalId")
SELECT gen_random_uuid()::text, "id", 'meta', 'whatsapp', 'legacy_unscoped', "waId"
FROM "contacts";
COMMIT;
