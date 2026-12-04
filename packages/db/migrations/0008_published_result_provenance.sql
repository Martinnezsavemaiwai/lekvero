-- 0008_published_result_provenance (hand-written; drizzle-kit --custom)
-- The public API role (lekvero_reader) has no access to raw_payload, yet every draw response must
-- name its source and when it was fetched (system design §5). This view exposes exactly that, and
-- only for VERIFIED result sets. It runs with its owner's privileges, so the reader sees these
-- columns and nothing else of raw_payload (no bytes, headers or request parameters).
-- Recovery: additive migration. Not reversible in place; recover by dropping/recreating the database
-- (local/test) or restoring a backup (hosted). See docs/runbooks/database.md §3.

CREATE VIEW published_result_provenance WITH (security_barrier = true) AS
  SELECT rs.id          AS result_set_id,
         s.code         AS source_code,
         s.name         AS source_name,
         s.base_url     AS source_url,
         s.licence      AS licence,
         s.terms_url    AS terms_url,
         rp.fetched_at  AS fetched_at
    FROM result_set rs
    JOIN raw_payload rp ON rp.id = rs.raw_payload_id
    JOIN source s ON s.id = rp.source_id
   WHERE rs.verification_status = 'VERIFIED';
--> statement-breakpoint
REVOKE ALL ON published_result_provenance FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT ON published_result_provenance TO lekvero_reader, lekvero_writer;
