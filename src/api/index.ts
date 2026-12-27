import { createHash } from "node:crypto";
import { createServer, type ServerResponse, type IncomingMessage } from "node:http";
import { TLSSocket } from "node:tls";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PUBLIC_URL } from "../config.js";
import { DEFAULT_SERVER, PLAYER_IDS, type ServerKind } from "../servers/kinds.js";
import { proxyStream } from "../proxy/stream.js";
import { renderPage } from "../web/page.js";
import { handleLivePlaylist, handleResolveOne } from "./resolve.js";
import { fetchChannelList, generateM3u8Playlist } from "../channels/index.js";
import { fetchEventsFeed } from "../events/index.js";

const PORT = Number(process.env.PORT ?? "3000");

const webRoot = [
  join(dirname(fileURLToPath(import.meta.url)), "../web"),
  join(process.cwd(), "src/web"),
].find((path) => existsSync(join(path, "style.css")))!;

const CORS = { "Access-Control-Allow-Origin": "*" };
const PREFLIGHT = {
  ...CORS,
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*, Range",
  "Access-Control-Max-Age": "86400",
};

const staticFiles: Record<string, [string, string]> = {
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "application/javascript; charset=utf-8"],
};

// Content hash per static file, appended as ?v= in the page. CDNs (Cloudflare caches
// .css/.js by default) and browsers otherwise keep serving old assets against new HTML.
const assetVersions: Record<string, string> = Object.fromEntries(
  Object.entries(staticFiles).map(([path, [file]]) => {
    const full = join(webRoot, file);
    const version = existsSync(full)
      ? createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 12)
      : "dev";
    return [path, version];
  }),
);

const pageAssets = {
  css: `/style.css?v=${assetVersions["/style.css"]}`,
  js: `/app.js?v=${assetVersions["/app.js"]}`,
};

const IMMUTABLE = { "Cache-Control": "public, max-age=31536000, immutable" };
const REVALIDATE = { "Cache-Control": "no-cache" };

function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer,
  contentType: string,
  extra?: Record<string, string>,
) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": buf.byteLength,
    ...CORS,
    ...extra,
  });
  res.end(buf);
}

// Rewritten HLS playlists use root-relative links ("/api/proxy?..."). Players resolve them
// against the URL they fetched the playlist from, so playback works through any hostname
// (LAN, tunnel, proxy) without knowing it — unlike absolute links built from Host.
const PLAYLIST_BASE = "";

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw?.split(",")[0]?.trim() || undefined;
}

