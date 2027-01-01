ALTER TABLE readings ADD COLUMN light_pct REAL;
--> statement-breakpoint
ALTER TABLE hourly_aggregates ADD COLUMN light_samples INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE hourly_aggregates ADD COLUMN light_sum REAL;
--> statement-breakpoint
ALTER TABLE hourly_aggregates ADD COLUMN light_min REAL;
--> statement-breakpoint
ALTER TABLE hourly_aggregates ADD COLUMN light_max REAL;
