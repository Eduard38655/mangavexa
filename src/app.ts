import cors from "@elysiajs/cors";
import openapi from "@elysiajs/openapi";
import { Elysia } from "elysia";
import { CORS_CREDENTIALS, CORS_ORIGIN, NODE_ENV, validateConfig } from "./core/config";
import { harvestNow, poolStats, warmPool } from "./core/lib/proxyPool";
import { mappingRoutes } from "./core/mappingRoutes";
import { proxyRoutes } from "./core/proxyRoutes";
import { isNode } from "./core/runtime";
import { animeRoutes } from "./providers/anime/route";
import { atsu } from "./providers/manga/atsu/atsu";
import { mangaRoutes } from "./providers/manga/route";
import { metaRoutes } from "./providers/meta/route";
import { movieTvRoutes } from "./providers/movie-tv/route";
import { musicRoutes } from "./providers/music/route";
import { streamRoutes } from "./providers/stream/route";

const VERSION = "3.0.0";

const documentation = openapi({
  path: "/docs",
  documentation: {
    info: { title: "Cooren API", version: VERSION },
    tags: [
      { name: "anime", description: "📺 Anime Providers & Mappings" },
      { name: "meta", description: "🔍 Meta Providers — AniList-backed anime discovery" },
      { name: "manga", description: "📚 Manga Providers (e.g., Mangaball, Atsu)" },
      { name: "movie", description: "🍿 Movie & TV Providers" },
      { name: "stream", description: "⚡ Direct Stream Providers" },
      { name: "proxy", description: "🥷 Utilities" },
    ],
  },
});

validateConfig();

const adapter = isNode ? (await import("@elysiajs/node")).node() : undefined;

const app = new Elysia({ adapter, serve: { idleTimeout: 120 } })
  .use(
    cors({
      origin: CORS_ORIGIN === "*" ? true : CORS_ORIGIN.split(","),
      credentials: CORS_CREDENTIALS,
    }),
  )
  .onRequest(({ request }) => {
    const url = new URL(request.url);
    if (url.pathname.includes("//")) {
      url.pathname = url.pathname.replace(/\/{2,}/g, "/");
      return Response.redirect(url.href, 301);
    }
  })
  .use(documentation)
  .get(
    "/",
    () => ({
      name: "Cooren API",
      version: VERSION,
      repo: "https://github.com/CoorenLabs/CoorenLabs.git",
      environment: NODE_ENV,
      about:
        "Cooren is a high-performance, scalable scraping engine designed to collect, organize, and deliver structured data from across the world of anime, movies, manga, and music, all in one unified ecosystem",
      status: "operational",
    }),
    { detail: { tags: ["core"], summary: "System Status & API Overview" } },
  )
  .get("/warm", () => {
    warmPool();
    // Precalcula en segundo plano las respuestas pesadas de la portada para
    // que la primera visita del usuario sea rápida (no bloquea el ping).
    void atsu.fetchFilters().catch(() => {});
    void atsu.fetchLatestChapters(0, true).catch(() => {});
    void (async () => {
      try {
        // Calienta últimas publicaciones y también sus páginas de lectura
        // (gratis, secuencial) para que abrir un capítulo reciente sea rápido.
        const latest = await atsu.fetchLatestChapters(0, true).catch(() => null) as any;
        const latestItems = Array.isArray(latest?.items) ? latest.items : [];
        for (const it of latestItems.slice(0, 5)) {
          if (it?.mangaId && it?.chapterId) {
            await atsu.fetchChapterPages(it.mangaId, it.chapterId).catch(() => {});
          }
        }

        const home = (await atsu.parseHome(true)) as Record<
          string,
          { items?: Array<{ id?: string }> }
        >;
        const ids: string[] = [];
        for (const key of ["popular", "trending-carousel", "most-bookmarked"]) {
          for (const item of home[key]?.items ?? []) {
            if (item?.id && !ids.includes(item.id)) ids.push(item.id);
            if (ids.length >= 6) break;
          }
          if (ids.length >= 6) break;
        }
        // Precarga las fichas más visitadas (la lista de capítulos es lo que
        // más tarda en un detalle). Secuencial y con fallos ignorados.
        for (const id of ids.slice(0, 6)) {
          await atsu.fetchMangaDetails(id).catch(() => {});
        }
      } catch {
        /* el siguiente ciclo reintentará */
      }
    })();
    return { ok: true, warmed: true, pool: poolStats().size };
  })
  .get("/diag/pool", () => {
    warmPool();
    return poolStats();
  })
  .get("/diag/pool/harvest", async () => {
    await harvestNow();
    const stats = poolStats();
    let test: unknown = null;
    try {
      const { proxiedFetch } = await import("./core/lib/proxyPool");
      const res = await proxiedFetch(
        "https://atsu.moe/api/home2/popular?offset=0&limit=1&types=Manga%2CManhwa%2CManhua%2COEL&adult=1",
        { headers: { Accept: "application/json", Referer: "https://atsu.moe/" }, timeoutMs: 12000 },
      );
      const text = await res.text();
      test = { status: res.status, len: text.length, head: text.slice(0, 160) };
    } catch (e) {
      test = { error: (e as Error)?.message ?? String(e) };
    }
    return { ...stats, test };
  })
  .get(
    "/diag/atsu",
    async () => {
      const target =
        "https://atsu.moe/api/home2/popular?offset=0&limit=1&types=Manga%2CManhwa%2CManhua%2COEL&adult=1";
      const ua =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";
      const out: Record<string, unknown> = { time: new Date().toISOString() };

      try {
        const r = await fetch(target, {
          headers: { Accept: "application/json", "User-Agent": ua, Referer: "https://atsu.moe/" },
          signal: AbortSignal.timeout(20000),
        });
        out.plain = { status: r.status, ok: r.ok, head: (await r.text()).slice(0, 160) };
      } catch (e) {
        out.plain = { error: (e as Error)?.message ?? String(e) };
      }

      try {
        const { browserFetch } = await import("./core/lib/impersonate");
        const r = await browserFetch(target, {
          headers: { Accept: "application/json", "User-Agent": ua, Referer: "https://atsu.moe/" },
          signal: AbortSignal.timeout(30000),
        });
        out.wreq = { status: r.status, ok: r.ok, head: (await r.text()).slice(0, 160) };
      } catch (e) {
        out.wreq = { error: (e as Error)?.stack?.slice(0, 600) ?? String(e) };
      }

      try {
        const r = await fetch(
          "https://mangavexa-api.hot-animes.workers.dev/r/atsu/api/home2/popular?offset=0&limit=1",
          {
            headers: { "x-relay-key": "mvx_85f5d14b6ead0f1d413e6154178c3cfb1b040dfa87c41a94" },
            signal: AbortSignal.timeout(20000),
          },
        );
        out.cfRelay = { status: r.status, ok: r.ok, head: (await r.text()).slice(0, 160) };
      } catch (e) {
        out.cfRelay = { error: (e as Error)?.message ?? String(e) };
      }

      return out;
    },
    { detail: { tags: ["core"], summary: "Diagnóstico de acceso a Atsu" } },
  )
  .use(movieTvRoutes)
  .use(animeRoutes)
  .use(mangaRoutes)
  .use(musicRoutes)
  .use(streamRoutes)
  .use(metaRoutes)
  .use(proxyRoutes)
  .use(mappingRoutes);

export default app;
