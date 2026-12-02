import db from "./src/config/database.js";

try {
  const result = await db.query(
    "SELECT table_name, column_name, data_type " +
    "FROM information_schema.columns " +
    "WHERE table_schema = $1 " +
    "AND table_name = ANY($2) " +
    "ORDER BY table_name, ordinal_position",
    [
      "public",
      ["service_requests", "service_request_documents"]
    ]
  );

  console.table(result.rows);

  if (result.rows.length === 0) {
    console.log("No matching service tables found.");
  }
} catch (error) {
  console.error("DATABASE CHECK FAILED:", error.message);
  process.exitCode = 1;
} finally {
  await db.end();
}