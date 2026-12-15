-- The same release removes the preferences API, its last reader. Safe in one
-- step only because no release has been deployed: once one has, a drop waits
-- for the release after the code stops using the table (CLAUDE.md).
-- squawk-ignore ban-drop-table
DROP TABLE "user_preferences" CASCADE;