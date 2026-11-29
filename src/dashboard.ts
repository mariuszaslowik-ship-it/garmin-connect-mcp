import { ConfigError, loadGarminConfig, processEnv } from './config.js';
import { createToolContext } from './mcp-server.js';
import { secretsEqual } from './oauth/tokens.js';

const COOKIE_NAME = '__Host-garmin_dashboard';
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const MIN_SECRET_LENGTH = 24;

type Env = Record<string, string | undefined>;

export interface DashboardHandlerOptions {
  env?: Env;
  fetch?: typeof fetch;
  now?: () => number;
}

interface ActivitySummary {
  id: number;
  name: string;
  date: string;
  type: string;
  location: string | null;
  distance: number;
  duration: number;
  elevationGain: number;
  averageHR: number | null;
  maxHR: number | null;
  calories: number | null;
  cadence: number | null;
  trainingEffect: number | null;
}

/** Private, read-only dashboard served alongside the MCP endpoint. */
export function createDashboardHandler(options: DashboardHandlerOptions = {}): (request: Request) => Promise<Response> {
  const env = options.env ?? processEnv();
  const now = options.now ?? Date.now;
  let context: ReturnType<typeof createToolContext> | undefined;

  return async (request) => {
    const secret = (env.DASHBOARD_PASSWORD ?? env.MCP_OAUTH_CLIENT_SECRET)?.trim();
    if (!secret || secret.length < MIN_SECRET_LENGTH) {
      return json({ error: 'Panel nie jest skonfigurowany: brakuje bezpiecznego hasła serwera.' }, 500);
    }

    const url = new URL(request.url);
    const route = url.searchParams.get('__route') || url.pathname;

    if (request.method === 'POST') {
      const origin = request.headers.get('origin');
      const site = request.headers.get('sec-fetch-site');
      // A navigation form may send an opaque Origin under a restrictive referrer policy.
      if (site === 'cross-site' || site === 'same-site' || (origin && origin !== 'null' && origin !== url.origin)) {
        return json({ error: 'Otwórz panel i spróbuj ponownie.' }, 403);
      }
    }

    if (route === '/app/login' && request.method === 'POST') {
      let form: FormData;
      try {
        form = await request.formData();
      } catch {
        return json({ error: 'Nieprawidłowy formularz logowania.' }, 400);
      }
      const password = String(form.get('password') ?? '');
      if (!(await secretsEqual(password, secret))) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        return html(loginPage('Hasło jest nieprawidłowe.'), 401, { 'cache-control': 'no-store' });
      }
      const session = await createSession(secret, now());
      return redirect('/app', `${COOKIE_NAME}=${session}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`);
    }

    const authorized = await hasValidSession(request, secret, now());
    if (route === '/app/logout' && request.method === 'POST') {
      return redirect('/app', `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
    }
    if (!authorized) {
      if (route.startsWith('/api/dashboard')) return json({ error: 'Sesja wygasła. Zaloguj się ponownie.' }, 401);
      return html(loginPage(), 200, { 'cache-control': 'no-store' });
    }

    if (route === '/app' || route === '/app/') {
      return html(dashboardPage(), 200, securityHeaders());
    }

    try {
      context ??= createToolContext(loadGarminConfig(env), { fetch: options.fetch });
      if (route === '/api/dashboard/activities' && request.method === 'GET') {
        const start = optionalDate(url.searchParams.get('start'));
        const end = optionalDate(url.searchParams.get('end'));
        const rawCompareFrom = url.searchParams.get('compareFrom');
        const compareFrom = rawCompareFrom === null ? start : optionalDate(rawCompareFrom);
        if (!start || !end || !compareFrom || compareFrom > end || start > end) {
          return json({ error: 'Nieprawidłowy zakres dat.' }, 400);
        }
        const activities = await searchActivities(context.client, compareFrom < start ? compareFrom : start, end);
        return json({ activities }, 200, { 'cache-control': 'private, no-store' });
      }

      if (route === '/api/dashboard/activity' && request.method === 'GET') {
        const id = url.searchParams.get('id');
        if (!id || !/^\d+$/.test(id)) return json({ error: 'Nieprawidłowy identyfikator treningu.' }, 400);
        const result = await context.client.getJson(`/activity-service/activity/${encodeURIComponent(id)}`);
        if (result.noData) return json({ error: 'Nie znaleziono treningu.' }, 404);
        return json({ activity: normalizeDetail(result.data) }, 200, { 'cache-control': 'private, no-store' });
      }
    } catch (error) {
      const message = error instanceof ConfigError ? error.message : 'Nie udało się pobrać danych z Garmin Connect.';
      return json({ error: message }, 502, { 'cache-control': 'private, no-store' });
    }

    return json({ error: 'Nie znaleziono strony.' }, 404);
  };
}

async function searchActivities(client: ReturnType<typeof createToolContext>['client'], start: string, end: string): Promise<ActivitySummary[]> {
  const all = new Map<number, ActivitySummary>();
  const pageSize = 99;
  for (let offset = 0; offset < 5000; offset += pageSize) {
    const result = await client.getJson('/activitylist-service/activities/search/activities', {
      start: offset,
      limit: pageSize,
      startDate: start,
      endDate: end,
      activityType: 'running',
      excludeChildren: true,
      sortBy: 'startLocal',
      sortOrder: 'asc',
    });
    if (result.noData) return [...all.values()];
    if (!Array.isArray(result.data)) throw new Error('Unexpected Garmin activity list');
    const rows = result.data;
    for (const row of rows) {
      const normalized = normalizeSummary(row);
      if (normalized) all.set(normalized.id, normalized);
    }
    if (rows.length < pageSize) return [...all.values()];
  }
  throw new Error('Garmin activity list exceeds request limit');
}

function normalizeSummary(value: unknown): ActivitySummary | undefined {
  const row = asRecord(value);
  const id = number(row.activityId);
  const date = string(row.startTimeLocal);
  if (id === null || !date) return undefined;
  return {
    id,
    name: string(row.activityName) || 'Bieg',
    date,
    type: string(asRecord(row.activityType).typeKey) || 'running',
    location: string(row.locationName) || null,
    distance: number(row.distance) ?? 0,
    duration: number(row.duration) ?? 0,
    elevationGain: number(row.elevationGain) ?? 0,
    averageHR: number(row.averageHR),
    maxHR: number(row.maxHR),
    calories: number(row.calories),
    cadence: number(row.averageRunningCadenceInStepsPerMinute),
    trainingEffect: number(row.aerobicTrainingEffect),
  };
}

function normalizeDetail(value: unknown): Record<string, unknown> {
  const row = asRecord(value);
  const summary = asRecord(row.summaryDTO ?? row.summary ?? row);
  const activity = normalizeSummary({
    ...summary,
    ...row,
    activityType: row.activityTypeDTO ?? row.activityType,
    averageRunningCadenceInStepsPerMinute: summary.averageRunCadence ?? summary.averageRunningCadenceInStepsPerMinute,
    aerobicTrainingEffect: summary.trainingEffect ?? summary.aerobicTrainingEffect,
  });
  if (!activity) throw new Error('Unexpected Garmin activity detail');
  return {
    ...activity,
    elapsedDuration: number(summary.elapsedDuration),
    movingDuration: number(summary.movingDuration),
    elevationLoss: number(summary.elevationLoss),
    maxSpeed: number(summary.maxSpeed),
    maxTemperature: number(summary.maxTemperature),
    minTemperature: number(summary.minTemperature),
    anaerobicTrainingEffect: number(summary.anaerobicTrainingEffect),
  };
}

function optionalDate(value: string | null): string | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

async function createSession(secret: string, nowMs: number): Promise<string> {
  const payload = encodeBase64Url(JSON.stringify({ exp: Math.floor(nowMs / 1000) + SESSION_SECONDS }));
  return `${payload}.${await sign(payload, secret)}`;
}

async function hasValidSession(request: Request, secret: string, nowMs: number): Promise<boolean> {
  const cookies = request.headers.get('cookie') ?? '';
  const value = cookies.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1);
  if (!value) return false;
  const [payload, signature] = value.split('.');
  if (!payload || !signature || !(await secretsEqual(signature, await sign(payload, secret)))) return false;
  try {
    const decoded = JSON.parse(decodeBase64Url(payload)) as { exp?: number };
    return typeof decoded.exp === 'number' && decoded.exp > Math.floor(nowMs / 1000);
  } catch {
    return false;
  }
}

async function sign(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return encodeBytesBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`garmin-dashboard:${payload}`))));
}

function encodeBase64Url(value: string): string {
  return encodeBytesBase64Url(new TextEncoder().encode(value));
}

function encodeBytesBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

function redirect(location: string, cookie: string): Response {
  return new Response(null, { status: 303, headers: { location, 'set-cookie': cookie, 'cache-control': 'no-store' } });
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...securityHeaders(), ...headers } });
}

function html(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...securityHeaders(), ...headers } });
}

function securityHeaders(): Record<string, string> {
  return {
    'cache-control': 'private, no-store',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'permissions-policy': 'geolocation=(), camera=(), microphone=()',
  };
}

function loginPage(error = ''): string {
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex,nofollow"><title>Moje treningi — logowanie</title><link rel="icon" href="/icon.svg"><link rel="stylesheet" href="/dashboard.css"></head><body class="login-body"><main class="login-card"><img src="/icon.svg" alt="" width="64" height="64"><p class="eyebrow">PRYWATNY PANEL GARMIN</p><h1>Moje treningi</h1><p class="login-copy">Zaloguj się hasłem ustawionym dla Twojego prywatnego połączenia Garmin.</p>${error ? `<p class="login-error" role="alert">${error}</p>` : ''}<form method="post" action="/app/login"><label for="password">Hasło</label><input id="password" name="password" type="password" autocomplete="current-password" required autofocus><button type="submit">Otwórz panel</button></form><p class="privacy-note">Dane treningowe są pobierane bezpośrednio z Garmin Connect i nie są zapisywane w przeglądarce.</p></main></body></html>`;
}

function dashboardPage(): string {
  return `<!doctype html><html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#0c6b5d"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="apple-mobile-web-app-title" content="Treningi"><meta name="robots" content="noindex,nofollow"><title>Moje treningi</title><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/app-icon-192.png"><link rel="icon" href="/icon.svg"><link rel="stylesheet" href="/dashboard.css"></head><body><div id="app" class="app-shell"><header class="topbar"><div class="brand"><img src="/icon.svg" alt="" width="42" height="42"><div><p class="eyebrow">GARMIN CONNECT</p><h1>Moje treningi</h1></div></div><form method="post" action="/app/logout"><button class="logout" type="submit" aria-label="Wyloguj">Wyloguj</button></form></header><main><section class="controls card"><div class="period-tabs" role="group" aria-label="Wybierz okres"><button data-period="month" class="active">Miesiąc</button><button data-period="30">30 dni</button><button data-period="90">90 dni</button><button data-period="custom">Zakres dat</button></div><div class="date-controls"><label>Od<input id="date-from" type="date"></label><span>—</span><label>Do<input id="date-to" type="date"></label><button id="apply-dates">Pokaż</button></div><div class="filter-row"><label for="month-select">Miesiąc</label><input id="month-select" type="month"><label for="type-filter">Rodzaj biegu</label><select id="type-filter"><option value="">Wszystkie biegi</option></select><span id="last-sync" class="last-sync"></span></div></section><div id="status" class="status" aria-live="polite"></div><section id="dashboard" hidden><div class="summary-grid"><article class="metric card"><span>Dystans</span><strong id="sum-distance">—</strong><small>kilometry</small></article><article class="metric card"><span>Przewyższenie</span><strong id="sum-elevation">—</strong><small>metry w górę</small></article><article class="metric card"><span>Czas aktywności</span><strong id="sum-duration">—</strong><small>godz.:min:s lub min:s</small></article><article class="metric card accent"><span>Średnie tempo</span><strong id="sum-pace">—</strong><small>min/km · ważone dystansem</small></article></div><div class="chart-grid"><article class="card chart-card"><div class="card-heading"><div><p class="eyebrow">OBJĘTOŚĆ</p><h2>Kilometraż tygodniami</h2></div><span id="distance-trend" class="trend"></span></div><div id="distance-chart" class="chart" role="img"></div></article><article class="card chart-card"><div class="card-heading"><div><p class="eyebrow">TEMPO</p><h2>Tempo treningów</h2></div><span class="legend"><i></i> min/km</span></div><div id="pace-chart" class="chart" role="img"></div></article></div><article class="card monthly-card"><div class="card-heading"><div><p class="eyebrow">PERSPEKTYWA</p><h2>Porównanie miesięcy</h2></div><span>ostatnie 6 miesięcy</span></div><div id="monthly-chart" class="monthly-chart"></div><p id="monthly-note" class="monthly-note"></p></article><article class="card table-card"><div class="card-heading"><div><p class="eyebrow">HISTORIA</p><h2>Treningi w okresie</h2></div><span id="activity-count"></span></div><div class="table-wrap"><table><thead><tr><th>Data i trening</th><th>Dystans</th><th>Czas</th><th>Tempo</th><th>↑ m</th><th>Śr. tętno</th><th></th></tr></thead><tbody id="activities-body"></tbody></table></div></article></section></main></div><dialog id="detail-dialog"><button class="dialog-close" aria-label="Zamknij">×</button><div id="detail-content"></div></dialog><script src="/dashboard.js" type="module"></script></body></html>`;
}
