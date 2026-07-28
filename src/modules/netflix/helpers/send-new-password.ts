import type { AuthCredentials } from "../../../core/auth.js";
import type {
  LogContext,
  LogLevel,
  LogToDbOptions,
} from "../../../types/logger.type.js";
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
    logToDbOptions?: LogToDbOptions,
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
      {
        level: "NEED_ACTION",
        context: "ResetNetflixPassword",
        customMessage: `Berhasil reset password netflix tetapi gagal update data di app [${error instanceof Error ? error.message : String(error)}]. Silahkan clear dan ubah password manual pada email ${payload.email}.`,
      },
    );
    throw error;
  }
}
