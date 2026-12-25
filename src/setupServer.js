import express from "express";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { logInfo, logError } from "./logger.js";
import { requireProxySecret, requireProxySecretFailClosed, proxySecretValidFailClosed } from "./proxyAuth.js";
import { captureConsoleBody, consoleCapabilities, controlKeyProblem, createConsoleControlAuth, CONTROL_KEY_PROBLEMS } from "./consoleControlAuth.js";
import { createRegistrationReadHandler } from "./consoleRegistrationRead.js";
import { createRolesHandler } from "./consoleRoles.js";
import { createUnregisterHandler } from "./consoleUnregister.js";
import { verifyAndRegisterConsole } from "./consoleRegistration.js";
import { recordGlobalConsoleRegistrationAttempt, recordGlobalConfirmationStatusAttempt } from "./consoleRegistrationRateLimit.js";
import { stageAutoInviteSession, handleAutoInviteCallback } from "./autoInvite.js";
import { notifyOwnerOfPendingConfirmation } from "./ownerConfirmation.js";
import { signAutoInviteRedirect } from "./signedRedirect.js";
import { findRoleTierConflict, applyGuildRoleMapping, replaceGuildRoleMapping } from "./guildRoles.js";
import {
  createDatabase,
  createOauthSession,
  getOauthSession,
  updateOauthSession,
  upsertGuild,
  getGuild,
  getGuildRoles,
  updateGuildSettings,
  getStatsSnapshot,
  verifyGuildStatsPushSecret,
  upsertGuildStatsSnapshot,
  setGuildStatsSharingSecret,
  getGuildStatsSharingStatus,
  getPendingOwnerConfirmationStatus,
  unregisterCount
} from "./database.js";
import { esc } from "./htmlEscape.js";
import { renderPage, errorPage } from "./setupLayout.js";
import { isEncryptionConfigured, constantTimeStringsEqual } from "./secretsCrypto.js";
import { recordGlobalStatsPushAttempt, recordGuildStatsPushAttempt } from "./statsPushRateLimit.js";
import { validateConsoleUrl } from "./consoleUrlValidation.js";
import { createStatusRelayHandler, postAlertsAsBot } from "./statusRelay.js";

// #215/A2: version comes from package.json — a hardcoded literal here
// drifted two release candidates behind the real version.
const __setupDirname = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = JSON.parse(readFileSync(join(__setupDirname, "..", "package.json"), "utf8")).version;

const DISCORD_OAUTH_URL = "https://discord.com/api/v10/oauth2/authorize";
const DISCORD_TOKEN_URL = "https://discord.com/api/v10/oauth2/token";
const DISCORD_USER_URL = "https://discord.com/api/v10/users/@me";
const DISCORD_GUILDS_URL = "https://discord.com/api/v10/users/@me/guilds";

// Single-use, short-lived tokens handing off from /setup/register's
// redirect to /setup/success -- closes an unauthenticated cross-tenant
// information-disclosure gap (mentat#330): without this, GET /setup/success
// discloses any registered guild's real display name and live-stats-sharing
// status to any caller who merely knows its guildId (not secret).
const SETUP_SUCCESS_TOKEN_TTL_MS = 5 * 60 * 1000;
const setupSuccessTokens = new Map(); // guildId -> { token, expiresAt }

const MAX_SETUP_SUCCESS_TOKENS = 1000;

function issueSetupSuccessToken(guildId) {
  // Bounded, capacity-capped Map -- mirrors the existing oauthSessions
  // pattern (database.js) rather than growing unboundedly if a registration
  // succeeds but its success page is never visited.
  for (const [key, entry] of setupSuccessTokens) {
    if (entry.expiresAt < Date.now()) setupSuccessTokens.delete(key);
  }
  if (setupSuccessTokens.size >= MAX_SETUP_SUCCESS_TOKENS) {
    const oldestKey = setupSuccessTokens.keys().next().value;
    setupSuccessTokens.delete(oldestKey);
  }
  const token = randomBytes(24).toString("hex");
  setupSuccessTokens.set(guildId, { token, expiresAt: Date.now() + SETUP_SUCCESS_TOKEN_TTL_MS });
  return token;
}

function consumeSetupSuccessToken(guildId, token) {
  const entry = setupSuccessTokens.get(guildId);
  if (!entry || entry.expiresAt < Date.now()) return false;
  if (typeof token !== "string" || !constantTimeStringsEqual(token, entry.token)) return false;
  // Only ever delete on a genuine match -- an unauthenticated or wrong-token
  // request must not be able to burn the real pending token before the
  // legitimate holder (whose browser is mid-redirect) presents it. This was
  // a real bug in an earlier version of this function, caught by this
  // file's own test suite.
  setupSuccessTokens.delete(guildId);
  return true;
}

// Independently re-verifies that the Discord user who authorized this
// browser session actually owns guildId, using Discord's own API -- never
// trusting the client-submitted guildId alone. Closes mentat#327 (the
// /setup/register endpoint previously called upsertGuild() with zero
// ownership check at all, letting any caller who merely knew a target
// guild's id -- not secret -- silently hijack its registration).
async function verifyGuildOwnership(accessToken, guildId, fetchImpl = fetch) {
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new Error("Missing Discord access token.");
  }
  const guildsRes = await fetchImpl(DISCORD_GUILDS_URL, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!guildsRes.ok) throw new Error("Could not verify Discord guild ownership.");
  const guilds = await guildsRes.json();
  if (!Array.isArray(guilds)) throw new Error("Could not verify Discord guild ownership.");
  const owned = guilds.some((g) => g && g.id === guildId && g.owner === true);
  if (!owned) throw new Error("You do not own this Discord server.");
}

// findRoleTierConflict/applyGuildRoleMapping: extracted to guildRoles.js
// (mentat#343+, Phase 4, design doc issues #835/#847) -- rewritten there
// to accept an ARRAY of role IDs per tier (this file's own single-role
// form fields are now the one-element-array case) so the new role-
// picker's multi-select UI (a later phase) can reuse the identical
// conflict-detection and write logic, not a re-derived copy of it.

// Issue #167 fix: POST /api/alerts/relay had zero authentication --
// anyone who discovered the URL could inject arbitrary-looking
// Alertmanager firing/resolved payloads and have them relayed to the
// real configured Discord channel as if they were genuine alerts.
// DUNE_ALERT_RELAY_TOKEN (direct value or _FILE path, same convention
// as DISCORD_BOT_TOKEN/DUNE_DISCORD_ADAPTER_TOKEN elsewhere in this
// repo) is checked against the request's Authorization: Bearer header
// using a constant-time comparison. Deliberately OPT-IN/backward
// compatible, matching this repo's own actorSignature.js precedent for
// exactly this situation (a previously-unauthenticated path being
// hardened without breaking every existing deployment the moment this
// ships): if the token is unset, the route logs a loud warning on
// every request but does not reject it, so an operator who hasn't yet
// updated their Alertmanager config isn't silently locked out of
// alerting. Once DUNE_ALERT_RELAY_TOKEN is set, the check becomes
// mandatory and a request without a matching header is rejected with
// 401 before the payload is ever parsed or relayed.
function alertRelayToken(env = process.env) {
  const direct = env.DUNE_ALERT_RELAY_TOKEN || "";
  if (direct.trim()) return direct.trim();
  const file = env.DUNE_ALERT_RELAY_TOKEN_FILE || "";
  if (!file) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}



// Issue #195 fix: the setup form's guild <select> submits only the guild
// id, so the previously-trusted req.body.guildName was always undefined
// and every completed setup persisted (and displayed) "Unknown". Resolve
// the real name server-side from the same Discord OAuth token the flow
// already holds. Best-effort: any failure falls back to "Unknown" rather
// than blocking registration (the name is display-only).
async function resolveGuildName(accessToken, guildId, fetchImpl = fetch) {
  if (!accessToken || !guildId) return "Unknown";
  try {
    const guildsRes = await fetchImpl(DISCORD_GUILDS_URL, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!guildsRes.ok) return "Unknown";
    const guilds = await guildsRes.json();
    const match = Array.isArray(guilds) ? guilds.find((g) => g.id === guildId) : null;
    return (match && typeof match.name === "string" && match.name.trim()) || "Unknown";
  } catch {
    return "Unknown";
  }
}

