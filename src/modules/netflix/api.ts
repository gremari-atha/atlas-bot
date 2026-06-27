import { type AuthCredentials, authHeaders } from "../../core/auth.js";

export async function updateNetflixAccountStatus(
  apiBaseUrl: string,
  credentials: AuthCredentials,
  accountId: string,
  newPassword: string,
): Promise<void> {
  const headers = authHeaders(credentials);
  const url = new URL(`account/${accountId}`, apiBaseUrl);

  const res = await fetch(url, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "ready", account_password: newPassword }),
  });

  if (!res.ok) {
    const data = (await res.json()) as unknown as { message: string };
    throw new Error(data.message);
  }
}
