// Telegram notifications for finished sessions, sent by the control plane: the bot token is a
// control-plane secret (TELEGRAM_BOT_TOKEN, never returned to a browser), the chat id and "notify on"
// are each user's settings. Once per session (sessions.notified_status). Best effort: a
// Telegram failure never fails the backend's upload.
import { requireUser } from "./auth.ts";
import { loadSettings, storeSettings } from "./settings.ts";
import { randomHex } from "./crypto.ts";
import { type Moved, movedLines, movedRuns } from "./trends.ts";
import { type Env, fail, json } from "./util.ts";

const API = (env: Env) => env.TELEGRAM_API || "https://api.telegram.org";

/** Sends `text` as Telegram HTML (escape every value with tgEsc). */
export async function sendTelegram(env: Env, chatId: string, text: string): Promise<boolean> {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  try {
    const r = await fetch(`${API(env)}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    return r.ok;
  } catch {
    return false;
  }
}


// ---- message layout ---------------------------------------------------------------------------
// Telegram HTML: a status line with an icon, the models in everyday names, the measured numbers,
// the setup and a link to the results. Every value is escaped, the bot never sends raw markup.
export const tgEsc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const FOOTER = "<i>AgentMeter measures LLM efficiency. It is not a threat detector.</i>";

/** Everyday model name, as on the site: "Qwen/Qwen2.5-7B-Instruct" -> "Qwen2.5 7B". */
export function tgNick(m: string): string {
  const b = String(m || "").replace(/^mock:/, "").split("/").pop() || String(m || "");
  let x = b.replace(/^Meta-/i, "").replace(/[-_](instruct|chat|it)([-_].*)?$/i, "").replace(/[-_]\d+k$/i, "");
  if (x === b && !/\d(\.\d+)?b\b/i.test(x)) return b;
  x = x.replace(/(\d(?:\.\d+)?)b\b/gi, "$1B").replace(/-/g, " ").replace(/^Phi 3/i, "Phi-3");
  return x.charAt(0).toUpperCase() + x.slice(1);
}

/** The site's own address for links (the first https origin the control plane allows). */
export function siteUrl(env: Env): string {
  const o = (env.ALLOWED_ORIGINS || "").split(",").map((x) => x.trim().replace(/\/+$/, ""))
    .find((x) => /^https:\/\//.test(x) && !/localhost|127\.0\.0\.1/.test(x));
  return o || "https://agentmeter.win";
}

/** A short message in the shared layout: icon and bold title, body lines, then the footer. */
export function tgMessage(icon: string, title: string, body: string[], link?: { url: string; text: string }): string {
  const parts = [`${icon} <b>${tgEsc(title)}</b>`, ...body];
  if (link) parts.push("", `<a href="${tgEsc(link.url)}">${tgEsc(link.text)}</a>`);
  return [...parts, "", FOOTER].join("\n").replace(/\n{3,}/g, "\n\n");
}

const secs = (v: number) => v >= 1 ? `${v.toFixed(2)} s` : v >= 0.001 ? `${(v * 1000).toFixed(0)} ms` : `${(v * 1000).toFixed(2)} ms`;
const gb = (mb: number) => mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
const num = (v: unknown) => v != null && v !== "" && isFinite(Number(v)) ? Number(v) : null;

const HEAD: Record<string, [string, string]> = {
  Done: ["\u2705", "Benchmark finished"], Demo: ["\u{1F9EA}", "Demo run finished"], Failed: ["\u274C", "Benchmark failed"],
  Interrupted: ["\u26A0\uFE0F", "Benchmark interrupted"], Stopped: ["\u23F9\uFE0F", "Benchmark stopped"],
};

interface FinalInput {
  id: string; status: string; models: string[]; moreEfficient: string | null; summary: Record<string, any> | null;
  exp: { total: number } | null; stoppedBy?: string; alert: boolean; moved: Moved[]; site: string;
}

/** The message for a session (or a Size & agents test) that reached a final status. */
export function finalMessage(f: FinalInput): string {
  const [icon, title] = f.alert ? ["\u{1F6A8}", "A result moved beyond its usual range"] : HEAD[f.status] || ["\u2139\uFE0F", `Benchmark ${f.status.toLowerCase()}`];
  const sm = f.summary || {};
  const body: string[] = [];
  if (sm.title) body.push(`<i>${tgEsc(sm.title)}</i>`);
  if (f.exp) body.push(`Size &amp; agents test, ${f.exp.total} runs`);
  if (f.models.length) body.push(tgEsc(f.models.map(tgNick).join(" vs ")));
  const best = f.moreEfficient && f.moreEfficient !== "\u2014" ? f.moreEfficient : null;
  if (f.status === "Done" && best) body.push("", `\u{1F3C6} <b>${tgEsc(tgNick(best))}</b> was more efficient`);
  // the measured numbers, one line per model (the more efficient model first)
  if (f.status === "Done" || f.status === "Demo") {
    const rows = [...f.models].sort((a, b) => Number(b === best) - Number(a === best)).map((m) => {
      const x = (sm.metrics || {})[m] || {};
      const lat = num(x.mean_latency_s), mb = num(x.total_peak_mb) ?? num(x.max_peak_vram_mb) ?? num(x.mean_peak_vram_mb);
      const bits = [lat != null ? `${secs(lat)} per flow` : "", mb != null ? `${gb(mb)} GPU memory` : ""].filter(Boolean);
      return bits.length ? `\u2022 ${tgEsc(tgNick(m))}: ${bits.join(", ")}` : "";
    }).filter(Boolean);
    if (rows.length) body.push("", ...rows);
  }
  const v = sm.variant || {}, data = String(sm.run_name || "").split("/").pop();
  const gpu = String(sm.gpu || "").replace(/^NVIDIA\s+/i, "").replace(/^GeForce\s+/i, "");
  const setup = [v.precision ? String(v.precision).replace(/bit$/i, "-bit") : "", num(v.agents) != null ? `${v.agents} agent${Number(v.agents) === 1 ? "" : "s"}` : "", gpu].filter(Boolean);
  const facts = [data ? `\u{1F4C1} ${tgEsc(data)}${num(sm.n_flows) != null ? `, ${sm.n_flows} flows` : ""}` : "", setup.length ? `\u2699\uFE0F ${tgEsc(setup.join(", "))}` : ""].filter(Boolean);
  if (facts.length) body.push("", ...facts);
  if (f.status === "Demo") body.push("", "<i>Demo data from the mock provider. Not a measurement.</i>");
  if (f.status === "Stopped") body.push("", `Stopped${f.stoppedBy ? " by " + tgEsc(f.stoppedBy.slice(0, 32)) : ""} before it finished, so it is not scored.`);
  if (f.status === "Failed" || f.status === "Interrupted") body.push("", "Open the session to see what happened and run it again.");
  if (f.moved.length) body.push("", "<b>Compared with your earlier runs on the same setup</b>", ...movedLines(f.moved).map(tgEsc));
  return tgMessage(icon, title, body, { url: `${f.site}/app#/session/${encodeURIComponent(f.id)}`, text: "Open the results" });
}

// ---- the live lab -----------------------------------------------------------------------------
// The lab on the owner's laptop reports three moments: a run started, its capture is ready, or it
// failed. Same layout as a finished benchmark (icon, bold title, the scenarios, then the footer).
const LAB_NAMES: Record<string, string> = {
  benign: "Benign baseline", port_scan: "Port Scan", brute_force: "Brute Force",
  http_flood: "HTTP Flood", slow_dos: "Slow DoS", web_attack: "Web Attack",
};

/** The chosen scenarios in everyday words: "Port Scan, Web Attack", or "Benign baseline" alone. */
export function labScenarios(set: unknown): string {
  const a = Array.isArray(set) ? set.map(String).filter((x) => x !== "benign") : [];
  return a.length ? a.map((x) => LAB_NAMES[x] || x).join(", ") : "Benign baseline";
}

export interface LabMsg { kind: "started" | "finished" | "failed"; scenarioSet: unknown; lengthMin?: number | null; error?: string | null; site: string; }

const LAB_HEAD: Record<string, [string, string]> = {
  started: ["\u{1F9EA}", "Lab run started"], finished: ["✅", "Lab run finished"], failed: ["❌", "Lab run failed"],
};

/** The Telegram message for one lab-run moment, in the shared layout. */
export function labMessage(m: LabMsg): string {
  const [icon, title] = LAB_HEAD[m.kind] || LAB_HEAD.started;
  const len = num(m.lengthMin);
  const body: string[] = [tgEsc(labScenarios(m.scenarioSet) + (len != null ? `, ${len} min` : ""))];
  if (m.kind === "started") body.push("", "The lab is capturing traffic. You will get a message when the capture is ready.");
  if (m.kind === "finished") body.push("", "The capture is ready and is being prepared.", "Open New benchmark, then Your uploads, to choose the models.");
  if (m.kind === "failed") body.push("", tgEsc(String(m.error || "The lab run failed.").slice(0, 300)), "", "Open New benchmark to try again.");
  const link = m.kind === "failed" ? undefined : { url: `${m.site}/app#/new`, text: "Open New benchmark" };
  return tgMessage(icon, title, body, link);
}

const WANTS: Record<string, string[]> = { done: ["Done", "Demo"], failed: ["Failed", "Interrupted", "Stopped"],
                                          both: ["Done", "Demo", "Failed", "Interrupted", "Stopped"], none: [] };

/** Call when a session reaches a final status; notifies its owner once, per their settings. */
export async function notifyFinal(env: Env, id: string, status: string, stoppedBy?: string, expJson?: string): Promise<boolean> {
  if (!["Done", "Demo", "Failed", "Interrupted", "Stopped"].includes(status) || !env.TELEGRAM_BOT_TOKEN) return false;
  const row = await env.DB.prepare("SELECT owner_id, owner_username, more_efficient, models_json, summary_json FROM sessions WHERE id=? AND notified_status IS NULL")
    .bind(id).first<{ owner_id: string | null; owner_username: string | null; more_efficient: string | null; models_json: string | null; summary_json: string | null }>();
  if (!row?.owner_id) return false;
  // one message per experiment (model size x number of agents): only its last run sends it
  const exp = experimentOf(row.summary_json) ?? experimentOf(expJson ?? null);   // a stopped run has no summary yet
  if (exp && exp.index < exp.total) return false;
  const s = await loadSettings(env, row.owner_id);
  if (!s.telegram_chat_id) return false;
  // an alert (Repeatability rule): a finished run that got worse than its usual range on the same setup
  const moved = status === "Done" ? await movedFor(env, id) : [];
  const alert = s.alert_on_drift && moved.some((m) => m.worse);
  if (!(WANTS[s.notify_on] || []).includes(status) && !alert) return false;
  const claim = await env.DB.prepare("UPDATE sessions SET notified_status=? WHERE id=? AND notified_status IS NULL").bind(status, id).run();
  if (!claim.meta.changes) return false;                       // another request already sent it
  let summary: Record<string, any> | null = null;
  try { summary = row.summary_json ? JSON.parse(row.summary_json) : null; } catch { /* no summary yet */ }
  let models: string[] = [];
  try { models = row.models_json ? JSON.parse(row.models_json) as string[] : (summary?.models || []); } catch { /* none */ }
  return sendTelegram(env, s.telegram_chat_id, finalMessage({ id, status, models, moreEfficient: row.more_efficient, summary,
    exp, stoppedBy, alert, moved, site: siteUrl(env) }));
}

/** The experiment a session belongs to (its summary's "experiment"), or null. */
export function experimentOf(summaryJson: string | null): { id: string; index: number; total: number } | null {
  if (!summaryJson) return null;
  try {
    const e = JSON.parse(summaryJson).experiment;
    return e && e.id && Number(e.total) > 1 ? { id: String(e.id), index: Number(e.index) || 0, total: Number(e.total) } : null;
  } catch {
    return null;
  }
}

/** The session's results that moved beyond their usual spread against earlier runs on its setup. */
async function movedFor(env: Env, id: string): Promise<Moved[]> {
  const cur = await env.DB.prepare("SELECT summary_json, prepared_set_sha256, owner_id FROM sessions WHERE id=?").bind(id)
    .first<{ summary_json: string | null; prepared_set_sha256: string | null; owner_id: string | null }>();
  if (!cur?.summary_json || !cur.prepared_set_sha256 || !cur.owner_id) return [];
  // only the owner's own earlier runs: the alert never carries another user's results
  const rows = await env.DB.prepare("SELECT summary_json FROM sessions WHERE prepared_set_sha256=? AND owner_id=? AND status='Done' AND deleted_at IS NULL AND id<>? AND summary_json IS NOT NULL")
    .bind(cur.prepared_set_sha256, cur.owner_id, id).all<{ summary_json: string }>();
  try {
    return movedRuns(JSON.parse(cur.summary_json), rows.results.map((r) => JSON.parse(r.summary_json)));
  } catch {
    return [];
  }
}

/** POST /api/settings/telegram-test — a test message to the caller's own chat id. */
export async function telegramTest(req: Request, env: Env): Promise<Response> {
  const a = await requireUser(req, env);
  const s = await loadSettings(env, a.user.id);
  if (!env.TELEGRAM_BOT_TOKEN) fail(409, "not_configured", "the admin has not set the Telegram bot token (control-plane secret TELEGRAM_BOT_TOKEN)");
  if (!s.telegram_chat_id) fail(400, "bad_setting", "set your Telegram chat ID first");
  const ok = await sendTelegram(env, s.telegram_chat_id, tgMessage("\u{1F514}", "Telegram is connected", ["Your AgentMeter notifications will arrive in this chat."], { url: `${siteUrl(env)}/app#/settings`, text: "Notification settings" }));
  return json({ ok });
}

// ---- connecting a chat without outside tools -----------------------------------------------
// GET gives the caller a one-time link code and the bot's t.me link (https://t.me/<bot>?start=<code>):
// pressing Start there sends "/start <code>" to the bot. POST then reads the bot's recent updates
// and saves the private chat whose /start carried the caller's own code. The code is per user and
// expires, so a message from anyone else never matches.
const LINK_TTL_MS = 15 * 60 * 1000;
let BOT: { name: string | null; at: number } | null = null;

async function botUsername(env: Env): Promise<string | null> {
  if (BOT && Date.now() - BOT.at < 3600_000) return BOT.name;
  try {
    const r = await fetch(`${API(env)}/bot${env.TELEGRAM_BOT_TOKEN}/getMe`);
    const d = r.ok ? await r.json() as { result?: { username?: string } } : null;
    BOT = { name: d?.result?.username || null, at: Date.now() };
  } catch {
    BOT = { name: null, at: Date.now() };
  }
  return BOT.name;
}

/** GET /api/settings/telegram-link: a fresh one-time code and the bot's Start link. */
export async function telegramLinkStart(req: Request, env: Env): Promise<Response> {
  const a = await requireUser(req, env);
  if (!env.TELEGRAM_BOT_TOKEN) fail(409, "not_configured", "the admin has not set the Telegram bot token (control-plane secret TELEGRAM_BOT_TOKEN)");
  const code = "am" + randomHex(10);
  const s = await loadSettings(env, a.user.id) as Record<string, unknown>;
  await storeSettings(env, a.user.id, { ...s, _tg_link: { code, exp: Date.now() + LINK_TTL_MS } });
  const bot = await botUsername(env);
  return json({ bot, code, url: bot ? `https://t.me/${bot}?start=${code}` : null, expires_in_s: LINK_TTL_MS / 1000 });
}

/** POST /api/settings/telegram-link: find the chat that pressed Start with the caller's code. */
export async function telegramLinkCheck(req: Request, env: Env): Promise<Response> {
  const a = await requireUser(req, env);
  if (!env.TELEGRAM_BOT_TOKEN) fail(409, "not_configured", "the admin has not set the Telegram bot token (control-plane secret TELEGRAM_BOT_TOKEN)");
  const s = await loadSettings(env, a.user.id) as Record<string, unknown>;
  const link = s._tg_link as { code?: string; exp?: number } | undefined;
  if (!link?.code || !link.exp || link.exp < Date.now()) return json({ linked: false, reason: "expired" });
  let updates: { message?: { text?: string; chat?: { id?: number; type?: string; first_name?: string; username?: string } } }[] = [];
  try {
    const r = await fetch(`${API(env)}/bot${env.TELEGRAM_BOT_TOKEN}/getUpdates?allowed_updates=%5B%22message%22%5D&limit=100`);
    if (!r.ok) return json({ linked: false, reason: r.status === 409 ? "webhook" : "telegram_error" });
    updates = ((await r.json()) as { result?: typeof updates }).result || [];
  } catch {
    return json({ linked: false, reason: "telegram_error" });
  }
  const want = `/start ${link.code}`;
  const hit = updates.map((u) => u.message).reverse()
    .find((m) => m?.chat?.type === "private" && m.chat.id != null && (m.text || "").trim() === want);
  if (!hit) return json({ linked: false, reason: "not_found" });
  const chatId = String(hit.chat!.id);
  const { _tg_link: _drop, ...rest } = s;
  await storeSettings(env, a.user.id, { ...rest, telegram_chat_id: chatId });
  return json({ linked: true, chat_id: chatId, name: hit.chat!.first_name || hit.chat!.username || "" });
}
