import "dotenv/config";
import { closeDatabase, databaseType, initDatabase } from "../database.js";

try {
  await initDatabase();
  console.log("Database schema is ready (" + databaseType + ").");
} catch (error) {
  console.error("Database setup failed:", error?.message || error);
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
