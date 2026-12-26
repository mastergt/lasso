-- Apply once to a dedicated Lasso database as its owner.
BEGIN;
CREATE TABLE IF NOT EXISTS lasso_quality (
  channel bigint NOT NULL, bucket timestamptz NOT NULL,
  period smallint NOT NULL CHECK (period IN (10,60)),
  samples integer NOT NULL, bits_sum bigint NOT NULL,
  errors bigint NOT NULL, bad integer NOT NULL, dropped bigint NOT NULL,
  PRIMARY KEY(channel,period,bucket)
);
CREATE INDEX IF NOT EXISTS lasso_quality_expiry ON lasso_quality(period,bucket);
ALTER TABLE lasso_quality
  ADD COLUMN IF NOT EXISTS video_sum bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS audio_sum bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS track_samples integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS switches integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS lasso_incident (
  channel bigint NOT NULL, at timestamptz NOT NULL, state text NOT NULL,
  PRIMARY KEY(channel,at,state)
);
CREATE INDEX IF NOT EXISTS lasso_incident_expiry ON lasso_incident(at);
COMMIT;