// Origin clients use to reach us. Behind a TLS-terminating proxy the socket is plain
// HTTP, so absolute links (playlists, live URLs) must follow X-Forwarded-* or PUBLIC_URL.
function publicOrigin(req: IncomingMessage): string {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = firstHeader(req.headers["x-forwarded-proto"])
    ?? (req.socket instanceof TLSSocket ? "https" : "http");
  const host = firstHeader(req.headers["x-forwarded-host"]) ?? req.headers.host ?? "localhost";
  return `${proto}://${host}`;
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, PREFLIGHT);
      res.end();
      return;
    }
    // HEAD shares the GET path; node's http server drops the body for HEAD responses.
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, "method not allowed", "text/plain", { Allow: "GET, HEAD, OPTIONS" });
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const origin = publicOrigin(req);
    if (url.pathname === "/api/proxy") {
      const result = await proxyStream(url.searchParams, PLAYLIST_BASE);
      send(res, result.status, result.body, result.type, result.headers);
      return;
    }
    if (url.pathname === "/api/live") {
      const channelId = Number(url.searchParams.get("channel"));
      const serverParam = url.searchParams.get("server");
      if (!Number.isFinite(channelId) || channelId < 1) {
        send(res, 400, "channel required", "text/plain");
        return;
      }
      if (!serverParam || !PLAYER_IDS.includes(serverParam as ServerKind)) {
        send(res, 400, "server required", "text/plain");
        return;
      }
      const variantRaw = url.searchParams.get("v");
      const variant =
        variantRaw != null && variantRaw !== "" ? Number(variantRaw) : null;
      await handleLivePlaylist(
        res,
        channelId,
        serverParam as ServerKind,
        PLAYLIST_BASE,
        url.searchParams.get("u"),
        Number.isFinite(variant as number) ? (variant as number) : null,
      );
      return;
    }
    if (url.pathname === "/api/resolve") {
      const channelId = Number(url.searchParams.get("channel"));
      const serverParam = url.searchParams.get("server");
      if (!Number.isFinite(channelId) || channelId < 1) {
        send(res, 400, "channel required", "text/plain");
        return;
      }
      const server = serverParam && PLAYER_IDS.includes(serverParam as ServerKind)
        ? (serverParam as ServerKind)
        : DEFAULT_SERVER;
      await handleResolveOne(res, channelId, server, origin);
      return;
    }
    if (url.pathname === "/api/events") {
      try {
        const feed = await fetchEventsFeed();
        send(res, 200, JSON.stringify(feed), "application/json; charset=utf-8", {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "failed";
        send(res, 502, JSON.stringify({ error: message }), "application/json; charset=utf-8", {
          "Access-Control-Allow-Origin": "*",
        });
      }
      return;
    }
    if (url.pathname === "/api/channels") {
      const channels = await fetchChannelList();
      send(
        res,
        200,
        JSON.stringify(channels),
        "application/json; charset=utf-8",
        { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" },
      );
      return;
    }
    if (
      url.pathname === "/api/channels.m3u8" ||
      url.pathname === "/playlist.m3u8" ||
      url.pathname === "/channels.m3u8"
    ) {
      const serverParam = url.searchParams.get("server");
      const server = serverParam && PLAYER_IDS.includes(serverParam as ServerKind)
        ? (serverParam as ServerKind)
        : DEFAULT_SERVER;
      const channels = await fetchChannelList();
      const m3u8 = generateM3u8Playlist(channels, origin, server);
      send(
        res,
        200,
        m3u8,
        "application/x-mpegURL; charset=utf-8",
        {
          "Access-Control-Allow-Origin": "*",
          "Content-Disposition": 'inline; filename="daddylive.m3u8"',
          "Cache-Control": "public, max-age=300",
        },
      );
      return;
    }
    const streamMatch = url.pathname.match(/^\/api\/stream\/(\d+)\.m3u8$/);
    if (streamMatch) {
      const channelId = Number(streamMatch[1]);
      const serverParam = url.searchParams.get("server") ?? DEFAULT_SERVER;
      if (!PLAYER_IDS.includes(serverParam as ServerKind)) {
        send(res, 400, "invalid server", "text/plain");
        return;
      }
      const variantRaw = url.searchParams.get("v");
      const variant =
        variantRaw != null && variantRaw !== "" ? Number(variantRaw) : null;
      await handleLivePlaylist(
        res,
        channelId,
        serverParam as ServerKind,
        PLAYLIST_BASE,
        url.searchParams.get("u"),
        Number.isFinite(variant as number) ? (variant as number) : null,
      );
      return;
    }
    const asset = staticFiles[url.pathname];
    if (asset) {
      // Only the current hashed URL is cacheable forever; anything else must revalidate.
      const current = url.searchParams.get("v") === assetVersions[url.pathname];
      send(res, 200, readFileSync(join(webRoot, asset[0])), asset[1], current ? IMMUTABLE : REVALIDATE);
      return;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      send(res, 200, renderPage(pageAssets), "text/html; charset=utf-8", REVALIDATE);
      return;
    }
    send(res, 404, "not found", "text/plain");
  } catch (err) {
    const message = err instanceof Error ? err.message : "error";
    send(res, 500, message, "text/plain");
  }
});

server.listen(PORT, () => {
  process.stdout.write(`listening on http://localhost:${PORT}\n`);
});

// Exit promptly on `docker stop` instead of waiting for SIGKILL.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
