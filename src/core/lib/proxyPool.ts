import { ProxyAgent, fetch as undiciFetch } from "undici";
import { Logger } from "../logger";
import { env } from "../runtime";

/**
 * Pool autosuficiente de proxies HTTP para Atsu.
 *
 * atsu.moe / cdn.atsu.moe bloquean las IP de datacenter (Render, CF Workers).
 * Los proxies públicos gratuitos reenvían desde otra IP, pero mueren en minutos,
 * así que este módulo:
 *  1. cosecha listas públicas de proxies (y una lista semilla en el repo),
 *  2. valida cientos en paralelo contra un endpoint ligero de Atsu,
 *  3. usa solo los que responden 200 con JSON, rotando y enfriando los que fallan,
 *  4. vuelve a cosechar/validar en segundo plano periódicamente.
 *
 * Si ATSU_USE_PROXY no está activado, todo va por fetch directo (red residencial
 * o desarrollo local).
 */

type ProxyInit = RequestInit & { timeoutMs?: number };

type Entry = {
  proxy: string;
  agent: ProxyAgent;
  fails: number;
  cooldownUntil: number;
  okCount: number;
  /** Latencia EWMA en ms (para preferir proxies rápidos). */
  latency: number;
};

const ENABLED =
  env.ATSU_USE_PROXY === "true" ||
  env.PROXY_AUTO === "true" ||
  Boolean(env.ATSU_PROXIES);

/** Indica si el pool de proxies está activo (para omitir fallbacks inútiles). */
export const PROXY_ENABLED = ENABLED;

const SEED_LIST_URL =
  env.PROXY_LIST_URL ||
  "https://raw.githubusercontent.com/Eduard38655/mangavexa/main/proxies.txt";

const HARVEST_SOURCES = [
  SEED_LIST_URL,
  "https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&country=all&ssl=all&anonymity=all",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt",
  "https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/http.txt",
];

const VALIDATE_URL =
  "https://atsu.moe/api/home2/popular?offset=0&limit=1&types=Manga%2CManhwa%2CManhua%2COEL&adult=1";
const VALIDATE_HEADERS = {
  Accept: "application/json",
  Referer: "https://atsu.moe/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
};

const MAX_POOL = 40;
const VALIDATE_CANDIDATES = 600;
const VALIDATE_CONCURRENCY = 150;
const VALIDATE_TIMEOUT_MS = 6_500;
const REFRESH_MS = 8 * 60_000;
const MAX_ATTEMPTS = 5;
const TOTAL_DEADLINE_MS = 17_000;
const WAIT_FOR_PROXY_MS = 14_000;

const seedProxies = parseList(env.ATSU_PROXIES ?? "");

let entries = new Map<string, Entry>();
let cursor = 0;
let harvestPromise: Promise<void> | null = null;
let lastHarvest = 0;
let started = false;

function parseList(raw: string): string[] {
  const out: string[] = [];
  for (const piece of raw.split(/[\s,;]+/)) {
    const item = piece.trim();
    if (!item) continue;
    if (/^https?:\/\//i.test(item)) out.push(item.replace(/\/+$/, ""));
    else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}$/.test(item)) out.push(`http://${item}`);
  }
  return [...new Set(out)];
}

function shuffle<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function createAgent(proxy: string) {
  return new ProxyAgent({
    uri: proxy,
    connectTimeout: 4_000,
    headersTimeout: 7_000,
    bodyTimeout: 12_000,
  });
}

async function harvestCandidates(): Promise<string[]> {
  const found = new Set<string>(seedProxies);
  await Promise.allSettled(
    HARVEST_SOURCES.map(async (source) => {
      try {
        const res = await fetch(source, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) return;
        const text = await res.text();
        for (const proxy of parseList(text)) found.add(proxy);
      } catch {
        /* una fuente caída no detiene la cosecha */
      }
    }),
  );
  return shuffle([...found]);
}

async function validateOne(proxy: string): Promise<Entry | null> {
  const agent = createAgent(proxy);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VALIDATE_TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await undiciFetch(VALIDATE_URL, {
      dispatcher: agent,
      headers: VALIDATE_HEADERS,
      signal: controller.signal,
    });
    const text = await res.text().catch(() => "");
    if (res.status === 200 && text.includes('"items"')) {
      clearTimeout(timer);
      return {
        proxy,
        agent,
        fails: 0,
        cooldownUntil: 0,
        okCount: 1,
        latency: Date.now() - started,
      };
    }
  } catch {
    /* proxy inválido */
  }
  clearTimeout(timer);
  await agent.close().catch(() => {});
  return null;
}

async function runHarvest(): Promise<void> {
  if (harvestPromise) return harvestPromise;
  harvestPromise = (async () => {
    try {
      pruneEntries();
      const candidates = (await harvestCandidates()).slice(0, VALIDATE_CANDIDATES);
      let index = 0;
      let added = 0;
      const workers = Array.from({ length: VALIDATE_CONCURRENCY }, async () => {
        while (index < candidates.length && entries.size < MAX_POOL) {
          const proxy = candidates[index++];
          if (entries.has(proxy)) continue;
          const good = await validateOne(proxy);
          if (good) {
            entries.set(proxy, good);
            added++;
          }
        }
      });
      await Promise.all(workers);
      lastHarvest = Date.now();
      Logger.info(`[ProxyPool] cosecha: ${entries.size} proxies validados (${added} nuevos)`);
    } catch (err) {
      Logger.warn(`[ProxyPool] error en cosecha: ${(err as Error).message}`);
    } finally {
      harvestPromise = null;
    }
  })();
  return harvestPromise;
}

