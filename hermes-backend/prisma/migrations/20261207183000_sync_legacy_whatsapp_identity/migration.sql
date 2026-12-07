-- Keep the unscoped, legacy WhatsApp identity consistent for ALL contact
-- writers (REST, webhook and campaign import), including changes to waId.
-- The marker is not a real Meta asset and must never authorize social linking.
-- This SQL-only partial index and trigger are deliberately not expressible in
-- Prisma 5's schema; preserve them in future migration reviews.
-- Lock writers while installing the trigger and catching contacts created
-- after the first backfill. The transaction closes that install-time gap.
BEGIN;
LOCK TABLE "contacts" IN SHARE ROW EXCLUSIVE MODE;

CREATE UNIQUE INDEX "contact_external_identities_legacy_contact_key"
ON "contact_external_identities" ("contactId")
WHERE "provider" = 'meta' AND "channel" = 'whatsapp' AND "assetId" = 'legacy_unscoped';

-- The reserved namespace has not been exposed to any reader or writer. If
-- waId changed between expand and this install, remove stale links FIRST;
-- updates in-place can deadlock on uniqueness when two IDs were exchanged.
DELETE FROM "contact_external_identities" AS identity
USING "contacts" AS contact
WHERE identity."contactId" = contact."id"
  AND identity."provider" = 'meta' AND identity."channel" = 'whatsapp'
  AND identity."assetId" = 'legacy_unscoped'
  AND identity."externalId" <> contact."waId";

INSERT INTO "contact_external_identities"
    ("id", "contactId", "provider", "channel", "assetId", "externalId")
SELECT gen_random_uuid()::text, "id", 'meta', 'whatsapp', 'legacy_unscoped', "waId"
FROM "contacts"
ON CONFLICT ("contactId") WHERE "provider" = 'meta' AND "channel" = 'whatsapp'
    AND "assetId" = 'legacy_unscoped'
DO UPDATE SET "externalId" = EXCLUDED."externalId";

CREATE FUNCTION "sync_legacy_whatsapp_identity"() RETURNS trigger AS $$
BEGIN
    IF length(btrim(NEW."waId")) = 0 THEN
        RAISE EXCEPTION 'contacts.waId must not be blank for WhatsApp identity';
    END IF;

    INSERT INTO "contact_external_identities"
        ("id", "contactId", "provider", "channel", "assetId", "externalId")
    VALUES (gen_random_uuid()::text, NEW."id", 'meta', 'whatsapp', 'legacy_unscoped', NEW."waId")
    ON CONFLICT ("contactId") WHERE "provider" = 'meta' AND "channel" = 'whatsapp'
        AND "assetId" = 'legacy_unscoped'
    DO UPDATE SET "externalId" = EXCLUDED."externalId";
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "contacts_sync_legacy_whatsapp_identity"
AFTER INSERT OR UPDATE OF "waId" ON "contacts"
FOR EACH ROW EXECUTE FUNCTION "sync_legacy_whatsapp_identity"();
COMMIT;