export function createSetupServer(config) {
  const app = express();
  const db = createDatabase(config.dbPath);
  const fetchImpl = config.fetchImpl || fetch;
  const lookupImpl = config.lookupImpl; // undefined -> consoleUrlValidation's own real-DNS default
  
  // Resolve public directory relative to this file's location
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const publicDir = join(__dirname, "..", "public");

  // mentat#283 (Architect hat finding): this gate must run BEFORE
  // express.static()/the CORS middleware below, not after. Registered
  // after them, static() and CORS's own OPTIONS short-circuit would both
  // silently bypass the secret check for anything they matched — an
  // implicit, unreviewed exemption for the whole `public/` directory that
  // nothing in exemptPaths documents. Gating first makes the exemption
  // list (`/api/alerts/relay`, `/health`) the complete, honest picture of
  // what's exempt, matching steamLinkServer.js's already-correct ordering.
  // mentat#316: /api/consoles/register (Task 11) is a new, unauthenticated-
  // by-design endpoint -- Core's console calls it directly during its own
  // hosted-bot OAuth registration flow, never through the mentat-link
  // reverse proxy, so it can never carry the X-Mentat-Proxy-Secret header
  // this gate checks. Its own security comes from local shape-validation
  // plus a fresh, independent Discord token verification per request (see
  // Task 11's route handler and consoleRegistrationRateLimit.js), the same
  // "exempt because it has its own real auth, not because it has none"
  // pattern /api/alerts/relay already uses above.
  // mentat#343: /api/consoles/auto-invite/callback is ALSO exempt here --
  // it's Discord's own browser-mediated redirect target and can never
  // carry the X-Mentat-Proxy-Secret header (design doc issue #842). Its
  // sibling, /api/consoles/auto-invite/start, is deliberately NOT exempt
  // here -- it gets its OWN, stricter, fail-CLOSED check
  // (requireProxySecretFailClosed(), mounted directly on that route below)
  // rather than inheriting this middleware's fail-open default, per design
  // doc issue #844.
  app.use(requireProxySecret({ exemptPaths: ["/api/alerts/relay", "/api/status/relay", "/health", "/api/consoles/register", "/api/consoles/auto-invite/callback"], renderError: errorPage }));

  app.use(express.json({ verify: captureConsoleBody }));
  app.use(express.urlencoded({ extended: true }));
  // L3 audit finding (2026-09-08): mentat-link#127's public/js/sand.js is
  // provably static forever (no templated data, per its own header
  // comment), but was being served with no cache lifetime at all -- every
  // page load re-fetches/revalidates it, unlike this file's own
  // /api/version and /api/live-stats routes below, which both explicitly
  // set Cache-Control. A long, immutable max-age is safe here: this exact
  // filename would need to change for content to change (no cache-busting
  // query param scheme exists for it today), so a stale cached copy is
  // only possible if the file's content changes without a rename, which
  // would be a deploy-process bug independent of this cache header either
  // way.
  app.use(express.static(publicDir, { maxAge: "1d" }));

  // CORS — allow the landing page to fetch public API endpoints.
  // No auth endpoints are exposed here; all are read-only public data.
  //
  // mentat#333 (comprehensive wizard security audit finding): this list
  // had gone stale twice over -- acp.darkdante.org and
  // acp-landing.pages.dev have zero DNS/Pages presence any more (the org's
  // own meta README documents both migrations), and even
  // sentinel.darkdante.org (the product name that superseded "acp") was
  // itself superseded by the mentat-link.darkdante.org domain
  // consolidation. None of the dead entries were an active vulnerability
  // (a CORS allowlist only widens what's accepted; a request claiming
  // Origin: https://acp-landing.pages.dev today just means nobody owns
  // that hostname any more to make such a request from) but is exactly
  // the kind of documentation/config drift Requirement 12 exists to catch
  // -- corrected to the real, current production origin.
  const ALLOWED_ORIGINS = [
    "https://mentat-link.darkdante.org",
    "http://localhost:5173",
    "http://localhost:3000"
  ];
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Max-Age", "86400");
    }
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
    next();
  });

  const redirectUri = config.oauthRedirectUri || `${config.baseUrl}/oauth/callback`;

  // ── Landing page ──────────────────────────────────────────────────

  app.get("/", (req, res) => {
    const body = `
      <section class="panel" style="max-width:480px;margin:0 auto;text-align:center;">
        <p style="color:var(--muted);font-size:15px;margin-bottom:20px;">This server hosts the Mentat setup flow, which connects a Discord server to its Dune Awakening game console.</p>
        <a href="/setup" class="btn">Continue to Setup</a>
      </section>`;
    res.send(renderPage("Dune: Awakening Docker — Mentat", body, {
      heading: "Dune: Awakening Docker — Mentat",
      subtitle: "Connect your Discord server to your game console.",
      hero: true,
      center: true
    }));
  });

  // ── Sign-in page ──────────────────────────────────────────────────

  app.get("/setup", (req, res) => {
    const { guildId } = req.query;
    const state = randomBytes(16).toString("hex");

    createOauthSession({
      state,
      discordUserId: "",
      discordUsername: "",
      guildId: guildId || ""
    });

    const authUrl = new URL(DISCORD_OAUTH_URL);
    authUrl.searchParams.set("client_id", config.discordClientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "identify guilds");
    authUrl.searchParams.set("state", state);
    if (guildId) authUrl.searchParams.set("guild_id", guildId);

    const body = `
      <section class="panel" style="max-width:480px;margin:0 auto;text-align:center;">
        <h2>Sign In</h2>
        <p style="margin-bottom:20px;">Sign in with Discord to configure your server.</p>
        <a href="${authUrl.toString()}" class="btn">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M20.3 4.4A18.4 18.4 0 0 0 15.8 3l-.2.4a13.1 13.1 0 0 1 4 2 14.2 14.2 0 0 0-5-1.5 14.8 14.8 0 0 0-5.2 0 14.2 14.2 0 0 0-5 1.5 13.1 13.1 0 0 1 4-2L8.2 3a18.4 18.4 0 0 0-4.5 1.4C.9 8.5.1 12.5.5 16.5A18.7 18.7 0 0 0 6 19.2l.7-.9a11.6 11.6 0 0 1-1.8-.9l.4-.3a13.2 13.2 0 0 0 13.4 0l.4.3a11.6 11.6 0 0 1-1.8.9l.7.9a18.7 18.7 0 0 0 5.5-2.7c.5-4.6-.8-8.5-3.2-12.1ZM8.4 14.2c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2Zm7.2 0c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2Z"/></svg>
          Sign in with Discord
        </a>
      </section>`;
    res.send(renderPage("Mentat Setup", body, {
      heading: "Dune: Awakening Docker — Mentat",
      subtitle: "Connect your Discord server to your game console.",
      hero: true,
      center: true
    }));
  });

  // ── OAuth callback / configuration form ───────────────────────────

  app.get("/oauth/callback", async (req, res) => {
    const { code, state, error } = req.query;

    if (error) return errorPage(res, 400, "OAuth Error", `Discord returned an error: ${error}`);

    const session = getOauthSession(state);
    if (!session) return errorPage(res, 400, "Session Expired", "Invalid or expired session. Please start over.");

    try {
      const tokenRes = await fetch(DISCORD_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: config.discordClientId,
          client_secret: config.discordClientSecret,
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri
        })
      });

      if (!tokenRes.ok) throw new Error("Token exchange failed");

      const tokenData = await tokenRes.json();
      updateOauthSession(state, {
        accessToken: tokenData.access_token,
        expiresAt: new Date(Date.now() + tokenData.expires_in * 1000).toISOString()
      });

      const userRes = await fetch(DISCORD_USER_URL, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` }
      });
      const user = await userRes.json();

      const guildsRes = await fetch("https://discord.com/api/v10/users/@me/guilds", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` }
      });
      const guilds = await guildsRes.json();
      let ownedGuilds = guilds.filter(g => g.owner === true || (BigInt(g.permissions || 0) & 0x8n) === 0x8n);
      if (ownedGuilds.length === 0) ownedGuilds = guilds;

      const userName = esc(user.global_name || user.username);
      const userId = esc(user.id);
      const accessToken = esc(tokenData.access_token);
      const guildOptions = ownedGuilds.map(g =>
        `<option value="${esc(g.id)}">${esc(g.name)}</option>`
      ).join("");

      const body = `
        <div class="page-header" style="text-align:center;margin-bottom:24px;">
          <h1>Configure Your Server</h1>
          <p class="welcome">Welcome, ${userName}!</p>
        </div>

        <form id="setup-form" action="/setup/register" method="POST">
          <input type="hidden" name="discordUserId" value="${userId}">
          <input type="hidden" name="accessToken" value="${accessToken}">

          <section class="panel">
            <h2>Step 1: Select Server</h2>
            <div class="field">
              <label for="guildId">Discord Server</label>
              <select name="guildId" id="guildId" required>
                <option value="">— Select a server —</option>
                ${guildOptions}
              </select>
            </div>
          </section>

          <section class="panel">
            <h2>Step 2: Console Connection</h2>
            <div style="background: rgba(224, 90, 74, 0.12); border: 1px solid rgba(224, 90, 74, 0.3); border-radius: 6px; padding: 12px; margin-bottom: 16px; font-size: 13px; color: #f5aca5; line-height: 1.5;">
              <strong>⚠️ Important:</strong> After enabling the adapter in your Dune Docker <code>.env</code>, you must <em>recreate</em> the console container — a plain restart does not pick up <code>.env</code> changes. From your install directory run <code>dune console restart</code> (or <code>docker compose -f docker-compose.web.yml up -d --force-recreate redblink-dune-docker-console</code>). Without this, authentication will fail.
            </div>
            <div class="field">
              <label for="consoleUrl">Console URL</label>
              <input type="url" name="consoleUrl" id="consoleUrl" placeholder="http://your-server:8088" required>
              <div class="hint">Your Dune Docker Console WebUI address</div>
            </div>
            <div class="field">
              <label for="adapterToken">Adapter Token</label>
              <input type="text" name="adapterToken" id="adapterToken" placeholder="your-adapter-token" required>
              <div class="hint">
                <strong>To set up your token</strong> (the console only accepts the token held in its token file, so the file must exist and this field must contain the same value):<br>
                1. In your Dune Docker <code>.env</code>, set:<br>
                <code>DUNE_DISCORD_ADAPTER_ENABLED=true</code><br>
                <code>DUNE_DISCORD_ADAPTER_TOKEN_FILE=/repo/runtime/secrets/discord-adapter-token.txt</code><br>
                2. <strong>Create the token file</strong> — the console reads it but does not generate it. From your Dune Docker install directory:<br>
                <code>openssl rand -hex 32 &gt; runtime/secrets/discord-adapter-token.txt</code><br>
                <code>chmod 600 runtime/secrets/discord-adapter-token.txt</code><br>
                3. <strong>Recreate the console container</strong> (see warning above)<br>
                4. Paste the same token value here (<code>cat runtime/secrets/discord-adapter-token.txt</code>)
              </div>
            </div>
          </section>

          <section class="panel">
            <h2>Step 3: Role Configuration</h2>
            <div class="hint" style="margin-bottom:12px;">
              There is no "Owner Role" to map — owner-tier access (backups, restarts, updates when
              writes are enabled) always belongs to whoever actually owns this Discord server, the
              same way it works in the Dune Docker console. You (or any future server owner) can
              never be locked out, even with no roles configured below.
            </div>
            <div class="field">
              <label for="adminRoleId">Admin Role <em>(optional)</em></label>
              <input type="text" name="adminRoleId" id="adminRoleId" placeholder="Discord role ID">
              <div class="hint">Members can use admin commands</div>
            </div>
            <div class="field">
              <label for="moderatorRoleId">Moderator Role <em>(optional)</em></label>
              <input type="text" name="moderatorRoleId" id="moderatorRoleId" placeholder="Discord role ID">
              <div class="hint">Members can use read-only commands and future moderation tools</div>
            </div>
            <div class="field">
              <label for="observerRoleId">Player Role <em>(recommended)</em></label>
              <input type="text" name="observerRoleId" id="observerRoleId" placeholder="Discord role ID">
              <div class="hint">Members can use read-only commands. Without it, only members holding one of the roles above (or the real server owner) can use the bot at all</div>
            </div>
            <div class="hint">Each Discord role may only be mapped to one of these tiers — separation of duties, matching the console.</div>
          </section>

          <section class="panel">
            <h2>Step 4: Live Stats Sharing</h2>
            <div class="field" style="display:flex;align-items:flex-start;gap:10px;">
              <input type="checkbox" name="statsSharingEnabled" id="statsSharingEnabled" value="on" style="margin-top:4px;">
              <label for="statsSharingEnabled" style="font-weight:600;">Share this server's live stats publicly</label>
            </div>
            <div class="hint" style="margin-bottom:12px;">
              Players online, spice field count, and sietch count will be shown publicly on the Mentat Link website, visible to any visitor — not just your own server's members. This is entirely optional and off unless you check this box and complete the steps below.
            </div>
            <div class="field">
              <label for="statsPushSecret">Live Stats Sharing Secret</label>
              <input type="text" name="statsPushSecret" id="statsPushSecret" placeholder="your-stats-push-secret">
              <div class="hint">
                Only needed if you checked the box above. From your Dune Docker install directory:<br>
                1. Generate and store the secret on your own console (never in this browser):<br>
                <code>dune stats-push enable</code><br>
                2. Add the printed lines to your Dune Docker <code>.env</code> (alongside your adapter-token settings from Step 2, if you're editing that file in the same session):<br>
                <code>DUNE_MENTAT_STATS_PUSH_URL=...</code><br>
                <code>DUNE_MENTAT_STATS_PUSH_SECRET_FILE=...</code><br>
                3. Recreate the console container (see the warning in Step 2)<br>
                4. Paste the same secret value printed in step 1 here<br>
                <strong>Note:</strong> your console needs outbound HTTPS access to <code>mentat-backend.darkdante.org</code> in addition to any existing egress you've already allowed for the public server directory.
              </div>
            </div>
          </section>

          <div class="btn--text-center" style="margin-top:8px;">
            <button type="submit" id="submit-btn" class="btn">Connect Server</button>
          </div>
        </form>`;

      res.send(renderPage("Mentat Setup — Configure Server", body));

    } catch (err) {
      // mentat#333: err.message was previously shown verbatim to the
      // caller on this unauthenticated (pre-login) page -- no evidence of
      // secret leakage found, but unnecessary internal detail exposure.
      // Log the real error server-side, show a generic message.
      logError("setup.oauth_callback_failed", err);
      errorPage(res, 500, "Setup Error", "Something went wrong completing sign-in. Please try again.");
    }
  });

  // ── Registration endpoint ─────────────────────────────────────────

  app.post("/setup/register", async (req, res) => {
    try {
      const { discordUserId, guildId, consoleUrl, adapterToken, adminRoleId, moderatorRoleId, observerRoleId, statsSharingEnabled, statsPushSecret } = req.body;

      // #214/U7: this endpoint serves a browser form POST — errors must
      // render a styled page with a way back, not a bare JSON body.
      if (!guildId || !consoleUrl || !adapterToken) {
        return errorPage(res, 400, "Missing Required Fields",
          "Server, console URL, and adapter token are all required. Use your browser's Back button to return to the form — your entries are preserved.");
      }

      const unregistersBefore = unregisterCount(guildId);

      // mentat#327: independently re-verify Discord guild ownership using
      // the submitted access token, exactly as /api/consoles/register does
      // -- never trust the client-submitted guildId alone. The <select> at
      // /oauth/callback is a UI affordance only, not a security boundary.
      try {
        await verifyGuildOwnership(req.body.accessToken, guildId, fetchImpl);
      } catch (err) {
        return errorPage(res, 403, "Ownership Verification Failed",
          `${err.message} Use your browser's Back button and select a server you actually own.`);
      }

      // mentat#328: reject a consoleUrl that resolves to a private,
      // loopback, or link-local address before it's ever persisted --
      // otherwise any Discord user who owns a free guild could point this
      // shared, multi-tenant bot's outbound requests at internal network
      // addresses (SSRF-as-a-service).
      try {
        await validateConsoleUrl(consoleUrl, lookupImpl ? { lookupImpl } : undefined);
      } catch (err) {
        return errorPage(res, 400, "Invalid Console URL", err.message);
      }

      // #213/U4's original lockout scenario ("no Admin or Owner mapping ->
      // nobody could administer the bot") is now structurally impossible:
      // owner-tier access always belongs to the real Discord guild owner
      // (issue #238), never a role mapping, so no admin/moderator/observer
      // role is required here at all.

      // Issue #238: separation of duties, matching Core's tier1-upstream
      // design -- a single Discord role may never be mapped to two
      // different tiers. Reject the whole submission and name the
      // conflicting role, rather than silently letting one mapping win.
      //
      // Layer 2 audit finding (mentat#350): the single-value-per-tier form
      // fields must be boxed into single-element arrays for
      // findRoleTierConflict()/applyGuildRoleMapping()'s array-based
      // contract -- boxed exactly once, into `submittedRoleIdsByTier`,
      // reused by both calls below rather than duplicating the same
      // ternary at each call site (a prior version of this diff had two
      // independent copies, a real desync risk if either one were ever
      // edited without the other).
      const submittedRoleIdsByTier = {
        adminRoleIds: adminRoleId ? [adminRoleId] : [],
        moderatorRoleIds: moderatorRoleId ? [moderatorRoleId] : [],
        observerRoleIds: observerRoleId ? [observerRoleId] : []
      };
      const roleConflict = findRoleTierConflict({
        ...submittedRoleIdsByTier,
        existingRoles: getGuildRoles(db, guildId)
      });
      if (roleConflict) {
        return errorPage(res, 400, "Role Configuration Conflict",
          `Discord role ${roleConflict.roleId} is mapped to both ${roleConflict.tierA} and ${roleConflict.tierB}. Each Discord role may only be mapped to one tier — separation of duties, matching the Dune Docker console. Use your browser's Back button and map each role to a single tier.`);
      }

      // Issue #195: resolve the real guild name server-side (the form's
      // <select> submits only the id). Skipped when no OAuth token is
      // present (e.g. API/test callers) — falls back to "Unknown".
      const guildName = await resolveGuildName(req.body.accessToken, guildId, fetchImpl);

      if (unregisterCount(guildId) !== unregistersBefore) {
        return errorPage(res, 409, "Server Was Unregistered",
          "The console unregistered this server while the form was being processed. Use your browser's Back button and send it again if you still want to connect the server.");
      }

      upsertGuild(db, {
        guildId,
        guildName,
        consoleUrl,
        adapterToken,
        status: "active"
      });

      // Owner is deliberately never written here -- see the SoD/lockout
      // comments above (issue #238). A pre-existing legacy "owner" row from
      // an install that used the old, now-removed Owner Role field is left
      // untouched in the DB (no destructive migration) but is inert for
      // authorization -- see rbac.js's resolveActorAuthTier.
      //
      // Reassignment: applyGuildRoleMapping() (guildRoles.js) removes each
      // submitted role's OLD-tier row before re-adding it under its new
      // one -- findRoleTierConflict() above has already confirmed the new
      // combined mapping is conflict-free once that reassignment happens,
      // so this can run unconditionally for every submitted role ID.
      applyGuildRoleMapping(db, guildId, submittedRoleIdsByTier);

      updateGuildSettings(db, guildId, {
        rbac_mode: "restricted",
        default_ephemeral: 1
      });

      // mentat#276: opt-in only, and deliberately never a silent opt-OUT.
      // The checkbox isn't pre-filled on a resubmission (this is a
      // stateless GET /oauth/callback form, same as every other field
      // here), so treating "box unchecked this time" as "revoke" would
      // silently disable stats sharing on every unrelated resubmission
      // (e.g. an operator just updating a role mapping) -- the exact
      // opposite of the explicit-action-required bar this feature is
      // held to. Revocation is deliberately out of scope for this
      // submission path; it belongs with the "edit my existing guild's
      // settings" entry point already named as follow-up work in the
      // Layer 1 design audit (finding #31), tracked as mentat#312, rather
      // than being inferred here. A checked box with no secret is a
      // no-op, not an error -- the operator hasn't finished the
      // Core-side steps yet.
      const wantsStatsSharing = statsSharingEnabled === "on" || statsSharingEnabled === "true" || statsSharingEnabled === true;
      const trimmedStatsPushSecret = typeof statsPushSecret === "string" ? statsPushSecret.trim() : "";
      if (wantsStatsSharing && trimmedStatsPushSecret) {
        setGuildStatsSharingSecret(db, guildId, trimmedStatsPushSecret);
        logInfo("setup.stats_sharing_enabled", { guildId });
      }

      // Issue #207 (Req 24): do NOT log consoleUrl — even scheme-stripped
      // it identified each tenant's console host/IP:port. guildId is
      // enough for correlation.
      logInfo("setup.guild_configured", { guildId, guildName });

      // #213/U4's original hard "must map Admin or Owner" validation is
      // gone (issue #238 removed the lockout it guarded against -- the real
      // owner always has access now), but a zero-role setup is still worth
      // a visible, non-blocking signal: defense-in-depth in case a future
      // regression in guild-ownership resolution ever ships alongside a
      // guild with no role mappings as a fallback. This does not gate
      // registration.
      if (!moderatorRoleId && !adminRoleId && !observerRoleId) {
        logInfo("setup.zero_roles_configured", { guildId });
      }

      // Issue #198: redirect with the guild id ONLY — the success page
      // looks the stored name up from the DB, so no attacker-chosen (or
      // double-decoded) display text ever rides the query string.
      // mentat#330: also carry a single-use handoff token, so
      // /setup/success can't be used to enumerate any registered guild's
      // real name/stats-sharing status by an unauthenticated caller who
      // merely knows its guildId.
      const successToken = issueSetupSuccessToken(guildId);
      res.redirect(`/setup/success?guildId=${encodeURIComponent(guildId)}&token=${successToken}`);
    } catch (err) {
      // #214/U7: styled error page for the browser flow, not raw JSON.
      // mentat#333: err.message was previously shown verbatim on this
      // unauthenticated-reachable page -- log the real error server-side,
      // show a generic message to the caller.
      logError("setup.register_failed", err);
      errorPage(res, 500, "Setup Failed",
        "Something went wrong while saving your configuration. Use your browser's Back button to return to the form and try again.");
    }
   });

   // GET /setup/success — Display success page after guild configuration.
   // Issue #198: the display name comes from the DB (looked up by guild
   // id), never from the query string — the old version both rendered
   // attacker-chosen query text on an unauthenticated page and called
   // decodeURIComponent() on a value Express had already percent-decoded
   // (URIError → 500 for any guild name containing a literal '%').
   app.get("/setup/success", (req, res) => {
     const { guildId, token } = req.query;
     // mentat#330: only the browser that just completed /setup/register
     // (holding the single-use token from its own redirect) sees the real
     // guild name/stats-sharing status -- anyone else gets a generic page,
     // not an unauthenticated enumeration oracle keyed on a guessable guildId.
     const authorized = guildId ? consumeSetupSuccessToken(guildId, token) : false;
     const guild = authorized ? getGuild(db, guildId) : null;
     const displayName = guild?.guild_name || "Your server";
     const statsSharing = authorized ? getGuildStatsSharingStatus(db, guildId) : { enabled: false };

     const body = `
       <div class="success-page">
         <div class="success-icon">✓</div>
         <h1 style="font-size: 28px; margin-bottom: 12px; color: var(--success);">Setup Complete!</h1>
         <p style="color: var(--parchment-dark); font-size: 16px; margin-bottom: 20px;">
           <strong>${esc(displayName)}</strong> is now connected to Mentat.
         </p>
         <div class="panel" style="max-width: 500px; margin: 0 auto 20px;">
           <h2>What's next?</h2>
           <ol style="text-align: left; color: var(--text-light); line-height: 1.8; margin-left: 20px;">
             <li>Go back to Discord</li>
             <li>Assign Discord roles to the four permission tiers (Player, Moderator, Admin, Owner)</li>
             <li>Run <code>/dune core help</code> to see available commands</li>
             <li>Run <code>/dune server status</code> to verify connection to your console</li>
             <li>Live stats sharing: ${statsSharing.enabled ? "enabled — your server's numbers will appear on the public site once your console's first push arrives" : "not enabled"}</li>
           </ol>
         </div>
         <p style="color: var(--muted); font-size: 13px; margin-top: 24px;">
           ${isEncryptionConfigured()
             ? "Your adapter token is encrypted at rest. You can now use slash commands in Discord."
             : "Your adapter token is stored on the bot host (the operator has not configured at-rest encryption — <code>ACP_SECRETS_KEY</code>). You can now use slash commands in Discord."}
         </p>
       </div>`;

     res.send(renderPage("Setup Complete", body, {
       heading: "Dune: Awakening Docker — Mentat",
       hero: true,
       glow: true
     }));
   });

   // ── Health / Stats ────────────────────────────────────────────────

  app.get("/health", (req, res) => {
    res.json({ ok: true, service: "mentat-setup" });
  });

  app.get("/api/version", (_req, res) => {
    res.set("Cache-Control", "public, max-age=3600");
    res.json({ version: PKG_VERSION, name: "mentat" });
  });

  app.get("/api/live-stats", (req, res) => {
    try {
      const stats = getStatsSnapshot();
      if (!stats) {
        return res.status(503).json({ error: "No stats collected yet" });
      }
      res.set("Cache-Control", "public, max-age=120");
      res.json(stats);
    } catch (err) {
      res.status(500).json({ error: "Stats snapshot unavailable", details: err.message });
    }
  });

  // POST /api/stats/push (mentat#276): each opted-in operator's own Core
  // console pushes its own aggregate live stats here, replacing the
  // broken synthetic-actor pull this route's sibling function
  // (statsPusher.js's fetchAggregate()) used to attempt against Core's
  // admin-tier ops:activity/ops:resources routes. See the Layer 1
  // Eight-Hats design audit (issue comment on mentat#276) for the full
  // rationale behind every decision in this handler.
  //
  // Auth failure (unknown guild_id, a known guild that never opted in, or
  // a genuinely wrong secret) always returns the exact same 401 body --
  // see verifyGuildStatsPushSecret() in database.js for the matching
  // constant-cost comparison. This route deliberately does NOT reuse
  // alertRelayToken()/the fail-open pattern above: unlike
  // /api/alerts/relay, there is no existing deployment to stay backward
  // compatible with, so this is fail-closed from day one, scoped per
  // guild rather than one global token.
  app.post("/api/stats/push", express.json(), (req, res) => {
    const rawGuildId = req.body?.guildId;
    const guildId = typeof rawGuildId === "string" ? rawGuildId : "";
    const authHeader = req.get("authorization") || "";
    const providedSecret = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";

    // Global rate limit is checked/recorded BEFORE the auth check touches
    // the DB — this is what actually bounds the synchronous lookup+decrypt
    // cost every request pays regardless of whether its credential turns
    // out to be valid (Layer 1 Architect/Security Architect audit findings
    // C1/#3). Safe to record pre-auth: this bucket has no guild_id key, so
    // it can't be aimed at a specific victim guild.
    const globalResult = recordGlobalStatsPushAttempt();
    if (!globalResult.allowed) {
      res.set("Retry-After", String(globalResult.retryAfterSeconds));
      return res.status(429).json({ error: "rate_limited" });
    }

    if (!verifyGuildStatsPushSecret(db, guildId, providedSecret)) {
      return res.status(401).json({ error: "unauthorized" });
    }

    // Per-guild rate limit is only ever recorded AFTER auth has already
    // succeeded (Layer 2 /code-review high finding, mentat#276) — guild_id
    // arrives unauthenticated in the request body, and Discord guild IDs
    // are public, not secret. Recording this bucket pre-auth (as an
    // earlier version of this route did) would let anyone who merely
    // knows a victim guild's ID exhaust that specific guild's quota with
    // zero valid credentials, denying its real console's own legitimate
    // pushes. See statsPushRateLimit.js's module comment for the full
    // rationale.
    const guildResult = recordGuildStatsPushAttempt(guildId);
    if (!guildResult.allowed) {
      res.set("Retry-After", String(guildResult.retryAfterSeconds));
      return res.status(429).json({ error: "rate_limited" });
    }

    const { playersOnline, spiceFields, sietches } = req.body || {};
    const accepted = upsertGuildStatsSnapshot(guildId, { playersOnline, spiceFields, sietches });
    if (!accepted) {
      // Non-numeric/negative/absurd field — rejected without touching the
      // previous snapshot value (Layer 1 Security Architect finding #4).
      return res.status(400).json({ error: "invalid_payload" });
    }

    // nextPushSeconds mirrors publicDirectory.js's nextHeartbeatSeconds
    // mechanism (Layer 1 Network audit finding #20) so a future
    // load-based adjustment doesn't require a new field on every
    // already-deployed Core instance. Fixed for now.
    res.json({ ok: true, nextPushSeconds: 90 });
  });

  // GET /api/consoles/capabilities (mentat#519): which console control
  // features this service has. An older service answers 404. The answer is the
  // same for every caller, so it needs no signature.
  app.get("/api/consoles/capabilities", requireProxySecretFailClosed(), (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(consoleCapabilities());
  });

  // Signed console control routes (mentat#519). One instance, so they share
  // their rate limits.
  const controlAuth = createConsoleControlAuth(db);
  app.get("/api/consoles/:guildId/registration", ...controlAuth({ allowUnregistered: true }), createRegistrationReadHandler(db));
  app.post("/api/consoles/:guildId/unregister", ...controlAuth({ allowUnregistered: true }), createUnregisterHandler(db, { client: config.discordClient }));
  // Not the POST on the same path further down, which older consoles use.
  app.put("/api/consoles/:guildId/roles", ...controlAuth(), createRolesHandler(db, { client: config.discordClient }));

  // POST /api/consoles/register (mentat#316, hosted-bot OAuth registration
  // design, Task 11) -- Core's console calls this directly (never through
  // the mentat-link reverse proxy, see the requireProxySecret exemption
  // comment above) to register itself to a Discord guild, forwarding a
  // Discord OAuth access token alongside its claimed guildId. The route
  // itself does no authorization logic at all -- verifyAndRegisterConsole()
  // in consoleRegistration.js owns the entire accept/reject/register
  // decision, including the load-bearing independent re-verification of
  // guild ownership against Discord's own API. This handler's only job is
  // translating that function's `reason` into an HTTP status and a
  // deliberately generic error message that doesn't distinguish "bad
  // token" from "token valid but wrong guild" to the caller.
  app.post("/api/consoles/register", async (req, res) => {
    try {
      // Fix-round-1 Important #1: req.body is `undefined`, not `{}`, for any
      // POST whose Content-Type isn't application/json (missing header,
      // text/plain, etc) under this express.json() setup -- an unguarded
      // destructure here threw a 500 BEFORE verifyAndRegisterConsole (and
      // therefore recordGlobalConsoleRegistrationAttempt) ever ran, making
      // this entire request class invisible to the endpoint's global
      // rate-limit ceiling. `|| {}` matches the existing precedent at
      // `/api/stats/push` (`req.body?.guildId` / `req.body || {}` above) and
      // ensures a malformed-body request still falls through to the normal
      // validation/rate-limit path instead of short-circuiting past it.
      const { guildId, discordAccessToken, consoleUrl, adapterToken, controlKey } = req.body || {};
      // Layer 2 audit finding (QA hat): config.fetchImpl wasn't forwarded
      // here even though it already is for the OLD /setup portal routes in
      // this same file (see fetchImpl at the top of createSetupServer) --
      // no production behavior change (config.fetchImpl is never set
      // outside tests, and an explicit `undefined` still falls through to
      // verifyGuildOwnership()'s own `fetchImpl = globalThis.fetch`
      // default), but without this a test could never mock Discord's API
      // to exercise this route's success/rejection paths end to end.
      const result = await verifyAndRegisterConsole(db, { guildId, discordAccessToken, consoleUrl, adapterToken, controlKey }, { lookupImpl: config.lookupImpl, fetchImpl: config.fetchImpl });
      if (!result.ok) {
        // mentat#328: an invalid_console_url rejection is a 400 (the
        // request itself is malformed/unsafe), never a 403 -- unlike every
        // other rejection reason here, it says nothing about whether the
        // caller actually owns the guild, so the generic ownership-failure
        // copy below would be actively misleading.
        if (result.reason === "invalid_console_url") {
          return res.status(400).json({ error: result.message });
        }
        const keyProblem = CONTROL_KEY_PROBLEMS[result.reason];
        if (keyProblem) return res.status(keyProblem.status).json({ error: keyProblem.error });
        if (result.reason === "unregistered_meanwhile") {
          return res.status(409).json({ error: "This server was unregistered while the registration was being checked. Try connecting again." });
        }
        const status = result.reason === "rate_limited" ? 429 : result.reason === "discord_unreachable" ? 502 : 403;
        // Minor finding (Layer 3 integration review): match the existing
        // Retry-After precedent 2 routes up (/api/stats/push, above) and in
        // steamLinkServer.js -- the rate limiter already computed this
        // value, so surface it rather than making a rate-limited caller
        // guess.
        if (status === 429 && result.retryAfterSeconds) {
          res.set("Retry-After", String(result.retryAfterSeconds));
        }
        return res.status(status).json({ error: "Could not verify you own that Discord server -- please try connecting again." });
      }
      return res.status(200).json(controlKey === undefined ? { ok: true } : { ok: true, controlKeyAccepted: true });
    } catch (err) {
      logError("console_registration.route_error", err, {});
      return res.status(500).json({ error: "Registration failed unexpectedly." });
    }
  });

  // POST /api/consoles/auto-invite/start (mentat#343, Phase 1 of the
  // hosted-bot auto-invite design, dune-awakening-selfhost-docker#832 --
  // docs/design/hosted-bot-auto-invite-and-role-picker-l1-design-2026-09-10.md
  // §4.1/§4.4). Stages a pending session bridging Core's request to
  // Discord's redirect back to /auto-invite/callback below. Deliberately
  // does NOT authenticate the caller as a legitimate Core install beyond
  // this fail-closed proxy-secret check + the shared global rate limiter
  // -- per design doc issue #844's own analysis, mentat-link's proxy
  // blindly forwards any request it receives, so this check alone proves
  // only that a request passed through mentat-link's infrastructure, not
  // caller legitimacy. The real defense against abuse is the
  // owner-confirmation gate a later phase adds downstream of
  // /auto-invite/callback, not authentication on this route.
  app.post("/api/consoles/auto-invite/start", requireProxySecretFailClosed(), async (req, res) => {
    try {
      const globalCheck = recordGlobalConsoleRegistrationAttempt();
      if (!globalCheck.allowed) {
        res.set("Retry-After", String(globalCheck.retryAfterSeconds));
        return res.status(429).json({ error: "rate_limited" });
      }

      const { consoleUrl, adapterToken, controlKey } = req.body || {};
      if (typeof consoleUrl !== "string" || consoleUrl.length === 0) {
        return res.status(400).json({ error: "consoleUrl is required" });
      }
      if (typeof adapterToken !== "string" || adapterToken.length === 0) {
        return res.status(400).json({ error: "adapterToken is required" });
      }
      const keyProblem = CONTROL_KEY_PROBLEMS[controlKeyProblem(controlKey, adapterToken)];
      if (keyProblem) return res.status(keyProblem.status).json({ error: keyProblem.error });

      // mentat#328: reject a consoleUrl that resolves to a private,
      // loopback, or link-local/metadata address before it's ever staged --
      // matching the identical check the old /setup portal path already
      // has (see that route's own #328 comment). validateConsoleUrl()
      // throws with a caller-safe message on rejection.
      let state;
      try {
        state = await stageAutoInviteSession({ consoleUrl, adapterToken, controlKey }, { lookupImpl: config.lookupImpl });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
      return res.status(200).json(controlKey === undefined ? { state } : { state, controlKeyAccepted: true });
    } catch (err) {
      logError("auto_invite.start_route_error", err, {});
      return res.status(500).json({ error: "Could not start the connection." });
    }
  });

  // GET /api/consoles/auto-invite/callback -- Discord's own redirect
  // target after the operator approves the combined bot-invite +
  // identify-guilds consent screen. Exempt from requireProxySecret (see
  // the exemption list above) since Discord's browser-mediated redirect
  // can never carry that header.
  //
  // Phase 1 stops at staging a pendingOwnerConfirmation record on success
  // -- the actual upsertGuild() write only happens from a later phase's
  // owner-confirmation gate, on an explicit Confirm.
  //
  // NOTE: Phase 1 returns the raw result as JSON rather than the signed
  // mentat-link bounce-page redirect the design doc's finished flow calls
  // for (§4.1/§4.4) -- that redirect requires a later phase's HMAC-signing
  // machinery on mentat-link's side, which does not exist yet. This is
  // Phase 1's own, deliberately narrower scope: prove the staging logic is
  // correct in isolation before wiring it to the signed-redirect phase.
  // mentat#343 Phase 3 -- a deliberate, documented interpretation of the
  // design doc's sequence diagram: the signed redirect toward mentat-link's
  // bounce page fires IMMEDIATELY once staging (verify ownership, create
  // the pendingOwnerConfirmation) succeeds -- NOT after the owner actually
  // clicks Confirm. The doc's own diagram places the "M-->>ML: signed
  // redirect" arrow after the owner-confirmation `rect` block, which read
  // literally would mean holding this HTTP response open for up to the
  // 15-minute confirmation window. That's incompatible with real,
  // already-shipped infrastructure this flow runs through:
  // mentat-link's proxyRequest() aborts any backend call after 15 SECONDS
  // (functions/_lib/reverseProxy.js's `AbortSignal.timeout(15_000)`), and
  // Cloudflare Pages Functions have their own execution-time ceiling far
  // below 15 minutes regardless. Held open, this request would 502 long
  // before any real owner could act on a DM.
  //
  // Reframed: `ok: true` on this redirect means "a connection request was
  // successfully staged and the verified owner has been notified," NOT
  // "the guild is now connected." Core's own wizard UI (a later phase)
  // must show a "waiting for owner confirmation, check Discord" state on
  // this outcome, not treat it as final success. This is a documented
  // engineering judgment call, not an oversight -- flag it explicitly in
  // any Layer 2 audit of this route rather than assuming the diagram's
  // literal ordering was already implemented.
  app.get("/api/consoles/auto-invite/callback", async (req, res) => {
    try {
      const { code, state, guild_id: guildId, error } = req.query || {};
      const result = await handleAutoInviteCallback(
        { code, state, guildId, error },
        {
          clientId: config.discordClientId,
          clientSecret: config.discordClientSecret,
          redirectUri: config.autoInviteRedirectUri,
          fetchImpl
        }
      );
      // On successful staging, hand off to the owner-confirmation gate --
      // DM the verified owner, schedule the active timeout. discordClient
      // is the live discord.js Client (wired in via config.discordClient,
      // matching createSteamLinkServer()'s own client-passing convention)
      // -- absent in tests that don't need it, in which case the DM step
      // is skipped rather than crashing the response (the pending record
      // still exists either way; a missing client here is a test/config
      // gap, not a reason to fail the whole redirect the operator's
      // browser is waiting on).
      if (result.ok && config.discordClient) {
        notifyOwnerOfPendingConfirmation(config.discordClient, {
          db,
          confirmationId: result.confirmationId,
          guildId: result.guildId,
          guildName: result.guildName,
          consoleUrl: result.consoleUrl,
          ownerId: result.ownerId,
          supersededConfirmationId: result.supersededConfirmationId
        }).catch((err) => {
          logError("auto_invite.notify_owner_failed", err, { guildId: result.guildId });
        });
      }

      const signed = signAutoInviteRedirect({
        consoleUrl: result.consoleUrl,
        state: result.state,
        ok: result.ok,
        guildName: result.guildName,
        reason: result.reason,
        reclaimed: false,
        confirmationId: result.confirmationId
      });
      const returnUrl = new URL(`${config.autoInviteReturnBaseUrl}/api/consoles/auto-invite/return`);
      for (const [key, value] of Object.entries(signed)) {
        returnUrl.searchParams.set(key, String(value));
      }
      return res.redirect(302, returnUrl.toString());
    } catch (err) {
      logError("auto_invite.callback_route_error", err, {});
      // signAutoInviteRedirect() itself throws when MENTAT_PROXY_SHARED_SECRET
      // is unconfigured (Layer 2 audit finding, CRITICAL -- see that
      // function's own comment) -- this second try/catch exists so THAT
      // failure mode doesn't itself throw uncaught here, which would
      // otherwise crash this handler with a raw Express error page instead
      // of a clean response. There is no safe signed redirect to issue at
      // all in that case; fail with a plain, generic error rather than
      // attempting to sign anything.
      try {
        const signed = signAutoInviteRedirect({ state: req.query?.state, ok: false, reason: "internal_error" });
        const returnUrl = new URL(`${config.autoInviteReturnBaseUrl}/api/consoles/auto-invite/return`);
        for (const [key, value] of Object.entries(signed)) {
          returnUrl.searchParams.set(key, String(value));
        }
        return res.redirect(302, returnUrl.toString());
      } catch (signingErr) {
        logError("auto_invite.callback_signing_unavailable", signingErr, {});
        return res.status(503).json({ error: "The hosted-bot connection service is temporarily unavailable. Please try again later." });
      }
    }
  });

  // GET /api/consoles/auto-invite/confirmation-status -- Phase 2b
  // (dune-awakening-selfhost-docker#876, design doc §13, mentat#355). Poll
  // target for Core's wizard while it shows "waiting for owner": Core
  // never learns any other way whether/when the Discord owner actually
  // confirmed, per this design's own round-4 finding. requireProxySecretFailClosed
  // matches /auto-invite/start's posture above -- same accepted-risk
  // framing (proves the request passed through mentat-link, not caller
  // identity), acceptable here for the same reason: the only party able to
  // construct a valid poll is one already holding a confirmationId (a
  // 128-bit random value). Layer 2 audit correction: confirmationId is now
  // ALSO carried in the signed redirect query string reaching the operator's
  // browser (issue #890's re-check) -- it can in principle leak via browser
  // history or an access log, not just "inside a Discord DM." The response
  // this route returns is still deliberately minimal (status + a guild name/
  // id, no tokens) even under that broader exposure model, matching this
  // design's existing "acceptable, low-sensitivity read" framing for
  // /auto-invite/start. Rate-limited via a DEDICATED bucket (issue #886's
  // Layer 2 audit finding), NOT the shared /start bucket -- unlike a
  // one-shot registration call, this route is designed to be polled
  // repeatedly for the full owner-confirmation window; sharing the bucket
  // sized for one-shot calls would let sustained legitimate polling starve
  // an unrelated operator's brand-new /auto-invite/start attempt.
  app.get("/api/consoles/auto-invite/confirmation-status", requireProxySecretFailClosed(), (req, res) => {
    const globalCheck = recordGlobalConfirmationStatusAttempt();
    if (!globalCheck.allowed) {
      res.set("Retry-After", String(globalCheck.retryAfterSeconds));
      return res.status(429).json({ error: "rate_limited" });
    }
    const confirmationId = typeof req.query?.confirmationId === "string" ? req.query.confirmationId : "";
    if (!confirmationId) {
      return res.status(400).json({ error: "confirmationId is required" });
    }
    return res.status(200).json(getPendingOwnerConfirmationStatus(confirmationId));
  });

  // mentat#343+ Phase 5 (design doc §4.3/§4.4/§4.7): the role-name picker's
  // read + write endpoints. Auth is the guild's own `adapterToken` --
  // NOT a new credential, the same one Core already holds locally for
  // this specific guild (it minted it) and already legitimately presents
  // to mentat, used here in the direction Core actually needs (proving
  // "I am the console that registered THIS guild"). requireProxySecret's
  // existing global middleware (see the top of this function) already
  // covers the hop-level defense-in-depth layer for these routes -- they
  // are deliberately NOT in that middleware's exemptPaths list.
  //
  // mentat#339 design-doc-round-2 re-fix: an earlier draft of this design
  // dropped adapterToken from this route's auth entirely (reasoning:
  // reusing it here would double a leak's blast radius) -- that reasoning
  // was directionally right but led to the WRONG fix; using the SAME
  // credential in the direction Core already legitimately holds it for
  // does not expand its blast radius at all. See the design doc's own
  // §4.3 for the full round-1-regression history.
  function guildAdapterTokenMatches(req, guildId) {
    const authHeader = req.get("authorization") || "";
    const providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!providedToken) return false;
    const guild = getGuild(db, guildId);
    if (!guild || !guild.adapter_token) return false;
    return constantTimeStringsEqual(providedToken, guild.adapter_token);
  }

  app.get("/api/consoles/:guildId/roles", async (req, res) => {
    try {
      const { guildId } = req.params;
      if (!guildAdapterTokenMatches(req, guildId)) {
        return res.status(401).json({ error: "Unauthorized — missing or invalid adapter token for this guild." });
      }

      // Reads the bot's own already-connected discord.js gateway cache --
      // NO Discord REST call, zero extra rate-limit cost (matches
      // rbac.js's resolveGuildOwnerId() precedent for reading guild-level
      // state this same way). config.discordClient may be absent in a
      // test/config context that doesn't need it -- treated the same as
      // "guild not in cache" (cacheStale fallback), not a crash.
      const guild = config.discordClient?.guilds?.cache?.get(guildId);
      if (!guild) {
        return res.status(200).json({ roles: [], cacheStale: true });
      }
      const roles = [...guild.roles.cache.values()]
        .filter((role) => role.id !== guildId) // exclude the @everyone role (its id always equals the guild id)
        .map((role) => ({ id: role.id, name: role.name, color: role.hexColor, position: role.position }));
      return res.status(200).json({ roles });
    } catch (err) {
      logError("guild_roles.get_route_error", err, {});
      return res.status(500).json({ error: "Could not load this server's roles." });
    }
  });

  app.post("/api/consoles/:guildId/roles", async (req, res) => {
    try {
      const { guildId } = req.params;
      if (!guildAdapterTokenMatches(req, guildId)) {
        return res.status(401).json({ error: "Unauthorized — missing or invalid adapter token for this guild." });
      }

      // Wire contract uses playerRoleIds (matching the existing
      // discordAdapterSettingsApi.enable() convention at the Core↔mentat
      // boundary) -- translated to observer internally via
      // rbac.js's ROLE_TYPE_LABELS mapping (player <-> observer), not a
      // newly-invented naming scheme.
      const { playerRoleIds, moderatorRoleIds, adminRoleIds } = req.body || {};
      const toArray = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === "string" && v.length > 0) : []);
      const submission = {
        observerRoleIds: toArray(playerRoleIds),
        moderatorRoleIds: toArray(moderatorRoleIds),
        adminRoleIds: toArray(adminRoleIds)
      };

      // Layer 2 audit finding (mentat#353): replaceGuildRoleMapping()
      // (guildRoles.js) does the conflict check AND the write atomically,
      // inside one transaction against one read of current state -- an
      // earlier version of this route called findRoleTierConflict() here
      // separately, then applyGuildRoleMapping() (which re-checks
      // internally), a real TOCTOU race between two concurrent requests
      // for the same guild, plus a redundant duplicate DB read. It also
      // does a FULL-STATE diff (mentat#352): a role previously mapped but
      // absent from this submission is now actually removed, not left
      // silently retained -- the actual semantic a multi-select picker's
      // Save action needs, distinct from the old /setup portal's
      // reassignment-only applyGuildRoleMapping() above.
      const result = replaceGuildRoleMapping(db, guildId, submission);
      if (!result.ok) {
        return res.status(409).json({ conflict: result.conflict });
      }

      return res.status(200).json({ applied: true });
    } catch (err) {
      logError("guild_roles.post_route_error", err, {});
      return res.status(500).json({ error: "Could not save the role configuration." });
    }
  });

  // Alertmanager → Discord webhook relay. Receives firing/resolved alerts
  // from Prometheus's Alertmanager, reformats into Discord embeds, and posts
  // to the configured DUNE_ALERT_WEBHOOK_URL. If no webhook URL is configured,
  // the endpoint accepts the payload but takes no action (idempotent, safe).
  app.post("/api/alerts/relay", express.json(), async (req, res) => {
    const expectedToken = alertRelayToken();
    if (expectedToken) {
      const authHeader = req.get("authorization") || "";
      const providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (!constantTimeStringsEqual(providedToken, expectedToken)) {
        logError("alerts_relay.unauthorized", new Error("Missing or invalid bearer token"), {
          remote: req.ip,
          hasAuthHeader: Boolean(authHeader)
        });
        return res.status(401).json({ error: "Unauthorized — missing or invalid bearer token." });
      }
    } else {
      // Opt-in/backward-compatible (issue #167): logged loudly on every
      // request rather than silently, so an operator who hasn't yet set
      // DUNE_ALERT_RELAY_TOKEN sees this in their logs, but existing
      // deployments are not broken the moment this ships.
      logInfo("alerts_relay.unauthenticated_request_allowed", {
        remote: req.ip,
        warning: "DUNE_ALERT_RELAY_TOKEN is not set -- this endpoint accepts unauthenticated requests. See issue #167."
      });
    }

    const payload = req.body;
    if (!payload || !payload.alerts || !Array.isArray(payload.alerts)) {
      return res.status(400).json({ error: "Invalid Alertmanager payload — expected {alerts: [...]}" });
    }

    // mentat#469: when DUNE_ALERT_RELAY_CHANNEL_ID is set and the bot's own
    // Discord client is available, post as Mentat (Sahir Venn's voice, random
    // quote, persona footer) instead of through a webhook. With it unset the
    // webhook path below is unchanged, so existing deployments are unaffected.
    const relayChannelId = process.env.DUNE_ALERT_RELAY_CHANNEL_ID;
    const originalTotal = payload.alerts.length;
    let botPosted = 0;
    if (relayChannelId && config.discordClient) {
      // Posts made as the bot carry Mentat's identity, so unlike the webhook path (open until a token is set, for
      // backward compatibility) they REQUIRE the relay token: no token, no bot posts.
      if (!expectedToken) {
        return res.status(503).json({ ok: false, error: "DUNE_ALERT_RELAY_TOKEN must be set before alerts can be posted as the bot." });
      }
      const outcome = await postAlertsAsBot({ client: config.discordClient, channelId: relayChannelId, alerts: payload.alerts });
      botPosted = outcome.posted;
      if (outcome.unposted.length === 0) {
        return res.json({ ok: true, total: originalTotal, relayed: originalTotal, skipped: 0, via: "bot" });
      }
      if (!process.env.DUNE_ALERT_WEBHOOK_URL) {
        // Answer 200 when some alerts did post: a non-2xx makes Alertmanager resend the whole batch and duplicate them.
        if (botPosted > 0) return res.json({ ok: true, total: originalTotal, relayed: botPosted, skipped: outcome.unposted.length, via: "bot" });
        return res.status(502).json({ ok: false, error: "Discord relay failed" });
      }
      // The bot could not post (missing permission, channel gone): send what is left through the webhook instead of losing it.
      payload.alerts = outcome.unposted;
    }

    const webhookUrl = process.env.DUNE_ALERT_WEBHOOK_URL;
    // Send in batches of 10 embeds (Discord limit per message)
    const EMBED_LIMIT = 10;
    let fired = 0;

    try {
      for (let i = 0; i < payload.alerts.length; i += EMBED_LIMIT) {
        const batch = payload.alerts.slice(i, i + EMBED_LIMIT);
        const embeds = batch.map(function alertToEmbed(alert) {
          const firing = alert.status === "firing";
          return {
            title: `${firing ? "🔥" : "✅"} ${alert.labels.alertname}`,
            description: alert.annotations.description || alert.annotations.summary || "",
            color: alert.labels.severity === "critical" ? 0xe74c3c : 0xf39c12,
            fields: [
              { name: "Instance", value: alert.labels.instance || "unknown", inline: true },
              { name: "Severity", value: alert.labels.severity || "unknown", inline: true },
              { name: firing ? "Firing since" : "Resolved at", value: alert.startsAt, inline: false }
            ],
            timestamp: alert.startsAt
          };
        });

        if (webhookUrl) {
          const discordPayload = JSON.stringify({ embeds });
          const hookResponse = await fetch(webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: discordPayload
          });
          // A webhook that answers 4xx/5xx (deleted, rotated, rate limited) did not deliver: say so, so Alertmanager retries.
          if (!hookResponse.ok) throw new Error(`Discord webhook answered ${hookResponse.status}`);
          fired += batch.length;
        }
      }

      res.json({
        ok: true,
        total: originalTotal,
        relayed: fired + botPosted,
        skipped: payload.alerts.length - fired,
        webhookConfigured: Boolean(webhookUrl)
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: err.message || "Discord relay failed" });
    }
  });

  // mentat#469: a monitoring job on the game server pushes structured status;
  // the bot renders it in Sahir Venn's voice and keeps one live message
  // current. Off unless DUNE_STATUS_RELAY_TOKEN[_FILE] and
  // DUNE_STATUS_CHANNEL_ID are set; bearer-token auth like /api/alerts/relay.
  app.post("/api/status/relay", createStatusRelayHandler({ client: config.discordClient, db }));

  // GET /api/commands — public command registry for the landing page and docs.
  // Returns all command groups with names, descriptions, and required roles.
  // Used by acp-landing to auto-generate the command reference accordion, so
  // it can never drift from the actual bot implementation.
  app.get("/api/commands", async (_req, res) => {
    try {
      const { getCommandRegistry } = await import("./commands.js");
      res.json(getCommandRegistry());
    } catch (err) {
      res.status(500).json({ error: "Failed to load command registry", details: err.message });
    }
  });

  // Layer 3 integration review Important #1 (a second rate-limiter bypass,
  // beyond fix-round-1's `req.body || {}` guard above): a POST to
  // /api/consoles/register WITH a correct `Content-Type: application/json`
  // header but a genuinely malformed body (e.g. `{not json`) throws inside
  // the global `express.json()` middleware registered near the top of this
  // function, BEFORE this route's own handler -- and therefore
  // verifyAndRegisterConsole()/recordGlobalConsoleRegistrationAttempt() --
  // ever runs. That request class was previously invisible to this
  // endpoint's global rate-limit ceiling, exactly like the missing-
  // Content-Type case fix-round-1 already fixed. A /code-review high pass
  // found this handler's original check (matching only `entity.parse.failed`)
  // missed a second body-parser failure mode with the exact same
  // rate-limit-bypass consequence: an oversized body (over express.json()'s
  // default 100kb limit) is raised by raw-body as `entity.too.large`, not
  // `entity.parse.failed` -- now covered by the same handler. Scoped to
  // exactly this one route by checking req.path: every other route's
  // body-parsing-error handling (including Express's own default
  // stack-trace-leaking error page, tracked separately as mentat#318) is
  // deliberately left untouched -- this is not a general app-wide
  // error-handling change.
  // Registered last so Express's error-dispatch (which walks forward
  // through the middleware stack from wherever `next(err)` was called)
  // finds it after express.json() near the top of this function.
  app.use((err, req, res, next) => {
    const isBodyParsingFailure = err && (err.type === "entity.parse.failed" || err.type === "entity.too.large");
    if (isBodyParsingFailure && req.path === "/api/consoles/register") {
      const result = recordGlobalConsoleRegistrationAttempt();
      if (!result.allowed) {
        res.set("Retry-After", String(result.retryAfterSeconds));
        return res.status(429).json({ error: "Could not verify you own that Discord server -- please try connecting again." });
      }
      return res.status(400).json({ error: "Could not verify you own that Discord server -- please try connecting again." });
    }
    // mentat#343, Layer 2 audit finding: a malformed/oversized JSON body
    // is caught by express.json() BEFORE Express ever matches a route --
    // meaning it skips every route-specific middleware, including this
    // route's own requireProxySecretFailClosed() check, and lands here
    // instead. Without this branch, an attacker could flood
    // /auto-invite/start with malformed bodies to bypass BOTH the
    // fail-closed proxy-secret gate (issue #844's whole point) AND the
    // global rate limiter uncounted -- exactly the same bug class the
    // /api/consoles/register branch above already fixes, now extended to
    // this route. The fail-closed check runs FIRST, matching what the
    // route's own middleware chain would have enforced for a well-formed
    // request.
    if (isBodyParsingFailure && req.path === "/api/consoles/auto-invite/start") {
      if (!proxySecretValidFailClosed(req)) {
        return res.status(403).json({ error: "Forbidden" });
      }
      const result = recordGlobalConsoleRegistrationAttempt();
      if (!result.allowed) {
        res.set("Retry-After", String(result.retryAfterSeconds));
        return res.status(429).json({ error: "rate_limited" });
      }
      return res.status(400).json({ error: "consoleUrl and adapterToken are required" });
    }
    // Console requests about one guild (mentat#519): no stack trace to the
    // caller and no piece of the body in the log. These fail before any
    // signature check, so the answer is the same for every guild.
    if (err?.status >= 400 && err.status < 500 && /^\/api\/consoles\/\d+\//i.test(req.path)) {
      return res.status(err.status).json({ error: { code: "invalid_request", message: "The request body could not be read." } });
    }
    return next(err);
  });

  return app;
}
