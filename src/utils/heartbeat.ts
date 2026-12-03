import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function writeHeartbeat(): void {
  writeFileSync(join(tmpdir(), "atlas-bot-heartbeat"), String(Date.now()));
}
