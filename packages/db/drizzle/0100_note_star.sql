CREATE TABLE "note_star" (
	"user_id" text NOT NULL,
	"note_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_star_user_id_note_id_pk" PRIMARY KEY("user_id","note_id")
);
--> statement-breakpoint
ALTER TABLE "note_star" ADD CONSTRAINT "note_star_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_star" ADD CONSTRAINT "note_star_note_id_note_entity_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."note"("entity_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_star_note_idx" ON "note_star" USING btree ("note_id");