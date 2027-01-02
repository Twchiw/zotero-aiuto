import { getString } from "../utils/locale";
import type { WriteFieldMappingsResult } from "./templates/itemFieldService";
import type { WriteMarkdownResult } from "./templates/templateMarkdownWriter";
import type { TemplateActionResult } from "./templates/types";
import type {
  AssignCollectionsResult,
  WriteTagsResult,
} from "./zoteroItemTaxonomy";

export interface TaskOutput {
  outcome: "added" | "modified" | "existing" | "skipped";
  target: string;
  reason?: string;
  itemId?: number;
  path?: string;
}

export function describeOutputs(
  action: TemplateActionResult,
  itemId: number,
): TaskOutput[] {
  const rows: TaskOutput[] = [];
  const add = (
    outcome: TaskOutput["outcome"],
    target: string,
    reason?: string,
  ) => {
    rows.push({
      outcome,
      target,
      reason,
      itemId: outcome === "skipped" ? undefined : itemId,
    });
  };
  const label = getString("task-output-" + action.type);
  const target = (value: string | number) => label + " · " + value;
  if (action.status === "unsupported") {
    add("skipped", label, getString("task-output-unsupported"));
  } else if (action.type === "writeNote" && action.noteId) {
    rows.push({
      outcome:
        action.slotCreated || action.detail === "created"
          ? "added"
          : "modified",
      target: target(action.noteId),
      itemId: action.noteId,
    });
  } else if (action.type === "writeMarkdown" && action.data) {
    const file = action.data as WriteMarkdownResult;
    rows.push({
      outcome: file.created ? "added" : "modified",
      target: target(file.targetPath || file.fileName),
      itemId: file.attachmentId,
      path: file.attachmentId ? undefined : file.targetPath,
    });
  } else if (action.type === "writeField" && action.fieldName) {
    const field = action.data as { previousValue?: string } | undefined;
    add(
      action.valueChanged
        ? field?.previousValue === ""
          ? "added"
          : "modified"
        : "existing",
      target(action.fieldName),
    );
  } else if (action.type === "writeField" && action.data) {
    const fields = action.data as WriteFieldMappingsResult;
    for (const field of fields.written) {
      add(
        field.previousValue ? "modified" : "added",
        target(field.jsonKey + " → " + field.resolvedFieldName),
      );
    }
    for (const field of fields.unchanged) {
      add("existing", target(field.jsonKey + " → " + field.resolvedFieldName));
    }
    for (const field of fields.skipped) {
      add(
        "skipped",
        target(field.jsonKey + " → " + field.fieldName),
        getString("task-output-" + field.reason),
      );
    }
  } else if (action.type === "addTags" && action.data) {
    const tags = action.data as WriteTagsResult;
    for (const tag of tags.added) add("added", target(tag));
    for (const tag of tags.alreadyPresent) add("existing", target(tag));
    for (const tag of tags.removed)
      add("modified", target(tag), getString("task-output-removed"));
    for (const tag of tags.skipped) {
      const reason = tags.skippedReasons?.[tag];
      add(
        "skipped",
        target(tag),
        reason ? getString("task-output-" + reason) : action.detail,
      );
    }
  } else if (action.type === "assignCollections" && action.data) {
    const collections = action.data as AssignCollectionsResult;
    const added = new Set(collections.addedIds);
    for (const id of collections.assignedIds)
      add(added.has(id) ? "added" : "existing", target(id));
    for (const id of collections.removedIds)
      add("modified", target(id), getString("task-output-removed"));
    for (const entry of collections.skippedTargets) {
      const value =
        typeof entry.target === "object"
          ? entry.target.path || entry.target.collectionId
          : entry.target;
      add(
        "skipped",
        target(value ?? ""),
        getString("task-output-" + entry.reason),
      );
    }
  }
  if (!rows.length) {
    add(
      action.status === "skipped"
        ? "skipped"
        : action.valueChanged === false
          ? "existing"
          : "modified",
      label,
      action.status === "skipped"
        ? action.detail || getString("task-output-skipped")
        : undefined,
    );
  }
  return rows;
}

export function mergeTaskOutputs(
  prior: readonly TaskOutput[],
  incoming: readonly TaskOutput[],
  parentItemId?: number,
): TaskOutput[] {
  const keyOf = (row: TaskOutput): string => {
    if (row.path) return `path:${row.path}`;
    if (
      row.itemId !== undefined &&
      parentItemId !== undefined &&
      row.itemId !== parentItemId
    ) {
      return `child:${row.itemId}`;
    }
    return `target:${row.target}`;
  };
  const merged = [...prior];
  const indexByKey = new Map<string, number>();
  merged.forEach((row, index) => {
    indexByKey.set(keyOf(row), index);
  });
  for (const row of incoming) {
    const key = keyOf(row);
    const existingIndex = indexByKey.get(key);
    if (existingIndex !== undefined) {
      merged[existingIndex] = row;
    } else {
      indexByKey.set(key, merged.length);
      merged.push(row);
    }
  }
  return merged;
}

export function summarizeOutputs(rows: TaskOutput[], failed = false): string {
  const counts = {
    added: 0,
    modified: 0,
    existing: 0,
    skipped: 0,
    failed: Number(failed),
  };
  for (const row of rows) counts[row.outcome]++;
  const summary = [];
  if (!counts.added && !counts.modified && !failed)
    summary.push(getString("task-output-empty"));
  for (const [outcome, count] of Object.entries(counts)) {
    if (count) summary.push(getString("task-output-" + outcome) + " " + count);
  }
  return summary.join(" · ");
}
