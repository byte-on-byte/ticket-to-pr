import OpenAI from "openai";
import type { Config } from "../../config.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import { logger } from "../../shared/logger.js";

const IMAGE_PROMPT =
  "Describe this image concisely. Focus on UI elements, error messages, or bugs visible. If it's a screenshot of code, transcribe the relevant parts.";

let openaiClient: OpenAI | null = null;
let openaiClientKey: string | null = null;

function getClient(apiKey: string): OpenAI {
  // Reuse existing client if the key hasn't changed
  if (openaiClient && openaiClientKey === apiKey) {
    return openaiClient;
  }
  openaiClient = new OpenAI({ apiKey });
  openaiClientKey = apiKey;
  return openaiClient;
}

/**
 * Resolve the OpenAI API key — from DB credentials first, then env var fallback.
 */
async function resolveApiKey(
  config: Config,
  credentialResolver?: CredentialResolver | null,
  tenantId?: string,
): Promise<string | null> {
  if (credentialResolver && tenantId) {
    try {
      const creds = await credentialResolver.resolve("openai", tenantId);
      if (creds.apiKey) return creds.apiKey;
    } catch (err) {
      logger.warn({ tenantId, error: err }, "Failed to resolve OpenAI credentials from DB");
    }
  }
  return config.OPENAI_API_KEY || null;
}

export async function describeImage(
  imageBuffer: Buffer,
  mimeType: string,
  config: Config,
  credentialResolver?: CredentialResolver | null,
  tenantId?: string,
): Promise<string> {
  const apiKey = await resolveApiKey(config, credentialResolver, tenantId);
  if (!apiKey) {
    logger.warn("No OPENAI_API_KEY configured (env or DB), cannot describe image");
    return "[Image attachment — description unavailable]";
  }

  const client = getClient(apiKey);

  try {
    const base64 = imageBuffer.toString("base64");
    const dataUrl = `data:${mimeType};base64,${base64}`;

    const response = await client.chat.completions.create({
      model: config.OPENAI_MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: IMAGE_PROMPT },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
      max_tokens: 500,
    });

    const description = response.choices[0]?.message?.content?.trim();
    if (!description) {
      return "[Image attachment — description unavailable]";
    }

    return description;
  } catch (err) {
    logger.warn({ error: err }, "Failed to describe image attachment");
    return "[Image attachment — description unavailable]";
  }
}
