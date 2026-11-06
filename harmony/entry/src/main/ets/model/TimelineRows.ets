import { ActivityRow } from './ActivityGroups';
import { ConversationItem } from './Protocol';

// Stable models let ObjectLink update existing message components as text grows.
@Observed
export class TimelineItemModel {
  item: ConversationItem;
  expanded: boolean = false;
  constructor(item: ConversationItem) { this.item = item; }
}

@Observed
export class TimelineRowModel {
  row: ActivityRow;
  items: TimelineItemModel[] = [];
  expanded: boolean = false;
  constructor(row: ActivityRow) { this.row = row; }
}

export class TimelineRows {
  private rows: TimelineRowModel[] = [];
  private rowModels: Map<string, TimelineRowModel> = new Map();
  private itemModels: Map<string, TimelineItemModel> = new Map();

  update(rows: ActivityRow[], expandedGroups: string[], expandedTools: string[]): TimelineRowModel[] {
    const nextRows = new Map<string, TimelineRowModel>();
    const nextItems = new Map<string, TimelineItemModel>();
    const groups = new Set(expandedGroups);
    const tools = new Set(expandedTools);
    const models = rows.map((row: ActivityRow): TimelineRowModel => {
      const model = this.rowModels.get(row.id) || new TimelineRowModel(row);
      const items = row.items.map((item: ConversationItem): TimelineItemModel => {
        const entry = this.itemModels.get(item.id) || new TimelineItemModel(item);
        if (entry.item !== item) entry.item = item;
        const expanded = tools.has(item.id);
        if (entry.expanded !== expanded) entry.expanded = expanded;
        nextItems.set(item.id, entry);
        return entry;
      });
      if (model.row.kind !== row.kind || model.row.startIndex !== row.startIndex ||
        model.row.endIndex !== row.endIndex || model.row.items.length !== row.items.length ||
        model.row.items.some((item: ConversationItem, index: number) => item !== row.items[index])) model.row = row;
      if (model.items.length !== items.length || model.items.some((item: TimelineItemModel, index: number) => item !== items[index])) {
        model.items = items;
      }
      const expanded = groups.has(row.id);
      if (model.expanded !== expanded) model.expanded = expanded;
      nextRows.set(row.id, model);
      return model;
    });
    if (this.rows.length !== models.length || this.rows.some((row: TimelineRowModel, index: number) => row !== models[index])) {
      this.rows = models;
    }
    this.rowModels = nextRows;
    this.itemModels = nextItems;
    return this.rows;
  }

  clear(): void {
    this.rows = [];
    this.rowModels.clear();
    this.itemModels.clear();
  }
}
