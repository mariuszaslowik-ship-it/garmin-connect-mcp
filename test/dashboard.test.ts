import { describe, expect, it } from 'vitest';
import { createDashboardHandler } from '../src/dashboard.js';
import { json, mockGarmin } from './helpers.js';

const SECRET = 'dashboard-secret-that-is-long-enough';
const ENV = {
  MCP_OAUTH_CLIENT_SECRET: SECRET,
  GARMIN_API_KEY: 'garmin-api-key',
  GARMIN_API_BASE_URL: 'https://garmin.test',
};

describe('private dashboard', () => {
  it('shows the sign-in page without exposing data', async () => {
    const response = await createDashboardHandler({ env: ENV })(new Request('https://app.test/app'));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Moje treningi');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('rejects a wrong password and creates a secure session for the right one', async () => {
    const handle = createDashboardHandler({ env: ENV, now: () => 1_800_000_000_000 });
    const wrong = await handle(loginRequest('wrong-password'));
    expect(wrong.status).toBe(401);

    const right = await handle(loginRequest(SECRET));
    expect(right.status).toBe(303);
    const cookie = right.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Strict');

    const page = await handle(new Request('https://app.test/app', { headers: { cookie: cookie.split(';')[0]! } }));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Kilometraż tygodniami');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'");
  });

  it('accepts same-origin browser forms even if Origin is opaque and rejects cross-site forms', async () => {
    const handle = createDashboardHandler({ env: ENV });
    const sameOrigin = await handle(loginRequest(SECRET, 'same-origin'));
    expect(sameOrigin.status).toBe(303);
    const crossSite = await handle(loginRequest(SECRET, 'cross-site'));
    expect(crossSite.status).toBe(403);
  });

  it('keeps the data API private and returns normalized real Garmin fields', async () => {
    const garmin = mockGarmin((call) => {
      expect(call.url).toContain('activityType=running');
      return json([{
        activityId: 12345,
        activityName: 'Bieg testowy',
        startTimeLocal: '2026-11-29 08:00:00',
        activityType: { typeKey: 'running' },
        distance: 5000,
        duration: 1575,
        elevationGain: 22,
        averageHR: 130,
        maxHR: 155,
        locationName: 'Miasto testowe',
      }]);
    });
    const handle = createDashboardHandler({ env: ENV, fetch: garmin.fetch, now: () => 1_800_000_000_000 });
    const denied = await handle(new Request('https://app.test/api/dashboard/activities?start=2026-11-01&end=2026-11-30'));
    expect(denied.status).toBe(401);

    const login = await handle(loginRequest(SECRET));
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const response = await handle(new Request('https://app.test/api/dashboard/activities?start=2026-11-01&end=2026-11-30', { headers: { cookie } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ activities: [{
      id: 12345,
      name: 'Bieg testowy',
      date: '2026-11-29 08:00:00',
      type: 'running',
      location: 'Miasto testowe',
      distance: 5000,
      duration: 1575,
      elevationGain: 22,
      averageHR: 130,
      maxHR: 155,
      calories: null,
      cadence: null,
      trainingEffect: null,
    }] });
  });
});

function loginRequest(password: string, site?: string): Request {
  const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
  if (site) {
    headers.set('origin', 'null');
    headers.set('sec-fetch-site', site);
  }
  return new Request('https://app.test/app/login', {
    method: 'POST',
    headers,
    body: new URLSearchParams({ password }),
  });
}
