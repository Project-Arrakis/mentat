// GET /api/consoles/:guildId/registration (mentat#523): what this service holds
// for the signing console's server. Contract: docs/multi-tenant-design.md,
// "Registration read".
import { getConsoleRegistration, getGuildRoleIds } from "./database.js";
import { consoleUrlMatches, controlError, controlUnavailable } from "./consoleControlAuth.js";
import { roleMappingHash } from "./guildRoles.js";
import { logError } from "./logger.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

// `control` is req.consoleControl. keyMatches says whether the key that signed
// this request belongs to the current registration; it is false only when that
// registration is gone and its tombstone answers.
function describeRegistration(db, { guildId, unregistered }) {
  if (unregistered) {
    return {
      status: "unregistered", keyMatches: false, roleMappingHash: null,
      updatedAt: new Date(unregistered.unregisteredAtMs).toISOString()
    };
  }
  const { status, updated_at: updatedAt } = getConsoleRegistration(db, guildId);
  return {
    status,
    keyMatches: true,
    roleMappingHash: roleMappingHash({
      playerRoleIds: getGuildRoleIds(db, guildId, "observer"),
      moderatorRoleIds: getGuildRoleIds(db, guildId, "moderator"),
      adminRoleIds: getGuildRoleIds(db, guildId, "admin")
    }),
    updatedAt: new Date(`${updatedAt.replace(" ", "T")}Z`).toISOString() // SQLite's datetime('now') is UTC
  };
}

export function createRegistrationReadHandler(db) {
  return (req, res) => {
    const { guildId } = req.consoleControl;
    try {
      const { consoleUrlHash } = req.query;
      if (typeof consoleUrlHash !== "string" || !SHA256_PATTERN.test(consoleUrlHash)) {
        return controlError(res, 400, "invalid_request", "consoleUrlHash is required, once, as 64 lower-case hex digits.");
      }
      if (!consoleUrlMatches(db, req.consoleControl, consoleUrlHash)) {
        return controlError(res, 409, "console_mismatch", "This server is registered with another console URL.");
      }
      return res.json(describeRegistration(db, req.consoleControl));
    } catch (err) {
      logError("console_registration_read.failed", err, { guildId });
      return controlUnavailable(res);
    }
  };
}
