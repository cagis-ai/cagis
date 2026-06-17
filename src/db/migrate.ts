// Applies schema.sql. Idempotent. Run standalone (`npm run migrate`) or at boot.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pool } from "./pool.ts";
import { log } from "../logger.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

export async function migrate(): Promise<void> {
  const sql = readFileSync(join(HERE, "schema.sql"), "utf8");
  await pool.query(sql);
  log.info("db: schema ensured");
}

// Allow `node --env-file=.env src/db/migrate.ts`
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  migrate()
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((e) => {
      log.error(`migrate failed: ${e?.message ?? e}`);
      process.exit(1);
    });
}
