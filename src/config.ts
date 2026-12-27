export const DLHD_BASE = process.env.DLHD_BASE ?? "https://thedaddy.li/";

// Upstream fetch timeouts — a stalled CDN otherwise holds the client connection open forever.
export const HTML_TIMEOUT_MS = 15_000;
export const MEDIA_TIMEOUT_MS = 20_000;
