const state = { all: [], selected: [], from: '', to: '', type: '', request: 0 };
const $ = (selector) => document.querySelector(selector);
const pl = new Intl.DateTimeFormat('pl-PL', { day: '2-digit', month: 'short', year: 'numeric' });
const monthPl = new Intl.DateTimeFormat('pl-PL', { month: 'short' });
const typeLabels = {
  running: 'Bieg', trail_running: 'Bieg przełajowy', treadmill_running: 'Bieżnia',
  track_running: 'Bieżnia lekkoatletyczna', indoor_running: 'Bieg w pomieszczeniu',
  street_running: 'Bieg uliczny', obstacle_run: 'Bieg z przeszkodami', ultra_run: 'Ultramaraton'
};

setup();

function setup() {
  const today = localDate(new Date());
  const first = today.slice(0, 8) + '01';
  setDates(first, today);
  document.querySelectorAll('[data-period]').forEach((button) => button.addEventListener('click', () => choosePeriod(button.dataset.period)));
  $('#apply-dates').addEventListener('click', () => {
    document.querySelectorAll('[data-period]').forEach((button) => button.classList.toggle('active', button.dataset.period === 'custom'));
    load($('#date-from').value, $('#date-to').value);
  });
  $('#month-select').value = today.slice(0, 7);
  $('#month-select').addEventListener('change', (event) => {
    if (!event.target.value) return;
    document.querySelectorAll('[data-period]').forEach((button) => button.classList.toggle('active', button.dataset.period === 'month'));
    const start = event.target.value + '-01';
    const end = parseDate(shiftMonths(start, 1));
    end.setDate(0);
    load(start, localDate(end) > today && today >= start ? today : localDate(end));
  });
  $('#type-filter').addEventListener('change', (event) => { state.type = event.target.value; render(); });
  $('.dialog-close').addEventListener('click', () => $('#detail-dialog').close());
  $('#detail-dialog').addEventListener('click', (event) => { if (event.target === $('#detail-dialog')) $('#detail-dialog').close(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/service-worker.js').catch(() => {});
  load(first, today);
}

function choosePeriod(period) {
  document.querySelectorAll('[data-period]').forEach((button) => button.classList.toggle('active', button.dataset.period === period));
  if (period === 'custom') { $('#date-from').focus(); return; }
  const end = new Date();
  let start;
  if (period === 'month') start = new Date(end.getFullYear(), end.getMonth(), 1);
  else { start = new Date(end); start.setDate(start.getDate() - Number(period) + 1); }
  setDates(localDate(start), localDate(end));
  load(localDate(start), localDate(end));
}

function setDates(from, to) { $('#date-from').value = from; $('#date-to').value = to; }

async function load(from, to) {
  if (!from || !to || from > to) return showError('Sprawdź wybrany zakres dat.');
  const request = ++state.request;
  state.from = from; state.to = to;
  setDates(from, to);
  const compareFrom = shiftMonths(to.slice(0, 7) + '-01', -5);
  setStatus('Pobieram treningi z Garmin Connect…', true);
  $('#dashboard').hidden = true;
  try {
    const response = await fetch(`/api/dashboard/activities?start=${from}&end=${to}&compareFrom=${compareFrom}`, { credentials: 'same-origin' });
    if (response.status === 401) { location.reload(); return; }
    const data = await response.json();
    if (request !== state.request) return;
    if (!response.ok) throw new Error(data.error || 'Nie udało się pobrać treningów.');
    state.all = data.activities || [];
    buildTypeFilter();
    setStatus('');
    $('#last-sync').textContent = `Pobrano z Garmin Connect · ${new Date().toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })}`;
    $('#dashboard').hidden = false;
    render();
  } catch (error) { if (request === state.request) showError(error.message); }
}

function buildTypeFilter() {
  const select = $('#type-filter');
  const previous = select.value;
  const types = [...new Set(state.all.filter(inSelectedRange).map((a) => a.type))].sort();
  select.innerHTML = '<option value="">Wszystkie biegi</option>' + types.map((type) => `<option value="${escapeHtml(type)}">${escapeHtml(typeLabels[type] || readableType(type))}</option>`).join('');
  if (types.includes(previous)) select.value = previous; else state.type = '';
}

function render() {
  state.selected = state.all.filter(inSelectedRange).filter((a) => !state.type || a.type === state.type);
  renderSummary();
  renderDistanceChart();
  renderPaceChart();
  renderMonthly();
  renderTable();
}

function renderSummary() {
  const distance = sum(state.selected, 'distance');
  const duration = sum(state.selected, 'duration');
  $('#sum-distance').textContent = km(distance).replace(' km', '');
  $('#sum-elevation').textContent = Math.round(sum(state.selected, 'elevationGain')).toLocaleString('pl-PL');
  $('#sum-duration').textContent = durationText(duration);
  $('#sum-pace').textContent = distance > 0 ? paceText(duration, distance) : '—';
  $('#activity-count').textContent = `${state.selected.length} ${plural(state.selected.length, 'trening', 'treningi', 'treningów')}`;
}

function renderDistanceChart() {
  const node = $('#distance-chart');
  if (!state.selected.length) { node.innerHTML = '<div class="empty">Brak biegów w wybranym okresie.</div>'; $('#distance-trend').textContent = ''; return; }
  const weeks = groupWeeks(state.selected);
  const values = weeks.map((week) => week.distance / 1000);
  const max = Math.max(...values, 1);
  const w = 560, h = 220, left = 40, bottom = 30, top = 14, chartH = h - bottom - top;
  const slot = (w - left) / weeks.length;
  const bars = weeks.map((week, i) => {
    const value = week.distance / 1000;
    const barH = value / max * chartH;
    const x = left + i * slot + slot * .17;
    return `<rect class="bar" x="${x}" y="${top + chartH - barH}" width="${Math.max(slot * .66, 2)}" height="${barH}" rx="5"><title>${week.label}: ${value.toFixed(1)} km</title></rect><text class="axis-label" x="${x + slot * .33}" y="${h - 8}" text-anchor="middle">${week.short}</text>`;
  }).join('');
  const grid = [0, .5, 1].map((p) => `<line class="grid-line" x1="${left}" x2="${w}" y1="${top + chartH * p}" y2="${top + chartH * p}"/><text class="axis-label" x="${left - 7}" y="${top + chartH * p + 4}" text-anchor="end">${(max * (1 - p)).toFixed(0)}</text>`).join('');
  node.innerHTML = `<svg viewBox="0 0 ${w} ${h}" aria-label="Kilometraż w podziale na tygodnie">${grid}${bars}</svg>`;
  const last = values.at(-1), prev = values.at(-2);
  $('#distance-trend').textContent = prev ? `${last >= prev ? '↑' : '↓'} ${Math.abs((last - prev) / prev * 100).toFixed(0)}% vs poprz. tydz.` : '';
}

function renderPaceChart() {
  const node = $('#pace-chart');
  const rows = state.selected.filter((a) => a.distance > 0 && a.duration > 0);
  if (!rows.length) { node.innerHTML = '<div class="empty">Brak danych o tempie.</div>'; return; }
  const paces = rows.map((a) => a.duration / (a.distance / 1000));
  const min = Math.min(...paces), max = Math.max(...paces);
  const w = 560, h = 220, left = 45, right = 14, top = 18, bottom = 30, range = Math.max(max - min, 20);
  const x = (i) => left + i * (w - left - right) / Math.max(rows.length - 1, 1);
  const y = (pace) => top + (pace - min) / range * (h - top - bottom);
  const points = paces.map((pace, i) => `${x(i)},${y(pace)}`).join(' ');
  const dots = paces.map((pace, i) => `<circle class="pace-dot" cx="${x(i)}" cy="${y(pace)}" r="4"><title>${dateShort(rows[i].date)} · ${paceText(rows[i].duration, rows[i].distance)}</title></circle>`).join('');
  const labels = rows.map((row, i) => i % Math.max(Math.ceil(rows.length / 6), 1) === 0 ? `<text class="axis-label" x="${x(i)}" y="${h - 7}" text-anchor="middle">${dateDay(row.date)}</text>` : '').join('');
  const grid = [0, .5, 1].map((p) => { const value = min + range * p; const yy = y(value); return `<line class="grid-line" x1="${left}" x2="${w-right}" y1="${yy}" y2="${yy}"/><text class="axis-label" x="${left-7}" y="${yy+4}" text-anchor="end">${paceClock(value)}</text>`; }).join('');
  node.innerHTML = `<svg viewBox="0 0 ${w} ${h}" aria-label="Tempo kolejnych treningów"><defs><linearGradient id="paceGradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#62c4b0" stop-opacity=".32"/><stop offset="1" stop-color="#62c4b0" stop-opacity="0"/></linearGradient></defs>${grid}<polygon class="pace-area" points="${left},${h-bottom} ${points} ${x(rows.length-1)},${h-bottom}"/><polyline class="pace-line" points="${points}"/>${dots}${labels}</svg>`;
}

function renderMonthly() {
  const endMonth = state.to.slice(0, 7) + '-01';
  const months = Array.from({ length: 6 }, (_, i) => shiftMonths(endMonth, i - 5));
  const rows = months.map((month) => ({
    month,
    distance: state.all.filter((a) => a.date.startsWith(month.slice(0, 7)) && (!state.type || a.type === state.type)).reduce((n, a) => n + a.distance, 0) / 1000,
  }));
  const max = Math.max(...rows.map((r) => r.distance), 1);
  $('#monthly-chart').innerHTML = rows.map((row) => {
    const height = row.distance ? Math.max(row.distance / max * 100, 3) : 0;
    const current = row.month === endMonth;
    const partial = current && shiftMonths(endMonth, 1) !== dayAfter(state.to);
    return `<div class="month-col${current ? ' current' : ''}"><span class="month-value">${row.distance.toFixed(0)} km</span><div class="month-bar-wrap"><svg class="month-bar" viewBox="0 0 48 100" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="${100-height}" width="48" height="${height}" rx="4"/></svg></div><span class="month-label">${monthPl.format(parseDate(row.month))}${partial ? '*' : ''}</span></div>`;
  }).join('');
  $('#monthly-note').textContent = shiftMonths(endMonth, 1) !== dayAfter(state.to) ? `* Ostatni miesiąc do ${dateShort(state.to)}.` : '';
}

function renderTable() {
  const body = $('#activities-body');
  if (!state.selected.length) { body.innerHTML = '<tr><td colspan="7"><div class="empty">W tym okresie nie ma biegów pasujących do filtra.</div></td></tr>'; return; }
  body.innerHTML = [...state.selected].reverse().map((a) => `<tr><td><span class="activity-title">${escapeHtml(a.name)}</span><span class="activity-meta">${dateLong(a.date)}${a.location ? ' · ' + escapeHtml(a.location) : ''} · ${escapeHtml(typeLabels[a.type] || readableType(a.type))}</span></td><td>${km(a.distance)}</td><td>${durationText(a.duration)}</td><td>${paceText(a.duration, a.distance)}</td><td>${Math.round(a.elevationGain)}</td><td>${a.averageHR ? Math.round(a.averageHR) + ' bpm' : '—'}</td><td><button class="detail-button" data-id="${a.id}">Szczegóły</button></td></tr>`).join('');
  body.querySelectorAll('[data-id]').forEach((button) => button.addEventListener('click', () => openDetail(button.dataset.id)));
}

async function openDetail(id) {
  const dialog = $('#detail-dialog');
  $('#detail-content').innerHTML = '<div class="empty">Pobieram szczegóły…</div>';
  dialog.showModal();
  try {
    const response = await fetch(`/api/dashboard/activity?id=${id}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    const a = data.activity;
    const items = [
      ['Dystans', km(a.distance)], ['Czas aktywności', durationText(a.duration)], ['Średnie tempo', paceText(a.duration, a.distance)],
      ['Przewyższenie', `${Math.round(a.elevationGain || 0)} m`], ['Średnie tętno', a.averageHR ? `${Math.round(a.averageHR)} bpm` : '—'], ['Maks. tętno', a.maxHR ? `${Math.round(a.maxHR)} bpm` : '—'],
      ['Kalorie', a.calories ? `${Math.round(a.calories)} kcal` : '—'], ['Kadencja', a.cadence ? `${Math.round(a.cadence)} kroków/min` : '—'], ['Efekt aerobowy', a.trainingEffect != null ? Number(a.trainingEffect).toFixed(1) : '—']
    ];
    $('#detail-content').innerHTML = `<div class="detail-head"><p class="eyebrow">${escapeHtml(typeLabels[a.type] || readableType(a.type))}</p><h2>${escapeHtml(a.name)}</h2><p>${dateLong(a.date)}${a.location ? ' · ' + escapeHtml(a.location) : ''}</p></div><div class="detail-grid">${items.map(([label, value]) => `<div class="detail-item"><span>${label}</span><strong>${value}</strong></div>`).join('')}</div><a class="garmin-link" href="https://connect.garmin.com/modern/activity/${a.id}" target="_blank" rel="noreferrer">Otwórz pełny trening w Garmin Connect ↗</a>`;
  } catch (error) { $('#detail-content').innerHTML = `<div class="empty">${escapeHtml(error.message || 'Nie udało się pobrać szczegółów.')}</div>`; }
}

function groupWeeks(rows) {
  const groups = new Map();
  rows.forEach((a) => {
    const d = parseDate(a.date.slice(0,10));
    const day = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - day);
    const key = localDate(d);
    const group = groups.get(key) || { key, distance: 0 };
    group.distance += a.distance;
    groups.set(key, group);
  });
  return [...groups.values()].sort((a,b) => a.key.localeCompare(b.key)).map((g) => ({ ...g, label: `Tydzień od ${dateShort(g.key)}`, short: dateDay(g.key) }));
}

function inSelectedRange(a) { const d = a.date.slice(0, 10); return d >= state.from && d <= state.to; }
function sum(rows, key) { return rows.reduce((total, row) => total + (Number(row[key]) || 0), 0); }
function km(meters) { return `${(meters / 1000).toLocaleString('pl-PL', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`; }
function durationText(seconds) { const total = Math.round(seconds); const h = Math.floor(total / 3600); const m = Math.floor(total % 3600 / 60); return `${h ? h + ':' + String(m).padStart(2,'0') : m}:${String(total % 60).padStart(2,'0')}`; }
function paceText(seconds, meters) { return meters > 0 ? `${paceClock(seconds / (meters / 1000))} /km` : '—'; }
function paceClock(seconds) { const s = Math.max(0, Math.round(seconds)); return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`; }
function parseDate(value) { const [y,m,d] = value.slice(0,10).split('-').map(Number); return new Date(y, m-1, d); }
function localDate(date) { return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`; }
function shiftMonths(value, amount) { const d = parseDate(value); d.setMonth(d.getMonth() + amount); return localDate(d); }
function dayAfter(value) { const d = parseDate(value); d.setDate(d.getDate() + 1); return localDate(d); }
function dateLong(value) { return pl.format(parseDate(value)); }
function dateShort(value) { return new Intl.DateTimeFormat('pl-PL', { day:'numeric', month:'short' }).format(parseDate(value)); }
function dateDay(value) { return new Intl.DateTimeFormat('pl-PL', { day:'numeric', month:'numeric' }).format(parseDate(value)); }
function readableType(type) { return type.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase()); }
function plural(n, one, few, many) { return n === 1 ? one : (n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14) ? few : many); }
function setStatus(message, loading = false) { const node = $('#status'); node.textContent = message; node.className = `status${loading ? ' loading' : ''}`; }
function showError(message) { setStatus(message); $('#status').classList.add('error'); }
function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' })[char]); }
