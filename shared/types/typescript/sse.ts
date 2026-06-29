// shared/types/typescript/sse.ts
// Generated from ../../openapi.yaml. Hand-written in Phase 0 and kept in sync by
// `shared/scripts/regenerate-types.sh` once generator tooling is wired in Phase 4/5.
// If you edit this file without updating openapi.yaml, you are Doing It Wrong.

export type Principal = {
  sub: string;
  email: string;
  roles: string[];
  iat: number;
  exp: number;
};

export type StreamRequest = {
  message: string;
  context_hints?: Record<string, unknown> | null;
};

export type ToolCall = {
  name: string;
  args_hash: string;
  result_ref: string;
};

export type DeltaEvent = {
  event: 'delta';
  data: { text: string };
};

export type ToolCallEvent = {
  event: 'tool_call';
  data: { name: string; args: Record<string, unknown> };
};

export type ToolResultEvent = {
  event: 'tool_result';
  data: { name: string; result_summary: string };
};

export type ErrorEventCode =
  | 'throttled'
  | 'tool_failed'
  | 'internal'
  | 'forbidden'
  | 'bad_request'
  | 'temporary';

export type ErrorEvent = {
  event: 'error';
  data: { code: ErrorEventCode; message: string };
};

export type DoneEvent = {
  event: 'done';
  data: { message_id: string; tokens_in: number; tokens_out: number };
};

export type SseEvent =
  | DeltaEvent
  | ToolCallEvent
  | ToolResultEvent
  | ErrorEvent
  | DoneEvent;

export type HealthStatus = { status: 'ok' | 'degraded'; version: string };

export type ErrorEnvelope = {
  error: { code: string; message: string; request_id?: string };
};
