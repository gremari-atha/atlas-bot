import type { AuthCredentials } from "../../../core/auth.js";
import type { LogContext, LogLevel } from "../../../types/logger.type.js";
import { updateNetflixAccountStatus } from "../api.js";

interface ServerInfo {
  apiBaseUrl: string;
  authCredentials: AuthCredentials;
  instanceId: string;
}

interface sendServerPayload {
  email: string;
  accountId: string;
  newPassword: string;
}

export async function sendNewPasswordToServer(
  serverInfo: ServerInfo,
  payload: sendServerPayload,
  log: (
    level: LogLevel,
    message: string,
    context?: LogContext,
  ) => void,
  signal?: AbortSignal,
) {
  try {
    if (!payload.accountId) {
      throw new Error("Netflix reset payload missing accountId");
    }
    await updateNetflixAccountStatus(
      serverInfo.apiBaseUrl,
      serverInfo.authCredentials,
      payload.accountId,
      payload.newPassword,
      signal,
    );
  } catch (error) {
    log(
      "error",
      `Berhasil reset password Netflix pada ${payload.email} tapi gagal update data app: ${error instanceof Error ? error.message : String(error)}`,
      {
        instanceId: serverInfo.instanceId,
      },
    );
    throw error;
  }
}
