CREATE TABLE hourly_aggregates (
  hour_start INTEGER PRIMARY KEY,
  samples INTEGER NOT NULL,
  temperature_sum REAL NOT NULL,
  temperature_min REAL NOT NULL,
  temperature_max REAL NOT NULL,
  humidity_sum REAL NOT NULL,
  humidity_min REAL NOT NULL,
  humidity_max REAL NOT NULL,
  pressure_sum REAL NOT NULL,
  pressure_min REAL NOT NULL,
  pressure_max REAL NOT NULL
);
--> statement-breakpoint
INSERT INTO hourly_aggregates (
  hour_start, samples,
  temperature_sum, temperature_min, temperature_max,
  humidity_sum, humidity_min, humidity_max,
  pressure_sum, pressure_min, pressure_max
)
SELECT
  (received_at / 3600000) * 3600000,
  COUNT(*),
  SUM(temperature_c), MIN(temperature_c), MAX(temperature_c),
  SUM(humidity_pct), MIN(humidity_pct), MAX(humidity_pct),
  SUM(pressure_hpa), MIN(pressure_hpa), MAX(pressure_hpa)
FROM readings
GROUP BY (received_at / 3600000) * 3600000;
