-- 0004_publication_event (drizzle-generated): adds the publication_event outbox table.
-- Recovery: additive migration. Not reversible in place; recover by dropping/recreating the database
-- (local/test) or restoring a backup (hosted). See docs/runbooks/database.md §3.

CREATE TABLE "publication_event" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "publication_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"draw_id" integer NOT NULL,
	"kind" text NOT NULL,
	"from_result_set_id" bigint,
	"to_result_set_id" bigint NOT NULL,
	"approved_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"purge_status" text DEFAULT 'PENDING' NOT NULL,
	"purge_attempts" integer DEFAULT 0 NOT NULL,
	"purge_next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"purge_lease_until" timestamp with time zone,
	"purge_last_error" text,
	"purged_at" timestamp with time zone,
	CONSTRAINT "publication_event_to_unique" UNIQUE("to_result_set_id"),
	CONSTRAINT "publication_event_kind" CHECK ("publication_event"."kind" IN ('PUBLISH','CORRECTION')),
	CONSTRAINT "publication_event_from" CHECK (("publication_event"."kind" = 'PUBLISH') = ("publication_event"."from_result_set_id" IS NULL)),
	CONSTRAINT "publication_event_purge_status" CHECK ("publication_event"."purge_status" IN ('PENDING','DONE')),
	CONSTRAINT "publication_event_purged" CHECK (("publication_event"."purge_status" = 'DONE') = ("publication_event"."purged_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "publication_event" ADD CONSTRAINT "publication_event_draw_id_draw_id_fk" FOREIGN KEY ("draw_id") REFERENCES "public"."draw"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_event" ADD CONSTRAINT "publication_event_from_result_set_id_result_set_id_fk" FOREIGN KEY ("from_result_set_id") REFERENCES "public"."result_set"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_event" ADD CONSTRAINT "publication_event_to_result_set_id_result_set_id_fk" FOREIGN KEY ("to_result_set_id") REFERENCES "public"."result_set"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "publication_event_pending_idx" ON "publication_event" USING btree ("purge_next_attempt_at") WHERE "publication_event"."purge_status" = 'PENDING';