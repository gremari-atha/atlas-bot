import { type AuthCredentials, authHeaders } from "../../core/auth.js";

export async function updateNetflixAccountStatus(
  apiBaseUrl: string,
  credentials: AuthCredentials,
  accountId: string,
  newPassword: string,
  signal?: AbortSignal,
): Promise<void> {
  const headers = authHeaders(credentials);
  const url = new URL(`account/${accountId}`, apiBaseUrl);

  const res = await fetch(url, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "ready", account_password: newPassword }),
    signal,
  });

  if (!res.ok) {
    const data = (await res.json()) as { error?: string; message?: string };
    throw new Error(data.error ?? data.message ?? res.statusText);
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
  signal?: AbortSignal,
): Promise<EmailSubject[]> {
  const headers = authHeaders(credentials);
  const url = new URL("email-subject", apiBaseUrl);
  url.searchParams.set("context", contexts.join(","));
  url.searchParams.set("limit", "100");

  const res = await fetch(url, {
    method: "GET",
    headers,
    signal,
  });

  if (!res.ok) {
    const data = (await res.json()) as { error?: string; message?: string };
    throw new Error(data.error ?? data.message ?? res.statusText);
  }

  const payload = (await res.json()) as { data?: EmailSubject[] };
  if (!Array.isArray(payload.data)) {
    throw new Error("Invalid email subject response from API");
  }
  return payload.data;
}
