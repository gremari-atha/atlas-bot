const ABORTED_NAVIGATION_PATTERN =
  /NS_BINDING_ABORTED|interrupted by another navigation/i;

const TRANSIENT_NAVIGATION_PATTERN =
  /NS_ERROR_FAILURE|NS_ERROR_NET_|NS_ERROR_CONNECTION_REFUSED|NS_ERROR_NET_TIMEOUT|NS_ERROR_NET_INTERRUPT|NS_ERROR_NET_RESET|NS_ERROR_NET_PARTIAL_TRANSFER|NS_ERROR_DOCUMENT_NOT_CACHED|NS_ERROR_UNKNOWN_HOST|NS_ERROR_PROXY_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_REFUSED|ERR_TIMED_OUT|ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED|ERR_ABORTED|net::ERR_/i;

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isAbortedNavigationError(error: unknown): boolean {
  return ABORTED_NAVIGATION_PATTERN.test(errorMessageOf(error));
}

export function isTransientNavigationError(error: unknown): boolean {
  return (
    isAbortedNavigationError(error) ||
    TRANSIENT_NAVIGATION_PATTERN.test(errorMessageOf(error))
  );
}
