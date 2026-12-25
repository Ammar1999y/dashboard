-- What the ledgers hold, for the readiness check of the release that serves
-- (`db/schema-version.ts`). Runs as its owner, the role that migrates, so an
-- application role with no right on the `drizzle` schema can still ask. It
-- answers file names and times alone.
CREATE OR REPLACE FUNCTION applied_migrations() RETURNS TABLE (ledger text, entry text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT 'drizzle', created_at::text FROM drizzle.__drizzle_migrations
  UNION ALL
  SELECT 'sql', filename FROM drizzle.__sql_migrations
$$;
