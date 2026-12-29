CREATE TYPE "public"."placement_outcome" AS ENUM('placed', 'no_match', 'no_material');--> statement-breakpoint
CREATE TYPE "public"."placement_strength" AS ENUM('does', 'adjacent');--> statement-breakpoint
ALTER TYPE "public"."suggestion_kind" ADD VALUE 'space_propose';--> statement-breakpoint
ALTER TYPE "public"."suggestion_kind" ADD VALUE 'space_split';--> statement-breakpoint
ALTER TYPE "public"."chunk_source_kind" ADD VALUE 'space';--> statement-breakpoint
ALTER TYPE "public"."ai_run_status" ADD VALUE 'parked';--> statement-breakpoint
ALTER TYPE "public"."ai_run_status" ADD VALUE 'waiting';--> statement-breakpoint
CREATE OR REPLACE FUNCTION suggestion_entity_optional(suggestion_kind) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$ select $1::text in ('add_record', 'file_record', 'guidance_line', 'space_propose', 'space_split') $$;--> statement-breakpoint
CREATE TABLE "placement_check" (
	"entity_id" uuid PRIMARY KEY NOT NULL,
	"outcome" "placement_outcome" NOT NULL,
	"material_hash" text,
	"criteria_hash" text,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "domain_event_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatched_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "entity_space" ADD COLUMN "strength" "placement_strength" DEFAULT 'does' NOT NULL;--> statement-breakpoint
ALTER TABLE "entity_space" ADD COLUMN "reason" jsonb;--> statement-breakpoint
ALTER TABLE "entity_space" ADD COLUMN "reason_example_id" uuid;--> statement-breakpoint
ALTER TABLE "entity_space" ADD COLUMN "placed_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "entity_space" SET "placed_at" = "created_at";--> statement-breakpoint
ALTER TABLE "entity_space" ADD COLUMN "is_example" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "placement_check" ADD CONSTRAINT "placement_check_entity_id_entity_id_fk" FOREIGN KEY ("entity_id") REFERENCES "public"."entity"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "domain_event_outbox_pending_idx" ON "domain_event_outbox" USING btree ("created_at") WHERE "domain_event_outbox"."dispatched_at" is null;--> statement-breakpoint
ALTER TABLE "entity_space" ADD CONSTRAINT "entity_space_reason_example_id_entity_id_fk" FOREIGN KEY ("reason_example_id") REFERENCES "public"."entity"("id") ON DELETE no action ON UPDATE no action;