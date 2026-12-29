import "server-only";

// This browser implementation is retired. Neither credentials nor saved
// connection state can authorize it. Web search and Meta Graph are separate.
export function isBrowserDiscoveryAllowed(): boolean {
  return false;
}
