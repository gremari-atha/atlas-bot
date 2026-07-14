import type { NewPasswordAlgorithm } from "./password.type.js";

export interface NetflixConfig {
  new_password_algorithm: NewPasswordAlgorithm;
  new_password_length: number;
  password_list?: string[];
  mfa_context: string;
  req_reset_password_context: string;
}
