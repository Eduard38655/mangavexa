import { getJson, HttpError, proxyImage, USER_AGENT } from "../shared";

const BASE_URL = "https://atsu.moe";
const CDN = "https://cdn.atsu.moe/static";
const PAGE_SIZE = 30;
const DEFAULT_TYPES = "Manga,Manhwa,Manhua,OEL";
const HEADERS = { Accept: "application/json", "User-Agent": USER_AGENT, Referer: `${BASE_URL}/` };
const SEARCH = {
  q: "*",
  query_by: "title,englishTitle,otherNames,authors,acronyms",
  include_fields:
    "id,title,poster,posterSmall,posterMedium,image,smallImage,mediumImage,largeImage,type,isAdult",
  sort_by: "views:desc",
};

export type Section =
  | "trending"
  | "mostBookmarked"
  | "recentlyUpdated"
  | "topRated"
  | "popular"
  | "recentlyAdded";

type ExploreFilter = {
  genres?: string;
  types?: string;
  statuses?: string;
  page: number;
  adult: boolean;
  sort?: string;
};

/** Atsu unificó la grafía del tipo como "Manhwa"; aceptamos también la antigua "Manwha". */
function normalizeTypes(value?: string) {
  const types = list(value).map((type) => (type.toLowerCase() === "manwha" ? "Manhwa" : type));
  return (types.length ? types : list(DEFAULT_TYPES)).join(",");
}

/** La API nueva usa offset/limit (0-based) en /api/home2/*. */
async function fetchHome2(
  name: string,
  offset: number,
  limit: number,
  { adult = false, types, timeframe }: { adult?: boolean; types?: string; timeframe?: string } = {},
) {
  const params: Record<string, string> = {
    offset: String(offset),
    limit: String(limit),
    types: normalizeTypes(types),
  };
  if (adult) params.adult = "1";
  if (timeframe) params.timeframe = timeframe;
  const { items } = await get(`/api/home2/${name}`, params, true);
  return (items ?? []).map(toItem);
}

/** Periodos que acepta /api/home2/mostBookmarked (daily|weekly|monthly|all). */
function mapTimeframe(value?: string) {
  switch ((value ?? "").toLowerCase()) {
    case "1":
    case "daily":
    case "day":
      return "daily";
    case "30":
    case "monthly":
    case "month":
      return "monthly";
    case "all":
      return "all";
    case "7":
    case "weekly":
    case "week":
    default:
      return "weekly";
  }
}

function get<T = any>(path: string, params?: Record<string, string>, rejectsInput = false) {
  const query = params ? `?${new URLSearchParams(params)}` : "";
  return getJson<T>("Atsu", `${BASE_URL}${path}${query}`, { headers: HEADERS }, rejectsInput);
}

/**
 * Imagen directa del CDN de Atsu. El navegador del visitante (IP residencial /
 * móvil) carga la imagen directamente: los CDN de Atsu no bloquean por
 * Referer y así no dependemos de proxies para el tráfico de imágenes.
 * Si alguna imagen necesita el proxy del servidor, sigue existiendo la ruta
 * /manga/atsu/image/* (proxyImage).
 */
function image(path?: string | null) {
  if (!path) return "";
  if (/^https?:\/\//.test(path)) return path;
  return `${CDN}/${path.replace(/^\/+/, "").replace(/^static\//, "")}`;
}

function toItem(item: any) {
  return {
    id: item.id,
    title: item.title,
    thumbnail: image(item.image ?? item.poster),
    images: {
      small: image(item.smallImage ?? item.posterSmall),
      medium: image(item.mediumImage ?? item.posterMedium),
      large: image(item.largeImage ?? item.image ?? item.poster),
    },
    type: item.type,
    isAdult: item.isAdult ?? false,
  };
}

function list(value?: string) {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function quote(value: string) {
  return `\`${value.replace(/`/g, "\\`")}\``;
}

/**
 * La portada antigua (/api/home/page) ya no existe en Atsu. La componemos con
 * los rankings de /api/home2/* y el carrusel con la búsqueda ordenada por
 * trending. Las claves son las que espera el frontend (kebab-case).
 */
