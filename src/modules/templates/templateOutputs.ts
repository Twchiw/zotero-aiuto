import { getString } from "../../utils/locale";
import type {
  ProcessingTemplate,
  TemplateAction,
  TemplateContextSnapshot,
  WriteFieldMapping,
} from "./types";

export interface TemplateOutput {
  key: string;
  label: string;
  action: TemplateAction;
  mapping?: WriteFieldMapping;
}

/** 输出动作写入时使用所在步骤名，最终动作使用最后一步名称。 */
export function outputContext(
  template: Pick<ProcessingTemplate, "finalActions"> &
    Partial<Pick<ProcessingTemplate, "steps">>,
  action: TemplateAction,
  context: TemplateContextSnapshot,
): TemplateContextSnapshot {
  const step = template.steps?.find((step) => step.actions?.includes(action));
  const stepName = step?.name || template.steps?.at(-1)?.name;
  return stepName ? { ...context, stepName } : context;
}

export function listTemplateOutputs(
  template: ProcessingTemplate,
): TemplateOutput[] {
  const outputs: TemplateOutput[] = [];
  const seen = new Map<string, number>();
  const scopes = [
    ...(template.steps || []).map((step) => ({
      id: step.id,
      name: step.name,
      actions: step.actions || [],
    })),
    {
      id: "",
      name: getString("template-output-final"),
      actions: template.finalActions || [],
    },
  ];
  for (const scope of scopes) {
    for (const action of scope.actions) {
      const add = (
        label: string,
        target: string[],
        mapping?: WriteFieldMapping,
      ) => {
        const base = JSON.stringify([scope.id, action.type, ...target]);
        const occurrence = (seen.get(base) || 0) + 1;
        seen.set(base, occurrence);
        const key =
          occurrence === 1 ? base : JSON.stringify([base, occurrence]);
        outputs.push({
          key,
          label:
            scope.name +
            " · " +
            label +
            (occurrence > 1 ? " · " + occurrence : ""),
          action,
          mapping,
        });
      };
      switch (action.type) {
        case "writeNote":
          add(
            getString("settings-templates-v2-action-note-pill") +
              " · " +
              action.titleTemplate,
            [action.titleTemplate],
          );
          break;
        case "writeMarkdown":
          add(
            getString("settings-templates-v2-action-md-pill") +
              " · " +
              [action.folderPath, action.fileNameTemplate]
                .filter(Boolean)
                .join("/"),
            [
              action.destination,
              action.folderPath || "",
              action.fileNameTemplate,
            ],
          );
          break;
        case "writeField": {
          const fields =
            action.mode === "json" ? action.mappings || [] : [action];
          if (!fields.length) add(getString("template-output-unknown"), []);
          for (const field of fields) {
            const name =
              field.targetType === "extraKey"
                ? "Extra." + field.fieldName
                : field.fieldName;
            add(
              name || getString("template-output-unknown"),
              [field.targetType, field.fieldName],
              "jsonKey" in field ? field : undefined,
            );
          }
          break;
        }
        case "addTags":
        case "assignCollections":
          add(
            getString(
              action.type === "addTags"
                ? "settings-templates-v2-action-tags-pill"
                : "settings-templates-v2-action-collections-pill",
            ),
            [action.sourceStepId],
          );
          break;
        default:
          add(getString("template-output-unknown"), []);
      }
    }
  }
  return outputs;
}
