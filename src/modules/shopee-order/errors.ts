/**
 * Custom Error Classes for ShopeeOrderModule
 */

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
