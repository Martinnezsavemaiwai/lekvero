-- 0005_publication_event_guard (hand-written; drizzle-kit --custom)
-- Integrity + least-privilege for the publication_event outbox (table in 0004):
--   * rows describe the draw's REAL current pointer (checked on INSERT);
--   * identity columns are immutable, DONE is terminal, rows are never deleted/truncated;
--   * the ingestion role may INSERT and update only the purge_* bookkeeping columns;
--   * the public API role gets no access.
-- Recovery: additive migration. Not reversible in place; recover by dropping/recreating the database
-- (local/test) or restoring a backup (hosted). See docs/runbooks/database.md §3.

CREATE FUNCTION lekvero_publication_event_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE cur bigint;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT current_result_set_id INTO cur FROM draw WHERE id = NEW.draw_id;
    IF cur IS DISTINCT FROM NEW.to_result_set_id THEN
      RAISE EXCEPTION 'lekvero: publication_event must describe the current result set of draw % (current %, given %)', NEW.draw_id, cur, NEW.to_result_set_id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.draw_id IS DISTINCT FROM OLD.draw_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.from_result_set_id IS DISTINCT FROM OLD.from_result_set_id
     OR NEW.to_result_set_id IS DISTINCT FROM OLD.to_result_set_id
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'lekvero: publication_event % identity is immutable', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.purge_status = 'DONE' THEN
    RAISE EXCEPTION 'lekvero: publication_event % is already purged and can no longer change', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER publication_event_guard BEFORE INSERT OR UPDATE ON publication_event
  FOR EACH ROW EXECUTE FUNCTION lekvero_publication_event_guard();
--> statement-breakpoint
CREATE TRIGGER publication_event_no_delete BEFORE DELETE ON publication_event
  FOR EACH ROW EXECUTE FUNCTION lekvero_forbid_change();
--> statement-breakpoint
CREATE TRIGGER publication_event_no_truncate BEFORE TRUNCATE ON publication_event
  FOR EACH STATEMENT EXECUTE FUNCTION lekvero_forbid_change();
--> statement-breakpoint
REVOKE ALL ON publication_event FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT ON publication_event TO lekvero_writer;
--> statement-breakpoint
GRANT UPDATE (purge_status, purge_attempts, purge_next_attempt_at, purge_lease_until, purge_last_error, purged_at)
  ON publication_event TO lekvero_writer;