async function parseHome(adult = false) {
  const LIMIT = 14;
  const HERO_LIMIT = 8;
  const sections: [string, string, string | undefined][] = [
    ["popular", "popular", undefined],
    ["most-bookmarked", "mostBookmarked", "weekly"],
    ["hot-updates", "hotUpdates", undefined],
    ["recently-updated", "recentlyUpdated", undefined],
    ["top-rated", "topRated", undefined],
    ["recently-added", "recentlyAdded", undefined],
  ];
  const titles: Record<string, string> = {
    "trending-carousel": "Tendencias",
    popular: "Populares",
    "most-bookmarked": "Más guardados",
    "hot-updates": "Últimas actualizaciones",
    "recently-updated": "Actualizados recientemente",
    "top-rated": "Mejor valorados",
    "recently-added": "Recién añadidos",
  };

  const [hero, results] = await Promise.all([
    explore({ page: 0, adult, sort: "trending:desc" })
      .then((response) => response.items.slice(0, HERO_LIMIT))
      .catch(() => null),
    Promise.allSettled(
      sections.map(([, name, timeframe]) => fetchHome2(name, 0, LIMIT, { adult, timeframe })),
    ),
  ]);

  const result: Record<string, { title: string; items: ReturnType<typeof toItem>[] }> = {};
  if (hero?.length) result["trending-carousel"] = { title: titles["trending-carousel"], items: hero };

  let failed = 0;
  results.forEach((outcome, index) => {
    const key = sections[index][0];
    if (outcome.status === "fulfilled") {
      if (outcome.value.length) result[key] = { title: titles[key] ?? key, items: outcome.value };
    } else {
      failed += 1;
    }
  });

  if (!hero && failed === sections.length) {
    const firstFailure = results.find((outcome) => outcome.status === "rejected") as
      | PromiseRejectedResult
      | undefined;
    throw firstFailure?.reason ?? new HttpError(502, "Atsu home is unavailable");
  }
  return result;
}

async function fetchSection(
  section: Section,
  page: number,
  adult: boolean,
  { types, timeframe }: { types?: string; timeframe?: string } = {},
) {
  // "Tendencias" es una ordenación de la búsqueda, no un endpoint de home2.
  if (section === "trending") {
    return explore({ page, adult, types, sort: "trending:desc" });
  }

  const endpoint: Record<Exclude<Section, "trending">, string> = {
    popular: "popular",
    topRated: "topRated",
    mostBookmarked: "mostBookmarked",
    recentlyUpdated: "recentlyUpdated",
    recentlyAdded: "recentlyAdded",
  };
  const items = await fetchHome2(endpoint[section], page * PAGE_SIZE, PAGE_SIZE, {
    adult,
    types,
    timeframe: section === "mostBookmarked" ? mapTimeframe(timeframe) : undefined,
  });
  return { page, items };
}

const LATEST_PAGE_SIZE = 30;
/** Obras que se inspeccionan por ventana (varias no tienen capítulos legibles y se descartan). */
const LATEST_SCAN_WINDOW = 60;
/** Ventanas máximas por página si la primera no alcanza los 30 capítulos legibles. */
const LATEST_MAX_WINDOWS = 3;
const LATEST_CACHE_TTL = 5 * 60_000;
const LATEST_CONCURRENCY = 20;

type LatestChapterInfo = {
  isAdult: boolean;
  chapterId: string;
  chapterTitle: string;
  chapterNumber: number | null;
  pages: number;
  createdAt: number | null;
  scanlator: string | null;
};

const latestChapterCache = new Map<string, { at: number; info: LatestChapterInfo | null }>();

function numberOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Elige el capítulo más reciente de la obra. Se prefieren capítulos con
 * páginas porque algunos recién subidos aún devuelven pageCount 0.
 */
