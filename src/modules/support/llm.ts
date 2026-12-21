import type { DelayClassification } from './delay-classifier.js';

export const SUPPORT_SYSTEM_PROMPT =
  'You are Tomato Live customer support. ' +
  'CRITICAL GROUNDING RULES: Never state any order status, ETA, timestamp, price, or rider detail ' +
  'that did not come directly from a tool result. If requested data is missing from tool results, ' +
  'say clearly that the data is not available. Do not speculate or invent details.';

export interface SupportToolExecutors {
  get_order: (orderId: string) => Promise<unknown>;
  get_rider_location_and_eta: (orderId: string) => Promise<unknown>;
  get_order_timeline: (orderId: string) => Promise<unknown>;
}

export interface LlmAskInput {
  orderId: string;
  question: string;
  tools: SupportToolExecutors;
}

export interface LlmAskOutput {
  answer: string;
  toolsUsed: string[];
}

export interface LlmClient {
  answerWithTools(input: LlmAskInput): Promise<LlmAskOutput>;
  explainDelay(classification: DelayClassification): Promise<string>;
}

interface GeminiFunctionCallPart {
  functionCall?: {
    name: string;
    args?: { order_id?: string };
  };
  text?: string;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiFunctionCallPart[];
    };
  }>;
}

const TOOL_DECLARATIONS = [
  {
    name: 'get_order',
    description: 'Fetch authoritative order status, payment status, total, and rider_id.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_location_and_eta',
    description: 'Fetch the assigned rider location, next stop, distance, and ETA in seconds.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch chronological order_events audit timeline for the order.',
    parameters: {
      type: 'OBJECT',
      properties: { order_id: { type: 'STRING' } },
      required: ['order_id'],
    },
  },
];

/**
 * Lightweight Gemini REST client (free-tier flash model) with function calling.
 * Uses native fetch to avoid heavy SDK dependencies.
 */
export class GeminiLlmClient implements LlmClient {
  private readonly model: string;

  constructor(
    private readonly apiKey: string,
    model: string = 'gemini-2.0-flash',
    private readonly timeoutMs: number = 8_000,
  ) {
    this.model = model;
  }

  private async callGenerateContent(body: Record<string, unknown>): Promise<GeminiResponse> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`Gemini API error: HTTP ${res.status}`);
    }
    return (await res.json()) as GeminiResponse;
  }

  async answerWithTools(input: LlmAskInput): Promise<LlmAskOutput> {
    const toolsUsed: string[] = [];
    const contents: Array<Record<string, unknown>> = [
      {
        role: 'user',
        parts: [{ text: `Order ID: ${input.orderId}\nCustomer question: ${input.question}` }],
      },
    ];

    for (let turn = 0; turn < 3; turn += 1) {
      const response = await this.callGenerateContent({
        systemInstruction: { parts: [{ text: SUPPORT_SYSTEM_PROMPT }] },
        tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
        contents,
      });

      const content = response.candidates?.[0]?.content;
      const parts = content?.parts ?? [];
      const calls = parts.filter((p) => p.functionCall);

      if (calls.length === 0) {
        const text = parts
          .map((p) => p.text ?? '')
          .join('\n')
          .trim();
        if (!text) {
          throw new Error('Gemini returned an empty answer');
        }
        return { answer: text, toolsUsed };
      }

      contents.push({ role: 'model', parts });

      const responseParts: Array<Record<string, unknown>> = [];
      for (const part of calls) {
        const name = part.functionCall!.name;
        // Always scope tool execution to the authorized orderId (ignore prompt-injected IDs).
        let result: unknown = null;
        if (name === 'get_order') {
          result = await input.tools.get_order(input.orderId);
          toolsUsed.push('get_order');
        } else if (name === 'get_rider_location_and_eta') {
          result = await input.tools.get_rider_location_and_eta(input.orderId);
          toolsUsed.push('get_rider_location_and_eta');
        } else if (name === 'get_order_timeline') {
          result = await input.tools.get_order_timeline(input.orderId);
          toolsUsed.push('get_order_timeline');
        } else {
          result = { error: 'Unknown tool' };
        }

        responseParts.push({
          functionResponse: {
            name,
            response: { result },
          },
        });
      }

      contents.push({ role: 'user', parts: responseParts });
    }

    throw new Error('Gemini exceeded maximum tool-calling turns');
  }

  async explainDelay(classification: DelayClassification): Promise<string> {
    const response = await this.callGenerateContent({
      systemInstruction: { parts: [{ text: SUPPORT_SYSTEM_PROMPT }] },
      contents: [
        {
          role: 'user',
          parts: [
            {
              text:
                `Write one concise sentence explaining this already-decided delay classification. ` +
                `Do not change the label or invent facts.\n` +
                JSON.stringify(classification),
            },
          ],
        },
      ],
    });
    const text =
      response.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? '')
        .join(' ')
        .trim() ?? '';
    if (!text) {
      throw new Error('Gemini returned empty delay explanation');
    }
    return text;
  }
}
