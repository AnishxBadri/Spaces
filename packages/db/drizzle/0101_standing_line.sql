CREATE TYPE "public"."standing_line_kind" AS ENUM('criteria', 'definition', 'guidance');--> statement-breakpoint
ALTER TYPE "public"."suggestion_kind" ADD VALUE 'space_untag';--> statement-breakpoint
ALTER TYPE "public"."suggestion_kind" ADD VALUE 'guidance_line';--> statement-breakpoint
CREATE TABLE "standing_line" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "standing_line_kind" NOT NULL,
	"space_id" uuid,
	"term_id" uuid,
	"user_id" text,
	"text" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"suggestion_id" uuid,
	"supersedes_id" uuid,
	"ended_at" timestamp with time zone,
	"ended_by" text,
	CONSTRAINT "standing_line_supersedes_unique" UNIQUE("supersedes_id"),
	CONSTRAINT "standing_line_text_present" CHECK (btrim("standing_line"."text") <> ''),
	CONSTRAINT "standing_line_address" CHECK (CASE "standing_line"."kind"
        WHEN 'criteria' THEN "standing_line"."space_id" IS NOT NULL AND "standing_line"."term_id" IS NULL AND "standing_line"."user_id" IS NULL
        WHEN 'definition' THEN "standing_line"."term_id" IS NOT NULL AND "standing_line"."space_id" IS NULL AND "standing_line"."user_id" IS NULL
        ELSE "standing_line"."term_id" IS NULL AND ("standing_line"."space_id" IS NULL OR "standing_line"."user_id" IS NULL)
      END)
);
--> statement-breakpoint
ALTER TABLE "suggestion" DROP CONSTRAINT "suggestion_entity_present";--> statement-breakpoint
ALTER TABLE "standing_line" ADD CONSTRAINT "standing_line_space_id_space_entity_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."space"("entity_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "standing_line" ADD CONSTRAINT "standing_line_term_id_term_entity_id_fk" FOREIGN KEY ("term_id") REFERENCES "public"."term"("entity_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "standing_line" ADD CONSTRAINT "standing_line_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "standing_line" ADD CONSTRAINT "standing_line_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "standing_line" ADD CONSTRAINT "standing_line_suggestion_id_suggestion_id_fk" FOREIGN KEY ("suggestion_id") REFERENCES "public"."suggestion"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "standing_line" ADD CONSTRAINT "standing_line_supersedes_id_standing_line_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."standing_line"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "standing_line" ADD CONSTRAINT "standing_line_ended_by_user_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "standing_line_live_criteria_unique" ON "standing_line" USING btree ("space_id") WHERE "standing_line"."kind" = 'criteria' AND "standing_line"."ended_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "standing_line_live_definition_unique" ON "standing_line" USING btree ("term_id") WHERE "standing_line"."kind" = 'definition' AND "standing_line"."ended_at" IS NULL;--> statement-breakpoint
CREATE INDEX "standing_line_space_idx" ON "standing_line" USING btree ("space_id","created_at");--> statement-breakpoint
CREATE INDEX "standing_line_term_idx" ON "standing_line" USING btree ("term_id","created_at");--> statement-breakpoint
-- Backfill before the drops: each written criteria becomes one live line, dated and signed by
-- the space's latest criteria change when there is one; each non-empty definition becomes one
-- live line dated now, by nobody.
INSERT INTO "standing_line" ("kind", "space_id", "text", "created_by", "created_at")
SELECT 'criteria', s."entity_id", s."criteria", last."actor_id", coalesce(last."at", now())
FROM "space" s
LEFT JOIN LATERAL (
	SELECT a."actor_id", a."at" FROM "activity" a
	WHERE a."verb" = 'space.criteria_changed' AND a."subject_entity_id" = s."entity_id"
	ORDER BY a."at" DESC, a."id" DESC
	LIMIT 1
) last ON true
WHERE s."criteria" IS NOT NULL AND btrim(s."criteria") <> '';--> statement-breakpoint
INSERT INTO "standing_line" ("kind", "term_id", "text", "created_at")
SELECT 'definition', t."entity_id", t."definition_md", now()
FROM "term" t
WHERE btrim(t."definition_md") <> '';--> statement-breakpoint
ALTER TABLE "space" DROP COLUMN "criteria";--> statement-breakpoint
ALTER TABLE "term" DROP COLUMN "definition_md";--> statement-breakpoint
-- A kind whose row may carry no record. IMMUTABLE and over text for the reason
-- suggestion_is_discovery is: a check may not name an enum value added in this transaction.
-- A second function, so the open-discovery index keeps its meaning.
CREATE FUNCTION suggestion_entity_optional(suggestion_kind) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$ select $1::text in ('add_record', 'file_record', 'guidance_line') $$;--> statement-breakpoint
ALTER TABLE "suggestion" ADD CONSTRAINT "suggestion_entity_present" CHECK ("suggestion"."entity_id" IS NOT NULL OR suggestion_entity_optional("suggestion"."kind"));