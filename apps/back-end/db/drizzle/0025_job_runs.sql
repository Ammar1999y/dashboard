CREATE TABLE "job_runs" (
	"name" varchar(64) PRIMARY KEY NOT NULL,
	"registered_at" timestamp (2) with time zone DEFAULT now() NOT NULL,
	"last_run_at" timestamp (2) with time zone,
	"last_ok_at" timestamp (2) with time zone,
	"last_status" varchar(10),
	"error_class" varchar(100),
	"duration_ms" integer,
	CONSTRAINT "chk_job_runs_status" CHECK (last_status IN ('ok', 'degraded', 'failed'))
);
