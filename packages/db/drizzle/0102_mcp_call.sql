CREATE TYPE "public"."mcp_call_outcome" AS ENUM('answered', 'refused', 'failed', 'limited');--> statement-breakpoint
CREATE TYPE "public"."mcp_write_kind" AS ENUM('task', 'note', 'proposal');--> statement-breakpoint
CREATE TABLE "mcp_call" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"tool" text NOT NULL,
	"touches" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"outcome" "mcp_call_outcome" NOT NULL,
	"wrote_kind" "mcp_write_kind",
	"wrote_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"duration_ms" integer NOT NULL,
	CONSTRAINT "mcp_call_wrote_pair" CHECK (("mcp_call"."wrote_kind" is null) = ("mcp_call"."wrote_id" is null))
);
--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN "mcp_calls_per_minute" integer DEFAULT 120 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace" ADD COLUMN "mcp_writes_per_day" integer DEFAULT 50 NOT NULL;--> statement-breakpoint
ALTER TABLE "api_token" ADD COLUMN "read_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_call" ADD CONSTRAINT "mcp_call_token_id_api_token_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."api_token"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_call" ADD CONSTRAINT "mcp_call_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_call_token_at_idx" ON "mcp_call" USING btree ("token_id","at");--> statement-breakpoint
CREATE INDEX "mcp_call_at_idx" ON "mcp_call" USING btree ("at");