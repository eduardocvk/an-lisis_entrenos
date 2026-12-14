// Runs only in Node/GitHub Actions. Never import this module from the frontend.
import { createClient } from '@supabase/supabase-js';
import { unzipSync, gzipSync, strToU8 } from 'fflate';
import { parseFit, UnsupportedActivity } from '../src/import.js';
import { readGarminToken, readGarminJson } from './garmin-response.js';
import { healthMetrics } from './garmin-health.js';

const required = ['GARMIN_PERSONAL_API_KEY', 'SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_USER_ID'];
for (const key of required)
  if (!process.env[key]) throw new Error(`Falta el secreto ${key}. Consulta README.md.`);
const userId = process.env.SUPABASE_USER_ID;
if (!/^[0-9a-f-]{36}$/i.test(userId))
  throw new Error('SUPABASE_USER_ID debe ser el UUID del usuario de Auth.');
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const base = 'https://personal.connectapi.garmin.com';
const check = (r) => {
  if (r.error) throw new Error(`Supabase: ${r.error.code || r.error.statusCode || 'operación rechazada'}`);
  return r.data;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function request(path, options = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(base + path, { ...options, signal: AbortSignal.timeout(60000) });
    if (response.ok) return response;
    if ((response.status === 429 || response.status >= 500) && attempt < 3) {
      const retryAfter = Number(response.headers.get('retry-after'));
      const delay =
        response.status === 429
          ? Math.min(600, Math.max(60, retryAfter || 60 * 2 ** attempt)) * 1000
          : 2000 * 2 ** attempt;
      await sleep(delay);
      continue;
    }
    // Actions logs are public: report the service, never activity IDs or dates.
    const service = path.split('/').filter(Boolean)[0];
    throw new Error(`Garmin HTTP ${response.status} en ${service}.`);
  }
}
let imported = 0;
const issues = [];
let skipped = 0;
try {
  // Validate target identity before writing any personal data.
  const target = check(await supabase.auth.admin.getUserById(userId));
  if (target.user.id !== userId) throw new Error('No se pudo verificar el usuario de destino.');
  const token = await readGarminToken(
    await request('/personalapitoken-service/personal-api/personal-api-key/token', {
      method: 'POST',
      headers: { Authorization: `ApiKey ${process.env.GARMIN_PERSONAL_API_KEY}` },
    }),
  );
  const headers = { Authorization: `Bearer ${token}` };
  const json = async (path) => readGarminJson(await request(path, { headers }));
  const known = new Map();
  let offset = 0;
  while (true) {
    const rows = check(
      await supabase
        .from('activities')
        .select('id,summary')
        .eq('user_id', userId)
        .order('id')
        .range(offset, offset + 499),
    );
    rows.forEach((r) => known.set(String(r.summary.garminId || ''), r));
    if (rows.length < 500) break;
    offset += 500;
  }
  const backfill = process.env.HISTORY_BACKFILL === 'true';
  const full = backfill || process.env.FULL_HISTORY === 'true' || known.size === 0;
  const startDate =
    process.env.START_DATE || (full ? '' : new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10));
  if (startDate && !/^\d{4}-\d{2}-\d{2}$/.test(startDate))
    throw new Error('START_DATE debe tener formato YYYY-MM-DD.');
  const limit = Math.min(500, Math.max(1, Number(process.env.MAX_ACTIVITIES) || 100));
  let start = 0,
    reachedLimit = false;
  while (!reachedLimit) {
    const params = new URLSearchParams({ start: String(start), limit: '50', activityType: 'running' });
    if (startDate) params.set('startDate', startDate);
    const batch = await json(`/activitylist-service/activities/search/activities?${params}`);
    if (!Array.isArray(batch)) throw new Error('Formato inesperado en el listado de Garmin.');
    for (const item of batch) {
      const garminId = String(item.activityId);
      if (!/^\d+$/.test(garminId)) throw new Error('Identificador de actividad de Garmin inválido.');
      if (known.has(garminId)) continue;
      if (imported >= limit) {
        reachedLimit = true;
        break;
      }
      try {
        const zip = new Uint8Array(
          await (await request(`/download-service/files/activity/${garminId}`, { headers })).arrayBuffer(),
        );
        let size = 0;
        const files = unzipSync(zip, {
          filter: (f) => {
            size += f.originalSize;
            if (size > 200 * 1024 * 1024) throw new Error('Original demasiado grande.');
            return /\.fit$/i.test(f.name);
          },
        });
        const fits = Object.values(files);
        if (fits.length !== 1) throw new UnsupportedActivity('Se esperaba un único FIT de carrera.');
        const run = parseFit(fits[0], item.activityName || 'Carrera');
        run.garminId = garminId;
        run.source = 'Garmin Personal API';
        const old = check(
          await supabase
            .from('activities')
            .select('summary')
            .eq('user_id', userId)
            .eq('id', run.id)
            .maybeSingle(),
        );
        if (old) {
          run.rpe = old.summary.rpe;
          run.notes = old.summary.notes;
          run.tags = old.summary.tags;
        }
        const { points, laps, ...summary } = run;
        summary.detailFormat = 'gzip';
        check(
          await supabase.storage.from('activity-files').upload(`${userId}/${run.id}.original.zip`, zip, {
            upsert: true,
            contentType: 'application/zip',
          }),
        );
        check(
          await supabase.storage
            .from('activity-files')
            .upload(`${userId}/${run.id}.json.gz`, gzipSync(strToU8(JSON.stringify({ points, laps }))), {
              upsert: true,
              contentType: 'application/octet-stream',
            }),
        );
        check(
          await supabase
            .from('activities')
            .upsert({ user_id: userId, id: run.id, summary }, { onConflict: 'user_id,id' }),
        );
        known.set(garminId, { summary });
        imported++;
      } catch (e) {
        if (e instanceof UnsupportedActivity) skipped++;
        else {
          issues.push(e.message);
          if (/^Garmin HTTP (401|403|429) /.test(e.message)) throw e;
        }
      }
      await sleep(1500);
    }
    if (batch.length < 50) break;
    start += 50;
  }
  // Health is imported by calendar date. Unknown fields remain null; raw is retained.
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' }).format(new Date());
  let healthDates = Array.from({ length: 7 }, (_, i) =>
    new Date(Date.parse(today + 'T12:00:00Z') - i * 86400000).toISOString().slice(0, 10),
  );
  if (backfill) {
    const starts = [...known.values()]
      .map((r) => r.summary.start?.slice(0, 10))
      .filter(Boolean)
      .sort();
    const existingDays = new Set();
    for (let offset = 0; ; offset += 500) {
      const page = check(
        await supabase
          .from('daily_health')
          .select('day')
          .eq('user_id', userId)
          .order('day')
          .range(offset, offset + 499),
      );
      page.forEach((r) => existingDays.add(r.day));
      if (page.length < 500) break;
    }
    healthDates = [];
    const first = starts[0] || today;
    for (
      let d = Date.parse(first + 'T12:00:00Z');
      d <= Date.parse(today + 'T12:00:00Z') && healthDates.length < 90;
      d += 86400000
    ) {
      const day = new Date(d).toISOString().slice(0, 10);
      if (!existingDays.has(day)) healthDates.push(day);
    }
  }
  let healthImported = 0;
  for (const day of healthDates) {
    const raw = {};
    for (const [key, path] of Object.entries({
      sleep: `/sleep-service/sleep/dailySleep?date=${day}`,
      hrv: `/hrv-service/hrv/${day}`,
      daily: `/usersummary-service/v2/dailysummaries?startDate=${day}&endDate=${day}`,
    })) {
      try {
        raw[key] = await json(path);
      } catch (e) {
        if (e.message.includes('HTTP 404')) raw[key] = null;
        else issues.push(e.message);
      }
      await sleep(1000);
    }
    const health = { user_id: userId, day, raw, ...healthMetrics(raw) };
    if (Object.keys(raw).length !== 3) continue;
    check(
      await supabase.from('daily_health').upsert(health, { onConflict: 'user_id,day', defaultToNull: false }),
    );
    healthImported++;
  }
  const message = `${backfill || full ? 'Histórico' : 'Sincronización'} · ${imported} actividades importadas. ${skipped} omitidas por formato, deporte o datos insuficientes. ${healthImported} días de recuperación guardados. ${issues.length} incidencias.${reachedLimit ? ' Límite del lote alcanzado; vuelve a ejecutar con full_history=true para continuar.' : ''}`;
  check(
    await supabase.from('sync_runs').insert({
      user_id: userId,
      status: issues.length || skipped ? 'partial' : 'success',
      imported,
      message,
    }),
  );
  console.log(message);
  console.log(`${healthImported} días de recuperación consultados y guardados.`);
  for (const issue of new Set(issues)) console.error(issue);
  if (issues.length) process.exitCode = 1;
} catch (e) {
  await supabase.from('sync_runs').insert({ user_id: userId, status: 'error', imported, message: e.message });
  console.error(`Sincronización interrumpida: ${e.message}`);
  process.exitCode = 1;
}
