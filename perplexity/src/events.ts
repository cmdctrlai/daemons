/**
 * Translates `perplexity computer exec --json` NDJSON events into the turn
 * actions a CmdCtrl task handle takes. Pure: no I/O, so every event shape is
 * table-testable.
 *
 * Event schema: https://github.com/perplexityai/perplexity/blob/main/docs/automation/headless-exec.md#event-stream
 */

export interface ExecEvent {
  type: string;
  [key: string]: unknown;
}

export type TurnAction =
  | { kind: 'session'; threadId: string; webUrl?: string }
  | { kind: 'progress'; action: string; target: string }
  | { kind: 'output'; text: string }
  | { kind: 'complete'; result: string }
  | { kind: 'wait'; prompt: string; result: string; options?: Array<{ label: string }> }
  | { kind: 'error'; message: string };

interface Interaction {
  id: string;
  kind: string;
  title: string;
  questions: Array<{ prompt?: string; options?: Array<{ label?: string }> }>;
}

/** What each exit status means for the user, per the CLI's exit-status table. */
const EXIT_MESSAGES: Record<number, string> = {
  2: 'Perplexity rejected the request (bad arguments or unknown session).',
  3: 'Perplexity CLI is not signed in on this device. Run `perplexity login` there, then retry.',
  4: 'Perplexity rejected the saved sign-in. Run `perplexity login` on this device, then retry.',
  6: 'Perplexity CLI access is not enabled for this account. It needs a Pro, Max or Enterprise plan with Computer access.',
  7: 'Perplexity is temporarily unavailable. Retry later.',
  8: 'This Perplexity CLI version is no longer served. Run `perplexity update` on this device.',
  9: 'Out of Perplexity Computer credits, or over a spending limit. Check billing on the web.',
  124: 'The Perplexity run timed out.',
  130: 'The Perplexity run was interrupted.',
  143: 'The Perplexity run was stopped.',
};

const CODE_EXITS: Record<string, number> = {
  sign_in_required: 3,
  credentials_rejected: 4,
  not_enabled: 6,
  update_required: 8,
  credits_exhausted: 9,
};

