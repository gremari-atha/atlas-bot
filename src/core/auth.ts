/**
 * Auth - Authentication module for Volve Capital API
 * Handles authentication headers using the API key
 */

/**
 * Auth credentials containing the API key
 */
export interface AuthCredentials {
  apiKey: string;
}

/**
 * Generate auth headers for API requests using API key
 */
export function authHeaders(
  credentials: AuthCredentials,
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `API ${credentials.apiKey}`,
  };
}
