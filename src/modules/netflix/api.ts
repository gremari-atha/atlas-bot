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

export interface EmailSubject {
  id: string;
  subject: string;
  context: string | null;
  extract_method: string;
}

export async function getEmailSubjectsByContext(
  apiBaseUrl: string,
  credentials: AuthCredentials,
  contexts: string[],
): Promise<EmailSubject[]> {
  const headers = authHeaders(credentials);
  const url = new URL("email-subject", apiBaseUrl);
  url.searchParams.set("context", contexts.join(","));
  url.searchParams.set("limit", "100");

  const res = await fetch(url, {
    method: "GET",
    headers,
  });

  if (!res.ok) {
    const data = (await res.json()) as unknown as { message: string };
    throw new Error(data.message);
  }

  const payload = (await res.json()) as { items: EmailSubject[] };
  return payload.items;
}
