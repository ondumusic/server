/// <reference lib="webworker" />

declare const self: ServiceWorkerGlobalScope;

interface PrewarmMessage {
  type: "PREWARM";
  urls: string[];
}

interface PruneMessage {
  type: "PRUNE";
  urls: string[];
}

interface PrewarmProgressMessage {
  type: "PREWARM_PROGRESS";
  done: number;
  total: number;
}

interface PrefetchTrackMessage {
  type: "PREFETCH_TRACK";
  url: string;
}

const CACHE_NAME = "artwork-v2";
const TRACK_CACHE_NAME = "tracks-v1";
const PREWARM_CONCURRENCY = 3;

// Cached tracks is only intended for quick prefetch, not for offline support.
const MAX_CACHED_TRACKS = 3;

// Keep list of cached tracks in-memory for quick sync lookup.
let cachedTracks: string[] = [];
caches
  .open(TRACK_CACHE_NAME)
  .then((cache) => cache.keys())
  .then((keys) => {
    cachedTracks = keys.map((key) => key.url);
  });

// This marks the track as most recently-used and also cleans up
// the oldest one outside of MAX_CACHED_TRACKS.
async function touchTrack(key: string): Promise<void> {
  cachedTracks = [...cachedTracks.filter((url) => url !== key), key];

  const cache = await caches.open(TRACK_CACHE_NAME);
  while (cachedTracks.length > MAX_CACHED_TRACKS) {
    const oldest = cachedTracks.shift();
    if (oldest) await cache.delete(oldest);
  }
}

let trackPrefetch: AbortController | undefined;

let cachePromise: Promise<Cache>;
const getCache = () => {
  if (!cachePromise) cachePromise = caches.open(CACHE_NAME);
  return cachePromise;
};

function isArtworkRequest(url: URL): boolean {
  return url.pathname.startsWith("/artwork/");
}

function isTrackRequest(url: URL): boolean {
  return url.pathname.startsWith("/stream/");
}

function cleanTrackUrl(url: string): string {
  const parsed = new URL(url, self.location.origin);
  // We don't want to include the play token in the cached track url
  parsed.searchParams.delete("token");
  return parsed.toString();
}

async function prefetchTrack(url: string): Promise<void> {
  const key = cleanTrackUrl(url);

  // skip if already cached
  if (cachedTracks.includes(key)) return touchTrack(key);

  // abort any pending fetches if we need to start fetching the next-next one.
  trackPrefetch?.abort();
  const controller = new AbortController();
  trackPrefetch = controller;

  // attempt to fetch it!
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      priority: "low",
    } as RequestInit);
    if (res.status === 200) {
      const cache = await caches.open(TRACK_CACHE_NAME);
      await cache.put(key, res);
      await touchTrack(key);
    }
  } catch {
    // noop. the browser will just try from server itself if we don't
    // have it cached here.
  } finally {
    // clean up the abort controller if it's still for this current fetch
    if (trackPrefetch === controller) trackPrefetch = undefined;
  }
}

