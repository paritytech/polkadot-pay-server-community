// SPDX-License-Identifier: GPL-3.0-or-later
// @paritytech
import { z } from "@hono/zod-openapi";

import { errorSchema, isoDateTimeSchema } from "../api/api.schema.ts";

export const merchantSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    created_at: isoDateTimeSchema,
  })
  .openapi("Merchant");

export const signupBodySchema = z.object({
  name: z.string().min(1).max(200),
  signup_code: z.string().min(1).openapi({
    description:
      "Required shared secret for self-service account creation. Malformed or missing values are rejected as invalid requests; a valid value must exactly match the backend SIGNUP_CODE.",
    example: "open-merchants-2026",
  }),
});

export const updateAccountBodySchema = z.object({
  name: z.string().min(1).max(200),
});

export const apiKeySchema = z.object({
  id: z.string(),
  object: z.literal("api_key"),
  label: z.string().nullable(),
  last4: z.string(),
  created_at: isoDateTimeSchema,
  revoked_at: isoDateTimeSchema.nullable(),
});

export const apiKeySecretSchema = apiKeySchema.extend({
  secret: z.string().openapi({
    description:
      "Bearer secret for the API key, returned in full exactly once on create or rotate. Treat it like a password; the dashboard and /v1/api_keys responses never expose it again.",
    example: "payment_processor_sk_...",
  }),
});

export const createApiKeyBodySchema = z.object({
  label: z.string().max(200).optional().nullable().openapi({
    description: "Human-friendly label so the merchant can tell keys apart in the dashboard.",
    example: "Production",
  }),
});

export const apiKeyParamsSchema = z.object({ id: z.string() });

export const serverCapabilitiesSchema = z
  .object({
    network: z.string().openapi({ description: "Network this server settles payments on.", example: "paseo-next-v2" }),
    settlement_enabled: z.boolean().openapi({
      description:
        "Whether the server claims received coins. False when OPERATOR_MNEMONIC is unset: payments can then be created and paid, but none ever reaches `settled`.",
    }),
    max_amount: z.string().openapi({ description: "Largest amount one payment may ask for.", example: "10000.00" }),
    min_expires_in: z.number().int().openapi({ description: "Shortest allowed `expires_in`, in seconds.", example: 60 }),
    max_expires_in: z.number().int().openapi({ description: "Longest allowed `expires_in`, in seconds.", example: 86400 }),
  })
  .openapi("ServerCapabilities");

export const accountResponseSchema = merchantSchema
  .extend({
    server: serverCapabilitiesSchema.openapi({
      description: "What this server can do, so an integration can refuse to take orders it could never complete.",
    }),
  })
  .openapi("Account");

export const signupResponseSchema = z.object({
  account: merchantSchema,
  api_key: apiKeySecretSchema,
});

export const apiKeysListSchema = z.object({
  object: z.literal("list"),
  data: z.array(apiKeySchema),
  has_more: z.boolean(),
});

export const lastActiveKeyErrorSchema = errorSchema;
