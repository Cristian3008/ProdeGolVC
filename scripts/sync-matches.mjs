// scripts/sync-matches.mjs
// Sincroniza automáticamente Liga Profesional Argentina (ESPN arg.1) -> Supabase

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const SEASON_NAME = "Apertura 2027";

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error("Faltan las variables SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY.");
  process.exit(1);
}

const sbHeaders = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  "Content-Type": "application/json",
};

function formatDateYYYYMMDD(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function mapStatus(espnStatus) {
  const state = espnStatus?.type?.state;
  const name = espnStatus?.type?.name || "";

  if (name.includes("POSTPONED") || name.includes("CANCELED")) return "postponed";
  if (state === "post" || espnStatus?.type?.completed === true) return "finished";
  if (state === "in") return "live";
  return "scheduled";
}

async function upsertMatchday(name, season) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/matchdays?on_conflict=name,season`,
    {
      method: "POST",
      headers: {
        ...sbHeaders,
        Prefer: "resolution=merge-duplicates,return=representation",
      },
      body: JSON.stringify([{ name, season, is_active: true }]),
    }
  );

  if (!res.ok) {
    throw new Error(`Error creando matchday "${name}": ${await res.text()}`);
  }
  const rows = await res.json();
  return rows[0].id;
}

async function upsertMatches(rows) {
  if (!rows.length) return;
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/matches?on_conflict=external_id`,
    {
      method: "POST",
      headers: {
        ...sbHeaders,
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify(rows),
    }
  );

  if (!res.ok) {
    throw new Error(`Error guardando partidos: ${await res.text()}`);
  }
}

async function run() {
  // Ventana móvil: desde hace 3 días (para cerrar resultados) hasta 21 días adelante
  const now = new Date();
  const from = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
  const to = new Date(now.getTime() + 21 * 24 * 60 * 60 * 1000);
  const range = `${formatDateYYYYMMDD(from)}-${formatDateYYYYMMDD(to)}`;

  const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/arg.1/scoreboard?dates=${range}`;
  console.log(`Consultando ESPN (${range})...`);

  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Error al consultar ESPN: HTTP ${resp.status}`);
  }

  const data = await resp.json();
  const events = data.events || [];
  console.log(`Partidos encontrados: ${events.length}`);

  if (!events.length) {
    console.log("No hay partidos en esta ventana de fechas.");
    return;
  }

  const matchdayCache = new Map();
  const matchesToUpsert = [];

  for (const ev of events) {
    const comp = ev.competitions?.[0];
    if (!comp || !comp.competitors || comp.competitors.length < 2) continue;

    const home = comp.competitors.find((c) => c.homeAway === "home");
    const away = comp.competitors.find((c) => c.homeAway === "away");
    if (!home || !away) continue;

    const status = mapStatus(comp.status || ev.status);
    const weekNum = ev.week?.number;
    const mdName = weekNum ? `Fecha ${weekNum}` : "Próxima Fecha";

    if (!matchdayCache.has(mdName)) {
      const mdId = await upsertMatchday(mdName, SEASON_NAME);
      matchdayCache.set(mdName, mdId);
    }

    const hasScore = status === "live" || status === "finished";
    const homeScore = hasScore && home.score !== undefined ? parseInt(home.score, 10) : null;
    const awayScore = hasScore && away.score !== undefined ? parseInt(away.score, 10) : null;

    matchesToUpsert.push({
      external_id: `espn_arg1_${ev.id}`,
      matchday_id: matchdayCache.get(mdName),
      home_team: home.team?.shortDisplayName || home.team?.displayName || "Local",
      away_team: away.team?.shortDisplayName || away.team?.displayName || "Visitante",
      home_logo_url: home.team?.logo || null,
      away_logo_url: away.team?.logo || null,
      kickoff_at: ev.date,
      home_score: Number.isNaN(homeScore) ? null : homeScore,
      away_score: Number.isNaN(awayScore) ? null : awayScore,
      status,
    });
  }

  await upsertMatches(matchesToUpsert);
  console.log(`Sincronización completa: ${matchesToUpsert.length} partidos actualizados.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
