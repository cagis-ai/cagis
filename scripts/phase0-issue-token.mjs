// Issue (rotate) an agent token for an employee, optionally setting their Slack id.
// Usage: node --env-file=.env scripts/phase0-issue-token.mjs <username> [slackUserId]
import * as Users from "../src/db/users.ts";
import { pool } from "../src/db/pool.ts";

const [username, slackId] = process.argv.slice(2);
if (!username) {
  console.error("usage: phase0-issue-token.mjs <username> [slackUserId]");
  process.exit(1);
}

const user = (await Users.listUsers()).find((u) => u.username === username);
if (!user) {
  console.error(`no such user: ${username}`);
  await pool.end();
  process.exit(1);
}

if (slackId) await Users.setSlackUserId(user.id, slackId);
const token = await Users.rotateToken(user.id);
console.log(`token: ${token}`);
await pool.end();