export function exitMessage(code: number | null): string {
  if (code !== null && EXIT_MESSAGES[code]) return EXIT_MESSAGES[code];
  return `Perplexity exited with status ${code ?? 'unknown'}.`;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export class TurnTranslator {
  threadId = '';
  webUrl = '';
  /** Set once a turn-ending action is emitted; later events change nothing. */
  ended = false;
  /** True once the server reported the turn's end: completed, failed or cancelled. */
  turnEnded = false;

  private answers = new Map<string, string>();
  private interaction: Interaction | null = null;
  private awaitingReply = false;

  /** The answer so far: every answer item, in the order they appeared. */
  get answer(): string {
    return [...this.answers.values()].filter(Boolean).join('\n\n');
  }

  handle(event: ExecEvent): TurnAction[] {
    if (this.ended) return [];
    switch (event.type) {
      case 'session.started': {
        this.threadId = str(event.thread_id);
        this.webUrl = str(event.web_url);
        return this.threadId ? [{ kind: 'session', threadId: this.threadId, webUrl: this.webUrl }] : [];
      }
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        return this.handleItem(event.type, (event.item ?? {}) as Record<string, unknown>);
      case 'interaction.requested':
        this.interaction = {
          id: str(event.interaction_id),
          kind: str(event.kind),
          title: str(event.title),
          questions: Array.isArray(event.questions) ? event.questions as Interaction['questions'] : [],
        };
        return [];
      case 'interaction.resolved':
        if (this.interaction?.id === str(event.interaction_id)) this.interaction = null;
        return [];
      case 'turn.awaiting_reply':
        this.awaitingReply = true;
        return [];
      case 'turn.completed':
        this.turnEnded = true;
        return this.end({ kind: 'complete', result: this.answer });
      case 'turn.failed': {
        this.turnEnded = true;
        const err = event.error as { message?: string } | null | undefined;
        const message = err?.message || (event.status === 'exhausted'
          ? EXIT_MESSAGES[9]
          : 'The Perplexity turn failed.');
        return this.end({ kind: 'error', message });
      }
      case 'turn.cancelled':
        this.turnEnded = true;
        return this.end({ kind: 'error', message: 'The Perplexity turn was cancelled.' });
      case 'error': {
        if (event.code === 'interaction_required') return this.end(this.waitAction());
        const exit = CODE_EXITS[str(event.code)];
        const message = exit !== undefined ? EXIT_MESSAGES[exit] : (str(event.error) || 'Perplexity failed.');
        return this.end({ kind: 'error', message: this.withLink(message) });
      }
      default:
        return [];
    }
  }

  /** Called once the CLI exits; ends the turn if no event already did. */
  finish(exitCode: number | null): TurnAction[] {
    if (this.ended) return [];
    if (exitCode === 0) return this.end({ kind: 'complete', result: this.answer });
    if (exitCode === 5) return this.end(this.waitAction());
    return this.end({ kind: 'error', message: this.withLink(exitMessage(exitCode)) });
  }

  private end(action: TurnAction): TurnAction[] {
    this.ended = true;
    return [action];
  }

  private withLink(message: string): string {
    return this.webUrl ? `${message}\n\nSession: ${this.webUrl}` : message;
  }

  /** The session stopped to ask for something; the user's reply resumes it. */
  private waitAction(): TurnAction {
    const ia = this.interaction;
    const answer = this.answer;
    if (ia?.kind === 'questions' && ia.questions.length > 0) {
      const prompt = ia.questions.map((q) => str(q.prompt)).filter(Boolean).join('\n') || ia.title;
      const labels = (ia.questions[0].options ?? []).map((o) => str(o.label)).filter(Boolean);
      return {
        kind: 'wait',
        prompt,
        result: answer || prompt,
        options: ia.questions.length === 1 && labels.length > 0 ? labels.map((label) => ({ label })) : undefined,
      };
    }
    if (ia) {
      const prompt = this.withLink(`Perplexity needs you to finish this on the web: ${ia.title || ia.kind}`);
      return { kind: 'wait', prompt, result: answer || prompt };
    }
    if (this.awaitingReply && answer) {
      return { kind: 'wait', prompt: answer, result: answer };
    }
    const prompt = this.withLink('Perplexity is waiting for input.');
    return { kind: 'wait', prompt, result: answer || prompt };
  }

  private handleItem(type: string, item: Record<string, unknown>): TurnAction[] {
    const id = str(item.id);
    switch (item.kind) {
      case 'step': {
        const title = str(item.title) || str(item.tool_name);
        if (type === 'item.completed') {
          return title ? [{ kind: 'output', text: `[${str(item.status) || 'done'}] ${title}` }] : [];
        }
        return title ? [{ kind: 'progress', action: str(item.tool_name) || 'Working', target: str(item.title) }] : [];
      }
      case 'answer_markdown':
        this.answers.set(id, str(item.markdown));
        return [];
      case 'note':
      case 'update':
        return type === 'item.completed' && str(item.markdown) ? [{ kind: 'output', text: str(item.markdown) }] : [];
      case 'diff': {
        if (type !== 'item.completed') return [];
        const lines = Array.isArray(item.lines) ? item.lines as Array<{ kind?: string }> : [];
        const added = lines.filter((l) => l.kind === 'add').length;
        const deleted = lines.filter((l) => l.kind === 'delete').length;
        return [{ kind: 'output', text: `Edited ${str(item.path)} (+${added} -${deleted})` }];
      }
      case 'subagent':
        return type === 'item.completed' ? [{ kind: 'output', text: `Started agent: ${str(item.title)} ${str(item.url)}`.trim() }] : [];
      case 'notice':
        return type === 'item.completed' ? [{ kind: 'output', text: `[${str(item.level)}] ${str(item.message)}` }] : [];
      default:
        return [];
    }
  }
}