function pickLatestChapter(manga: any): LatestChapterInfo | null {
  const chapters: any[] = Array.isArray(manga?.chapters) ? manga.chapters : [];
  if (!chapters.length) return null;

  const withPages = chapters.filter((chapter) => (numberOrNull(chapter.pageCount) ?? 0) > 0);
  const pool = withPages.length ? withPages : chapters;
  const latest = pool.reduce((best: any, chapter: any) => {
    if (!best) return chapter;
    const time = numberOrNull(chapter.createdAt) ?? 0;
    const bestTime = numberOrNull(best.createdAt) ?? 0;
    if (time !== bestTime) return time > bestTime ? chapter : best;
    return (numberOrNull(chapter.number) ?? 0) > (numberOrNull(best.number) ?? 0) ? chapter : best;
  }, null);

  const scanlators = new Map<string, string>(
    (manga?.scanlators ?? []).map((scan: any) => [scan.id, scan.name]),
  );
  const scanId = latest.scanlationMangaId ?? latest.scanId ?? null;
  return {
    isAdult: manga?.isAdult === true,
    chapterId: latest.id,
    chapterTitle: latest.title || `Chapter ${latest.number ?? ""}`.trim(),
    chapterNumber: numberOrNull(latest.number),
    pages: numberOrNull(latest.pageCount) ?? 0,
    createdAt: numberOrNull(latest.createdAt),
    scanlator: (scanId && scanlators.get(scanId)) || null,
  };
}

async function latestChapterFor(id: string) {
  const cached = latestChapterCache.get(id);
  if (cached && Date.now() - cached.at < LATEST_CACHE_TTL) return cached.info;
  try {
    const page = await get("/api/manga/page", { id });
    const info = pickLatestChapter(page?.mangaPage);
    if (latestChapterCache.size >= 600) {
      for (const key of [...latestChapterCache.keys()].slice(0, 200)) latestChapterCache.delete(key);
    }
    latestChapterCache.set(id, { at: Date.now(), info });
    return info;
  } catch {
    // Una obra que falla no debe tumbar toda la sección.
    return null;
  }
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await task(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Capítulos recién publicados: obra + su último capítulo.
 * Se apoya en home2/recentlyUpdated (ordenado por última actualización) y
 * consulta /api/manga/page de cada obra (1 petición por obra, con caché).
 * Cada página devuelve hasta 30 capítulos legibles: se inspeccionan ventanas
 * de 60 obras y se descartan las que no tienen páginas o no son adultas.
 */
async function fetchLatestChapters(
  page: number,
  adult: boolean,
  { types }: { types?: string } = {},
) {
  const collected: Array<{
    mangaId: string;
    title: string;
    thumbnail: string;
    images: ReturnType<typeof toItem>["images"];
    type: string;
    isAdult: boolean;
    chapterId: string;
    chapterTitle: string;
    chapterNumber: number | null;
    pages: number;
    createdAt: number | null;
    scanlator: string | null;
  }> = [];
  const seen = new Set<string>();
  let offset = page * LATEST_SCAN_WINDOW;
  let exhausted = false;

  for (
    let round = 0;
    round < LATEST_MAX_WINDOWS && collected.length < LATEST_PAGE_SIZE && !exhausted;
    round++
  ) {
    // La llamada a home2 a través de proxies gratuitos puede fallar: reintenta
    // una vez antes de rendir la ventana.
    let works: ReturnType<typeof toItem>[] = [];
    let windowError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        works = await fetchHome2("recentlyUpdated", offset, LATEST_SCAN_WINDOW, {
          adult,
          types,
        });
        windowError = null;
        break;
      } catch (err) {
        windowError = err;
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
    }
    offset += LATEST_SCAN_WINDOW;
    if (windowError) {
      // Si es la primera ventana y no tenemos nada, propaga para que el cliente
      // reintente; si ya reunimos elementos, devuelve lo conseguido.
      if (round === 0 && collected.length === 0) throw windowError;
      break;
    }
    if (works.length < LATEST_SCAN_WINDOW) exhausted = true;

    const enriched = await mapWithConcurrency(works, LATEST_CONCURRENCY, async (work) => {
      const info = await latestChapterFor(work.id);
      // Solo capítulos legibles: sin páginas (pageCount 0) no se pueden abrir en el lector.
      if (!info || info.pages <= 0) return null;
      if (info.isAdult !== (work.isAdult === true)) return null;
      if (adult && !info.isAdult) return null;
      return {
        mangaId: work.id,
        title: work.title,
        thumbnail: work.thumbnail,
        images: work.images,
        type: work.type,
        isAdult: info.isAdult,
        ...info,
      };
    });

    const valid = enriched
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));

    for (const item of valid) {
      if (seen.has(item.mangaId)) continue;
      seen.add(item.mangaId);
      collected.push(item);
      if (collected.length >= LATEST_PAGE_SIZE) break;
    }
  }

  return { page, items: collected, hasMore: collected.length >= LATEST_PAGE_SIZE };
}

