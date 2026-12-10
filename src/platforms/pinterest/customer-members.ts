/**
 * pinterest-ads-mcp-server: an open-source MCP server for the Pinterest Ads API.
 * Copyright 2026 GetMCPAds. https://www.getmcpads.com
 * SPDX-License-Identifier: Apache-2.0
 *
 * Customer-list members, hashed with SHA-256 before they leave this process.
 * A raw email or phone number is never sent, returned or logged.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

const sha256Hex = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "Use the lowercase SHA-256 hexadecimal digest, never the raw identifier.");

export type HashedMember = { emailSha256?: string; phoneSha256?: string };

export const customerMembers = z
  .array(
    z
      .object({
        email: z.string().trim().min(3).max(320).optional().describe("Email address; the server trims, lowercases and hashes it with SHA-256 before upload."),
        phone: z.string().trim().min(6).max(32).optional().describe("Phone number in international format with its country code, for example +15555550100; the server normalizes and hashes it."),
        emailSha256: sha256Hex.optional().describe("Or the SHA-256 of the email address, trimmed and lowercased before hashing."),
        phoneSha256: sha256Hex.optional().describe("Or the SHA-256 of the phone number as digits only with the country code, no + or spaces, for example 15555550100."),
      })
      .strict()
      .refine((m) => [m.email, m.phone, m.emailSha256, m.phoneSha256].some((v) => v !== undefined), "Each person needs an email or a phone.")
      .refine((m) => !(m.email && m.emailSha256) && !(m.phone && m.phoneSha256), "Give an email or its digest, a phone or its digest, not both."),
  )
  .min(1)
  .max(10_000)
  .describe("People of the list, one entry each: plain emails and phones, hashed by the server, or digests you computed. Raw values are never sent or returned. Previews count them without showing a digest.");

const hex = (value: string) => createHash("sha256").update(value).digest("hex");

export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1 || /\s/.test(email) || !email.slice(at + 1).includes(".")) {
    throw new Error("An email is not a valid address. Nothing was uploaded.");
  }
  return email;
}

/** Pinterest matches phone numbers as digits with the country code, without the leading +. */
export function phoneDigits(raw: string): string {
  const compact = raw.trim().replace(/[\s().-]/g, "").replace(/^00/, "+");
  if (!/^\+[1-9]\d{7,14}$/.test(compact)) {
    throw new Error("A phone number is not in international format with its country code (for example +15555550100). Nothing was uploaded.");
  }
  return compact.slice(1);
}

export function toDigests(members: Array<Record<string, string | undefined>>): HashedMember[] {
  return members.map((m) => ({
    ...(m.emailSha256 ? { emailSha256: m.emailSha256 } : m.email ? { emailSha256: hex(normalizeEmail(m.email)) } : {}),
    ...(m.phoneSha256 ? { phoneSha256: m.phoneSha256 } : m.phone ? { phoneSha256: hex(phoneDigits(m.phone)) } : {}),
  }));
}

export function memberCounts(members: HashedMember[]) {
  return {
    members: members.length,
    emails: members.filter((m) => m.emailSha256).length,
    phones: members.filter((m) => m.phoneSha256).length,
  };
}
