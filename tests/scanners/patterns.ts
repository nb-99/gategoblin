import { createHash } from "node:crypto";

// Build nonfunctional examples at runtime so reports can identify a case by rule.
const digest = createHash("sha256").update("fixture-benchmark").digest("hex");
const prefix = (length: number) => digest.slice(0, length);
const pypiHeader = Buffer.from("\x02\x01\x08pypi.org").toString("base64url");

export const patterns = [
  ["npm-access-token", "npm_" + prefix(36)],
  ["github-oauth", "gho_" + prefix(36)],
  ["sendgrid-api-token", `SG.${prefix(22)}.${prefix(43)}`],
  ["pypi-upload-token", `pypi-${pypiHeader}${digest.repeat(2)}`],
  ["slack-bot-token", "xoxb-" + "123456789012-".repeat(2) + prefix(24)],
  ["grafana-service-account-token", `glsa_${prefix(32)}_${prefix(8)}`],
  ["digitalocean-pat", "dop_v1_" + digest],
  ["shopify-access-token", "shpat_" + prefix(32)],
] as const;
