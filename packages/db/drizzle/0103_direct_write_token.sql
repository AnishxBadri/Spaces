ALTER TABLE "note" ADD COLUMN "via_token_id" uuid;--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "via_token_id" uuid;--> statement-breakpoint
ALTER TABLE "note" ADD CONSTRAINT "note_via_token_id_api_token_id_fk" FOREIGN KEY ("via_token_id") REFERENCES "public"."api_token"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_via_token_id_api_token_id_fk" FOREIGN KEY ("via_token_id") REFERENCES "public"."api_token"("id") ON DELETE set null ON UPDATE no action;