/**
 * Netflix Reset Password Utils
 */

import { createHash } from "node:crypto";

/**
 * Create a filesystem-safe, collision-resistant session key without exposing
 * the account email in paths or metrics.
 */
export function sanitizeEmail(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}