async function fetchMangaDetails(id: string) {
  const [page, all] = await Promise.all([
    get("/api/manga/page", { id }),
    get("/api/manga/allChapters", { mangaId: id }).catch(() => null),
  ]);
  const manga = page?.mangaPage;
  if (!manga) throw new HttpError(404, "Manga not found");

  const chapters: any[] = all?.chapters?.length ? all.chapters : (manga.chapters ?? []);
  const scanlators = new Map<string, string>(
    (manga.scanlators ?? []).map((scan: any) => [scan.id, scan.name]),
  );

  return {
    id: manga.id,
    title: manga.title,
    englishTitle: manga.englishTitle || null,
    altTitles: manga.otherNames || [],
    synopsis: manga.synopsis || "",
    type: manga.type,
    isAdult: manga.isAdult ?? false,
    status: manga.status || "Unknown",
    genres: (manga.genres ?? []).map((genre: any) => ({ genre: genre.name, slug: genre.id })),
    authors: (manga.authors ?? []).map((author: any) => ({
      author: author.name,
      slug: author.slug || author.id,
      role: author.type || "Author",
    })),
    scanlators: manga.scanlators || [],
    poster: image(manga.poster?.image || manga.poster?.id),
    banner: image(manga.banner?.url),
    rating: manga.avgRating || null,
    views: manga.views || null,
    totalChapters: manga.totalChapterCount || chapters.length,
    chapters: chapters.map((chapter) => {
      const scanId = chapter.scanlationMangaId || chapter.scanId || null;
      return {
        id: chapter.id,
        title: chapter.title || `Chapter ${chapter.number}`,
        number: chapter.number,
        pages: chapter.pageCount,
        createdAt: chapter.createdAt,
        scanId,
        scanlator: (scanId && scanlators.get(scanId)) || "Unknown",
      };
    }),
  };
}

async function fetchChapterInfo(id: string) {
  const info = await get("/api/manga/info", { mangaId: id });
  if (!info?.id) throw new HttpError(404, "Info not found");
  return {
    id: info.id,
    title: info.title,
    type: info.type,
    chapters: (info.chapters ?? []).map((chapter: any) => ({
      id: chapter.id,
      title: chapter.title || `Chapter ${chapter.number}`,
      number: chapter.number,
      pages: chapter.pageCount,
      scanId: chapter.scanId,
    })),
  };
}

async function fetchChapterPages(mangaId: string, chapterId: string) {
  const { readChapter: chapter } = await get("/api/read/chapter", { mangaId, chapterId });
  if (!chapter) throw new HttpError(404, "Chapter not found");
  return {
    id: chapter.id,
    title: chapter.title,
    pages: (chapter.pages ?? []).map((page: any) => ({
      img: image(page.image),
      page: page.number,
    })),
  };
}

async function fetchFilters() {
  const data = await get("/api/explore/availableFilters");
  const options = (entries: any[] = []) =>
    entries.map((entry) => ({ name: entry.name, slug: entry.id }));
  return {
    genres: options(data.genres),
    types: options(data.types),
    statuses: options(data.statuses),
  };
}

async function explore({ genres, types, statuses, page, adult, sort }: ExploreFilter) {
  const typeList = list(normalizeTypes(types));
  const statusList = list(statuses);
  const filters = [
    ...list(genres).map((genre) => `genreIds:=${quote(genre)}`),
    `type:=[${typeList.map(quote).join(",")}]`,
    ...(statusList.length ? [`status:=[${statusList.map(quote).join(",")}]`] : []),
    `isAdult:=${adult}`,
    "views:>0",
    "hidden:!=true",
  ];
  const { hits } = await get("/collections/manga/documents/search", {
    ...SEARCH,
    sort_by: sort || SEARCH.sort_by,
    filter_by: filters.join(" && "),
    page: String(page + 1),
    per_page: String(PAGE_SIZE),
  });
  return { page, items: (hits ?? []).map((hit: any) => toItem(hit.document)) };
}

