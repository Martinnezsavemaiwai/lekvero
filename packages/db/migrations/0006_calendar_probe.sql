-- 0006_calendar_probe (drizzle-generated): adds the calendar_probe log used by the M6 backfill.
-- Recovery: additive migration. Not reversible in place; recover by dropping/recreating the database
-- (local/test) or restoring a backup (hosted). See docs/runbooks/database.md §3.

CREATE TABLE "calendar_probe" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "calendar_probe_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"probe_date" date NOT NULL,
	"slot" text NOT NULL,
	"outcome" text NOT NULL,
	"import_run_id" bigint NOT NULL,
	"raw_payload_id" bigint,
	"detail" text,
	"probed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "calendar_probe_outcome" CHECK ("calendar_probe"."outcome" IN ('FOUND','NO_DATA','FAILED')),
	CONSTRAINT "calendar_probe_slot" CHECK ("calendar_probe"."slot" ~ '^[0-9]{4}-(0[1-9]|1[0-2])-[AB]$'),
	CONSTRAINT "calendar_probe_raw" CHECK (("calendar_probe"."outcome" = 'FAILED') OR ("calendar_probe"."raw_payload_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "calendar_probe" ADD CONSTRAINT "calendar_probe_import_run_id_import_run_id_fk" FOREIGN KEY ("import_run_id") REFERENCES "public"."import_run"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_probe" ADD CONSTRAINT "calendar_probe_raw_payload_id_raw_payload_id_fk" FOREIGN KEY ("raw_payload_id") REFERENCES "public"."raw_payload"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calendar_probe_date_idx" ON "calendar_probe" USING btree ("probe_date","id");--> statement-breakpoint
CREATE INDEX "calendar_probe_slot_idx" ON "calendar_probe" USING btree ("slot");