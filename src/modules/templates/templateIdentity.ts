import { TemplateStore } from "./templateStore";
import { getTemplateIdentifiers, getTemplateNoteTag } from "./types";

/** Resolve stable task IDs to the current and historical artifact tags. */
export function getArtifactTags(templateId: string): string[] {
  const template = TemplateStore.getTemplate(templateId);
  return (template ? getTemplateIdentifiers(template) : [templateId]).map(
    getTemplateNoteTag,
  );
}

/** Compare artifact identifiers using the same parsing rules as note inspection. */
export function artifactTagKey(tag: string): string | null {
  const match = String(tag || "")
    .trim()
    .match(/^ai-template:\s*(.*?)\s*$/i);
  return match?.[1] ? match[1].toLowerCase() : null;
}

export function artifactTagBelongsTo(
  tag: string,
  templateTags: string[],
): boolean {
  const key = artifactTagKey(tag);
  return (
    key !== null && templateTags.some((own) => artifactTagKey(own) === key)
  );
}