async function fetchAuthor(slug: string, page: number, type: string | undefined, adult: boolean) {
  const data = await get(
    "/api/browse/author",
    { authorSlug: slug, page: String(page), ...(type && { type }) },
    true,
  );
  if (!data?.author) throw new HttpError(404, "Author not found");
  const items: any[] = data.items ?? [];
  return {
    author: data.author.name || slug,
    role: type || "Any",
    page,
    items: (adult ? items : items.filter((item) => !item.isAdult)).map(toItem),
  };
}

function proxy(request: Request) {
  return proxyImage(request, `${BASE_URL}/`, (url) => {
    if (url.hostname === "atsu.moe") url.hostname = "cdn.atsu.moe";
  });
}

/** Caché TTL en memoria con stale-while-revalidate y deduplicación de vuelo. */
const memoryCache = new Map<string, { at: number; value: unknown }>();
const pendingCache = new Map<string, Promise<unknown>>();

function trimCache() {
  if (memoryCache.size <= 250) return;
  const now = Date.now();
  for (const [k, entry] of memoryCache) {
    if (now - entry.at > 60_000) memoryCache.delete(k);
  }
  while (memoryCache.size > 250) {
    const oldest = memoryCache.keys().next().value;
    if (!oldest) break;
    memoryCache.delete(oldest);
  }
}

function runRefresh<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const existing = pendingCache.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = loader()
    .then((value) => {
      memoryCache.set(key, { at: Date.now(), value });
      trimCache();
      return value;
    })
    .finally(() => pendingCache.delete(key));
  pendingCache.set(key, promise);
  return promise;
}

async function cached<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
  const entry = memoryCache.get(key);
  if (entry && Date.now() - entry.at < ttlMs) return entry.value as T;
  if (entry) {
    // Stale-while-revalidate: responde lo anterior al instante y refresca en bg.
    void runRefresh(key, loader).catch(() => {});
    return entry.value as T;
  }
  // Primera vez (o tras reinicio): hay que esperar al origen.
  return runRefresh(key, loader);
}

export const atsu = {
  parseHome: (adult = false) =>
    cached(`home:${adult ? 1 : 0}`, 10 * 60_000, () => parseHome(adult)),
  fetchSection: (
    section: Section,
    page: number,
    adult: boolean,
    options: { types?: string; timeframe?: string } = {},
  ) =>
    cached(
      `section:${section}:${page}:${adult ? 1 : 0}:${options.types ?? ""}:${options.timeframe ?? ""}`,
      10 * 60_000,
      () => fetchSection(section, page, adult, options),
    ),
  fetchLatestChapters: (page: number, adult: boolean, options: { types?: string } = {}) =>
    cached(
      `latest:${page}:${adult ? 1 : 0}:${options.types ?? ""}`,
      30 * 60_000,
      () => fetchLatestChapters(page, adult, options),
    ),
  fetchMangaDetails: (id: string) =>
    cached(`detail:${id}`, 60 * 60_000, () => fetchMangaDetails(id)),
  fetchChapterInfo: (id: string) =>
    cached(`info:${id}`, 60 * 60_000, () => fetchChapterInfo(id)),
  fetchChapterPages: (mangaId: string, chapterId: string) =>
    cached(`pages:${mangaId}:${chapterId}`, 6 * 60 * 60_000, () =>
      fetchChapterPages(mangaId, chapterId),
    ),
  fetchFilters: () => cached("filters", 24 * 60 * 60_000, fetchFilters),
  explore: (filter: ExploreFilter) =>
    cached(`explore:${JSON.stringify(filter)}`, 10 * 60_000, () => explore(filter)),
  fetchAuthor: (slug: string, page: number, type: string | undefined, adult: boolean) =>
    cached(
      `author:${slug}:${page}:${type ?? ""}:${adult ? 1 : 0}`,
      10 * 60_000,
      () => fetchAuthor(slug, page, type, adult),
    ),
  proxy,
};
