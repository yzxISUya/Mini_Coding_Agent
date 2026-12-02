import OpenAI from 'openai';
import {
  GoogleGenAI,
  type Content,
  type FunctionDeclaration,
  type Part,
} from '@google/genai';
import type { AppConfig } from './config.ts';
import { createAbortError } from './retry.ts';

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface ToolCallItem {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
  readonly thoughtSignature?: string;
}

export interface ToolResultItem {
  readonly callId: string;
  readonly name: string;
  readonly output: string;
}

export type ChatMessage =
  | { readonly role: 'user'; readonly content: string }
  | {
      readonly role: 'assistant';
      readonly content: string;
      readonly toolCalls?: readonly ToolCallItem[];
    }
  | {
      readonly role: 'tool';
      readonly results: readonly ToolResultItem[];
    };

export interface StreamTurnParams {
  readonly instructions: string;
  readonly history: readonly ChatMessage[];
  readonly tools: readonly ToolSpec[];
  readonly onTextDelta: (delta: string) => void;
  readonly onThinkingDelta?: (delta: string) => void;
  readonly signal?: AbortSignal;
}

export interface StreamTurnResult {
  readonly text: string;
  readonly toolCalls: readonly ToolCallItem[];
}

export interface LLMProvider {
  readonly name: string;
  streamTurn(params: StreamTurnParams): Promise<StreamTurnResult>;
}

function toOpenAIInput(history: readonly ChatMessage[]): OpenAI.Responses.ResponseInputItem[] {
  const items: OpenAI.Responses.ResponseInputItem[] = [];
  for (const msg of history) {
    if (msg.role === 'user') {
      items.push({ role: 'user', content: msg.content });
    } else if (msg.role === 'assistant') {
      if (msg.content) {
        items.push({ role: 'assistant', content: msg.content });
      }
      for (const call of msg.toolCalls ?? []) {
        items.push({
          type: 'function_call',
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
        });
      }
    } else {
      for (const res of msg.results) {
        items.push({
          type: 'function_call_output',
          call_id: res.callId,
          output: res.output,
        });
      }
    }
  }
  return items;
}

function createOpenAIProvider(config: AppConfig): LLMProvider {
  const client = new OpenAI({
    apiKey: config.apiKey,
    ...(config.baseURL ? { baseURL: config.baseURL } : {}),
  });

  return {
    name: `openai:${config.model}`,
    async streamTurn({ instructions, history, tools, onTextDelta, signal }): Promise<StreamTurnResult> {
      const openAITools: OpenAI.Responses.FunctionTool[] = tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        strict: false,
      }));

      const stream = await client.responses.create({
        model: config.model,
        instructions,
        input: toOpenAIInput(history),
        tools: openAITools,
        stream: true,
        store: false,
      },
      signal ? { signal } : undefined
      );

      let text = '';
      const toolCalls: ToolCallItem[] = [];

      for await (const event of stream) {
        if (signal?.aborted) throw createAbortError();
        if (event.type === 'response.output_text.delta') {
          onTextDelta(event.delta);
          text += event.delta;
        } else if (
          event.type === 'response.output_item.done' &&
          event.item.type === 'function_call'
        ) {
          toolCalls.push({
            id: event.item.call_id,
            name: event.item.name,
            arguments: event.item.arguments,
          });
        }
      }

      return { text, toolCalls };
    },
  };
}

function parseArgsObject(rawArgs: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawArgs || '{}');
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 非法 JSON 回退为空对象
  }
  return {};
}

function toGeminiContents(history: readonly ChatMessage[]): Content[] {
  const contents: Content[] = [];
  for (const msg of history) {
    if (msg.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: msg.content }] });
    } else if (msg.role === 'assistant') {
      const parts: Part[] = [];
      if (msg.content) {
        parts.push({ text: msg.content });
      }
      for (const call of msg.toolCalls ?? []) {
        parts.push({
          functionCall: {
            name: call.name,
            args: parseArgsObject(call.arguments),
            ...(call.id.startsWith('local_') ? {} : { id: call.id }),
          },
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        });
      }
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
    } else {
      contents.push({
        role: 'user',
        parts: msg.results.map((r) => ({
          functionResponse: {
            name: r.name,
            response: { output: r.output },
            ...(r.callId.startsWith('local_') ? {} : { id: r.callId }),
          },
        })),
      });
    }
  }
  return contents;
}

function createGeminiProvider(config: AppConfig): LLMProvider {
  const ai = new GoogleGenAI({ apiKey: config.apiKey });

  return {
    name: `gemini:${config.model}`,
    async streamTurn({
      instructions,
      history,
      tools,
      onTextDelta,
      onThinkingDelta,
      signal,
    }): Promise<StreamTurnResult> {
      const functionDeclarations: FunctionDeclaration[] = tools.map((t) => ({
        name: t.name,
        description: t.description,
        parametersJsonSchema: t.parameters,
      }));

      const stream = await ai.models.generateContentStream({
        model: config.model,
        contents: toGeminiContents(history),
        config: {
          systemInstruction: instructions,
          tools: [{ functionDeclarations }],
          thinkingConfig: {
            includeThoughts: true,
          },
          ...(signal ? { abortSignal: signal } : {}),
        },
      });

      let text = '';
      const toolCalls: ToolCallItem[] = [];

      for await (const chunk of stream) {
        if (signal?.aborted) throw createAbortError();
        const parts = chunk.candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          if (part.thought) {
            if (part.text) {
              onThinkingDelta?.(part.text);
            }
            continue;
          }
          if (part.text) {
            onTextDelta(part.text);
            text += part.text;
          } else if (part.functionCall?.name) {
            toolCalls.push({
              id: part.functionCall.id ?? `local_${toolCalls.length}`,
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args ?? {}),
              ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
            });
          }
        }
      }

      return { text, toolCalls };
    },
  };
}

export function createLLMProvider(config: AppConfig): LLMProvider {
  return config.provider === 'gemini'
    ? createGeminiProvider(config)
    : createOpenAIProvider(config);
}