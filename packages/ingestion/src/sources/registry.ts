import type { TicketSource, TicketSourceType } from "./types.js";

export class SourceRegistry {
  private sources = new Map<TicketSourceType, TicketSource>();

  register(source: TicketSource): void {
    this.sources.set(source.sourceType, source);
  }

  getByType(type: TicketSourceType): TicketSource | undefined {
    return this.sources.get(type);
  }

  getAll(): TicketSource[] {
    return Array.from(this.sources.values());
  }
}