async function handleTrack(req: Request): Promise<Response> {
  const cache = await caches.open(TRACK_CACHE_NAME);
  const cached = await cache.match(cleanTrackUrl(req.url));

  // Not cached? Just request it from the server directly!
  if (!cached) return fetch(req);
  touchTrack(cleanTrackUrl(req.url));

  // Cached! Let's see what is requested.
  const file = await cached.blob();
  const headers = {
    "content-type": cached.headers.get("content-type") ?? "audio/mpeg",
    "accept-ranges": "bytes",
  };

  // Is this a range request? If not we can just return the full track.
  const range = req.headers.get("range")?.match(/bytes=(\d*)-(\d*)/);
  if (!range) {
    return new Response(file, {
      headers: { ...headers, "content-length": String(file.size) },
    });
  }

  // Fine. Let's deal with this range request.
  const [, from, to] = range;
  const start =
    from === "" ? Math.max(0, file.size - Number(to)) : Number(from);
  const end =
    from === "" || to === ""
      ? file.size - 1
      : Math.min(Number(to), file.size - 1);

  // Is the range satisfiable?
  if (start >= file.size) {
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${file.size}` },
    });
  }

  // Return the requested range as partial content
  return new Response(file.slice(start, end + 1), {
    status: 206,
    headers: {
      ...headers,
      "content-length": String(end - start + 1),
      "content-range": `bytes ${start}-${end}/${file.size}`,
    },
  });
}

async function handleArtwork(req: Request, event: FetchEvent) {
  const cache = await getCache();
  const cached = await cache.match(req, {
    ignoreVary: true,
    ignoreSearch: true,
  });
  if (cached) return cached;

  try {
    const res = await fetch(req);
    if (res.ok) {
      // Don't block the response on cache write
      event.waitUntil(cache.put(req, res.clone()));
    }
    return res;
  } catch {
    return Response.error();
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(
            (n) =>
              (n.startsWith("artwork-") && n !== CACHE_NAME) ||
              (n.startsWith("tracks-") && n !== TRACK_CACHE_NAME),
          )
          .map((n) => caches.delete(n)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (isArtworkRequest(url)) {
    event.respondWith(handleArtwork(req, event));
    return;
  }

  if (isTrackRequest(url) && cachedTracks.includes(cleanTrackUrl(req.url))) {
    event.respondWith(handleTrack(req));
  }
});

self.addEventListener("message", (event: ExtendableMessageEvent) => {
  const data = event.data as
    | PrewarmMessage
    | PruneMessage
    | PrefetchTrackMessage
    | undefined;
  if (data?.type === "PREWARM") {
    event.waitUntil(prewarm(data.urls));
  } else if (data?.type === "PRUNE") {
    event.waitUntil(prune(data.urls));
  } else if (data?.type === "PREFETCH_TRACK") {
    event.waitUntil(prefetchTrack(data.url));
  }
});

// Artwork urls look like /artwork/{kind}/{id}/{hash}/{variant}.jpg (e.g. kind
// "albums"), returns "{kind}/{id}/{hash}" or null for urls in another format
// (e.g. from before the artwork had a hash).
function artworkHash(url: string): string | null {
  const parts = new URL(url, self.location.origin).pathname.split("/");
  const [, prefix, kind, id, hash, variant] = parts;

  return parts.length === 6 &&
    prefix === "artwork" &&
    kind &&
    id &&
    hash &&
    variant
    ? `${kind}/${id}/${hash}`
    : null;
}

// Removes cached artwork that is no longer current, urls should contain the
// current artwork of all albums.
async function prune(urls: string[]): Promise<void> {
  const cache = await getCache();
  const current = new Set(urls.map(artworkHash));

  for (const request of await cache.keys()) {
    const hash = artworkHash(request.url);
    if (!hash || !current.has(hash)) {
      await cache.delete(request);
    }
  }
}

async function reportPrewarm(done: number, total: number): Promise<void> {
  const message: PrewarmProgressMessage = {
    type: "PREWARM_PROGRESS",
    done,
    total,
  };
  const clients = await self.clients.matchAll({ type: "window" });
  for (const client of clients) client.postMessage(message);
}

async function prewarm(urls: string[]): Promise<void> {
  const cache = await getCache();
  const exists = new Set((await cache.keys()).map((r) => r.url));
  const queue = urls.filter(
    (u) => !exists.has(new URL(u, self.location.origin).href),
  );
  const total = queue.length;
  let done = 0;
  await reportPrewarm(done, total);
  if (total === 0) return;

  const worker = async (): Promise<void> => {
    while (queue.length > 0) {
      const url = queue.shift();
      if (!url) return;

      // Skip if already cached (cheap, hits disk-backed cache storage)
      const existing = await cache.match(url);
      if (!existing) {
        try {
          const res = await fetch(url, { priority: "low" } as RequestInit);
          if (res.status === 200 && !res.headers.has("Content-Range")) {
            await cache.put(url, res);
          }
        } catch {
          // we can ignore these errors
        }
      }
      done += 1;
      await reportPrewarm(done, total);
    }
  };

  await Promise.all(
    Array.from({ length: PREWARM_CONCURRENCY }, () => worker()),
  );
}
