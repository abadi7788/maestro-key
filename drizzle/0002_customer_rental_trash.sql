ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "rentals" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp;
