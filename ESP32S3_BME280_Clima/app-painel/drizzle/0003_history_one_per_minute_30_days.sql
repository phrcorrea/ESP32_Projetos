ALTER TABLE readings ADD COLUMN sample_minute INTEGER;
--> statement-breakpoint
CREATE UNIQUE INDEX readings_sample_minute_unique ON readings (sample_minute);
--> statement-breakpoint
CREATE INDEX readings_received_at_idx ON readings (received_at);
