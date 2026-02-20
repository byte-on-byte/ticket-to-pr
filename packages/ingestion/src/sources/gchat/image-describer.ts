import OpenAI from "openai";
import type { Config } from "../../config.js";
import { logger } from "../../shared/logger.js";

const IMAGE_PROMPT =
  "Describe this image concisely. Focus on UI elements, error messages, or bugs visible. If it's a screenshot of code, transcribe the relevant parts.";

let openaiClient: OpenAI | null = null;

function getClient(config: Config): OpenAI | null {
  if (!config.OPENAI_API_KEY) return null;
  if (!openaiClient) {
    openaiClient = new OpenAI({ apiKey: config.OPENAI_API_KEY });
  }
  return openaiClient;
}

export async function describeImage(
  imageBuffer: Buffer,
  mimeType: string,
  config: Config,
): Promise<string> {
  const client = getClient(config);
  if (!client) {
    logger.warn("No OPENAI_API_KEY configured, cannot describe image");
    return "[Image attachment — description unavailable]";
  }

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
