import type {Message} from "@earendil-works/pi-ai";

import {isClipBlock} from "../../../kernel/agent/audio-content.js";
import type {ResolvedThreadDefinition, ThreadMessageRecord} from "./types.js";

// Each tool checkpoint rebuilds the executor from a byte-free transcript. Keep at most
// two recent inputs and two requested windows alive, scoped to this run and model.
export class RunMedia {
  private readonly inputs = new Map<string, Message>();
  private readonly results = new Map<string, Message>();
  private model?: string;

  async admit(
    records: readonly ThreadMessageRecord[],
    definition: ResolvedThreadDefinition & {model: string},
    signal: AbortSignal,
  ): Promise<void> {
    if (this.model !== definition.model) {
      this.inputs.clear();
      this.results.clear();
      this.model = definition.model;
    }
    if (!definition.prepareInputMedia) return;
    const pending: [string, Message][] = [];
    for (let i = records.length - 1; i >= 0 && pending.length < 2; i--) {
      const record = records[i]!;
      if (record.message.role !== "user" || record.origin !== "input") continue;
      const message = await definition.prepareInputMedia(record, definition.model, signal);
      if (message) pending.push([record.id, message]);
    }
    for (const [id, message] of pending.reverse()) this.retain(this.inputs, id, message);
  }

  private retain(cache: Map<string, Message>, id: string, message: Message): void {
    cache.set(id, message);
    if (cache.size > 2) cache.delete(cache.keys().next().value!);
  }

  retainResult(id: string, message: Message): boolean {
    if (message.role !== "toolResult" || !message.content.some(isClipBlock)) return false;
    this.retain(this.results, id, message);
    return true;
  }

  project(records: readonly ThreadMessageRecord[]): readonly ThreadMessageRecord[] {
    if (!this.inputs.size && !this.results.size) return records;
    return records.map(record => {
      const message = this.inputs.get(record.id) ?? this.results.get(record.id);
      return message ? {...record, message} : record;
    });
  }
}
