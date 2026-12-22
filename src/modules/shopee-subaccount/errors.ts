export class AlreadyProcessedError extends Error {
  name = "AlreadyProcessedError";
}

export class NoProductBindError extends Error {
  name = "NoProductBindError";
}

export class NoAccountError extends Error {
  name = "NoAccountError";
}

export class TransactionExistNoAccountError extends Error {
  name = "TransactionExistNoAccountError";
}

export class FetchFailedError extends Error {
  name = "FetchFailedError";
}

export class CredentialInvalidError extends Error {
  name = "CredentialInvalidError";
}

export class LoginCycleFailedError extends Error {
  name = "LoginCycleFailedError";
}

export class LoginSuspendedError extends Error {
  name = "LoginSuspendedError";
}

export class CaptchaBlockedError extends Error {
  name = "CaptchaBlockedError";
}

export class ShopMismatchError extends Error {
  name = "ShopMismatchError";
}

export class ShopNotRegisteredError extends Error {
  name = "ShopNotRegisteredError";
}

export class TaskAbortedError extends Error {
  name = "TaskAbortedError";
}
