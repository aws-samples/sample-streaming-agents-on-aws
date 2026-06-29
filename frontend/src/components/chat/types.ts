/** UI-facing chat message shapes. Distinct from the wire shapes in @shared/sse. */

export type UiToolCall = {
  name: string;
  /** Short human-readable summary shown in the chip. */
  summary?: string;
};

export type UiMessage =
  | {
      role: 'user';
      id: string;
      content: string;
    }
  | {
      role: 'assistant';
      id: string;
      content: string;
      toolCalls: UiToolCall[];
      /** True while tokens are still arriving. */
      streaming: boolean;
      /** If set, the turn ended with an error. */
      errorMessage?: string;
    };
