-- 0007_calendar_probe_guard (hand-written; drizzle-kit --custom)
-- calendar_probe (table in 0006) is an append-only log:
--   * rows are never updated, deleted or truncated (a re-probe is a new row);
--   * the ingestion role may SELECT and INSERT; the public API role gets no access.
-- Recovery: additive migration. Not reversible in place; recover by dropping/recreating the database
-- (local/test) or restoring a backup (hosted). See docs/runbooks/database.md §3.

CREATE TRIGGER calendar_probe_no_update BEFORE UPDATE ON calendar_probe
  FOR EACH ROW EXECUTE FUNCTION lekvero_forbid_change();
--> statement-breakpoint
CREATE TRIGGER calendar_probe_no_delete BEFORE DELETE ON calendar_probe
  FOR EACH ROW EXECUTE FUNCTION lekvero_forbid_change();
--> statement-breakpoint
CREATE TRIGGER calendar_probe_no_truncate BEFORE TRUNCATE ON calendar_probe
  FOR EACH STATEMENT EXECUTE FUNCTION lekvero_forbid_change();
--> statement-breakpoint
REVOKE ALL ON calendar_probe FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON calendar_probe TO lekvero_writer;
