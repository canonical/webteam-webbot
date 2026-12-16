import type { Effort } from "./types";
import { httpRequest } from "./http";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatOptions {
  effort?: Effort;
  // Ask for JSON that matches this schema.
  schema?: { name: string; schema: object };
}

export interface ChatResult {
  content: string;
  costUsd: number;
}

// Everything reviews need from a model provider, so tests can pass in a fake.
export interface ModelClient {
  chat(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions,
  ): Promise<ChatResult>;
}

export class OpenRouterError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export class OpenRouterClient implements ModelClient {
  constructor(
    private apiKey: string,
    private baseUrl = "https://openrouter.ai/api/v1",
  ) {}

  async chat(
    modelId: string,
    messages: ChatMessage[],
    options: ChatOptions = {},
  ): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: modelId,
      messages,
      // Makes OpenRouter report what the call cost.
      usage: { include: true },
      ...(options.effort && { reasoning: { effort: options.effort } }),
    };
    if (options.schema) {
      body.response_format = {
        type: "json_schema",
        json_schema: { ...options.schema, strict: true },
      };
    }

    try {
      return await this.send(body);
    } catch (error) {
      // Not every model takes a JSON schema. The prompt asks for JSON too,
      // so try once more without it.
      if (
        options.schema &&
        error instanceof OpenRouterError &&
        error.status === 400
      ) {
        delete body.response_format;
        return this.send(body);
      }
      throw error;
    }
  }

  private async send(body: Record<string, unknown>): Promise<ChatResult> {
    const response = await httpRequest(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "Canonical webbot",
      },
      body: JSON.stringify(body),
      timeoutMs: 15 * 60_000,
    });
    const text = response.text;
    if (!response.ok) {
      throw new OpenRouterError(
        `OpenRouter ${response.status}: ${text.slice(0, 300)}`,
        response.status,
      );
    }
    const data = JSON.parse(text) as {
      choices?: { message?: { content?: string | null } }[];
      usage?: { cost?: number };
      error?: { message?: string };
    };
    if (data.error) {
      throw new OpenRouterError(
        `OpenRouter: ${data.error.message ?? "unknown error"}`,
        502,
      );
    }
    return {
      content: data.choices?.[0]?.message?.content ?? "",
      costUsd: data.usage?.cost ?? 0,
    };
  }
}

// Models wrap JSON in fences or prose now and then. Take the outermost
// object.
export function parseJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) {
    throw new Error("The model did not answer with JSON");
  }
  return JSON.parse(text.slice(start, end + 1));
}