function ensureStarted() {
  if (!ENABLED || started) return;
  started = true;
  void runHarvest();
  // Re-cosecha periódica en segundo plano.
  setInterval(() => {
    if (Date.now() - lastHarvest > REFRESH_MS && !harvestPromise) void runHarvest();
  }, 60_000).unref?.();
}

/** Elimina proxies muertos para dejar sitio a los nuevos validados. */
function pruneEntries() {
  for (const [proxy, entry] of entries) {
    if (entry.fails >= 3) {
      entries.delete(proxy);
      void entry.agent.close().catch(() => {});
    }
  }
  // Si aún así se supera el máximo, fuera los de peor historial.
  if (entries.size > MAX_POOL) {
    const sorted = [...entries.entries()].sort((a, b) => a[1].okCount - b[1].okCount || b[1].fails - a[1].fails);
    for (const [proxy, entry] of sorted.slice(0, entries.size - MAX_POOL)) {
      entries.delete(proxy);
      void entry.agent.close().catch(() => {});
    }
  }
}

/** Calienta el pool (para el ping del cron) sin bloquear la respuesta. */
export function warmPool() {
  if (!ENABLED) return;
  ensureStarted();
  pruneEntries();
  if (!harvestPromise && (entries.size === 0 || Date.now() - lastHarvest > REFRESH_MS)) {
    void runHarvest();
  }
}

async function waitForProxy(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const entry of entries.values()) {
      if (entry.cooldownUntil <= Date.now()) return true;
    }
    if (!harvestPromise && entries.size === 0 && Date.now() - lastHarvest > REFRESH_MS) {
      void runHarvest();
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return entries.size > 0;
}

function pick(): Entry | null {
  const all = [...entries.values()];
  if (!all.length) return null;
  const now = Date.now();
  const ready = all.filter((entry) => entry.cooldownUntil <= now);
  const pool = ready.length ? ready : all;
  // Entre los disponibles, reparte carga sobre los 6 más rápidos medidos.
  const fastest = [...pool]
    .sort((a, b) => a.latency - b.latency)
    .slice(0, Math.min(6, pool.length));
  const entry = fastest[cursor % fastest.length];
  cursor += 1;
  return entry ?? null;
}

function report(entry: Entry | null, ok: boolean, status?: number) {
  if (!entry) return;
  if (ok) {
    entry.fails = 0;
    entry.cooldownUntil = 0;
    entry.okCount += 1;
    return;
  }
  entry.fails += 1;
  const base = status === 403 || status === 429 ? 120_000 : 15_000;
  entry.cooldownUntil = Date.now() + Math.min(base * entry.fails, 8 * 60_000);
  // Si el pool queda corto, re-cosecha en segundo plano.
  const available = [...entries.values()].filter((e) => e.cooldownUntil <= Date.now()).length;
  if ((available < 4 || entries.size === 0) && !harvestPromise) {
    void runHarvest();
  }
}

function isAtsuHost(url: string): boolean {
  try {
    return /(^|\.)atsu\.moe$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Forzar una cosecha completa (útil para diagnóstico/arranque). */
export async function harvestNow(): Promise<void> {
  ensureStarted();
  await runHarvest();
}

export function poolStats(): { size: number; available: number; proxies: string[] } {
  const now = Date.now();
  const all = [...entries.values()];
  return {
    size: all.length,
    available: all.filter((e) => e.cooldownUntil <= now).length,
    proxies: all.map((e) => e.proxy),
  };
}

/**
 * Fetch con proxies rotativos para Atsu. Reintenta con otro proxy ante bloqueos
 * o errores de red. Si el pool está desactivado/vacío, usa fetch directo.
 */
export async function proxiedFetch(input: string | URL, init: ProxyInit = {}): Promise<Response> {
  const url = typeof input === "string" ? input : input.toString();

  if (!ENABLED || !isAtsuHost(url)) {
    return fetch(url, init as RequestInit);
  }

  ensureStarted();
  await waitForProxy(WAIT_FOR_PROXY_MS);

  const { timeoutMs = 9_000, signal: externalSignal, headers, ...rest } = init;
  const startedAt = Date.now();
  let lastError: unknown = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const remaining = TOTAL_DEADLINE_MS - (Date.now() - startedAt);
    if (remaining <= 400) break;
    const attemptTimeout = Math.min(timeoutMs, remaining);
    const entry = pick();
    if (!entry) break;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeout);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const attemptStarted = Date.now();
    try {
      const res = await undiciFetch(url, {
        ...rest,
        headers,
        dispatcher: entry.agent,
        signal: controller.signal,
      });
      clearTimeout(timer);
      externalSignal?.removeEventListener?.("abort", onExternalAbort);

      if (res.status === 403 || res.status === 429 || res.status >= 500) {
        report(entry, false, res.status);
        res.body?.cancel?.().catch(() => {});
        lastError = new Error(`Proxy ${entry.proxy} -> HTTP ${res.status}`);
        continue;
      }

      const ms = Date.now() - attemptStarted;
      entry.latency = entry.latency ? entry.latency * 0.7 + ms * 0.3 : ms;
      report(entry, true);
      return res as unknown as Response;
    } catch (err) {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.("abort", onExternalAbort);
      report(entry, false);
      lastError = err;
    }
  }

  Logger.warn(
    `[ProxyPool] sin proxy útil para ${new URL(url).pathname}: ${
      (lastError as Error)?.message ?? lastError
    }; fallback directo`,
  );
  return fetch(url, init as RequestInit);
}
