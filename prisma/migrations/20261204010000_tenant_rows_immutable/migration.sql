-- Tenant rows never change owner. A row's "clientId" (and a client's "id") is fixed at
-- insert. This is the database backstop for the tenant scope in src/db/tenant.ts: it
-- blocks any code path, including nested Prisma relation writes and ON UPDATE CASCADE
-- from the composite foreign keys, that would move a row to another client.

CREATE FUNCTION "forbid_client_id_change"() RETURNS trigger AS $$
BEGIN
  IF NEW."clientId" IS DISTINCT FROM OLD."clientId" THEN
    RAISE EXCEPTION 'tenant violation: %.clientId cannot change (row %)', TG_TABLE_NAME, OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE FUNCTION "forbid_client_pk_change"() RETURNS trigger AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id" THEN
    RAISE EXCEPTION 'tenant violation: Client.id cannot change (row %)', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "id" ON "Client"
  FOR EACH ROW EXECUTE FUNCTION "forbid_client_pk_change"();

CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "Domain" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "Mailbox" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "MailboxDailyStat" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "SuppressionEntry" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "Campaign" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "SequenceStep" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "Lead" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "CampaignEnrollment" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "EmailDraft" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "SentEmail" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "InboundMessage" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
CREATE TRIGGER "client_id_immutable" BEFORE UPDATE OF "clientId" ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION "forbid_client_id_change"();
