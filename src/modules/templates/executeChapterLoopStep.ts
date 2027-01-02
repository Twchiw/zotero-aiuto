import { getString } from "../../utils/locale";
import {
  clampDeepReadChapterLimit,
  parseChapterStructureResult,
  type ChapterInfo,
} from "../../utils/prompts";
import { isDeepReadSlotDone, type DeepReadSlot } from "../deepReadEngine";
import {
  isAbortError,
  throwIfAborted,
} from "../llmproviders/shared/requestAbort";
import type {
  ConversationMessage,
  LLMAbortSignal,
  LLMResponse,
} from "../llmproviders/types";
import { type LLMChatRequest } from "../llmService";
import {
  buildChapterPlanningSystemPrompt,
  buildChapterPlanningUserPrompt,
  buildChapterPlanResponseFormat,
  enrichChaptersWithHeadingTree,
  isStructuredOutputUnsupportedError,
} from "./chapterPlanner";
import {
  formatHeadingTreeForPlanning,
  parseMarkdownHeadingTree,
} from "./markdownHeadingTree";
import {
  appendTemplateSlotsToNoteHtml,
  buildTemplateChapterSkeletonHtml,
  extractTemplatePlanMetadata,
  fillDeepReadSlot,
  findMatchingTemplateNoteForOverwrite,
  getDeepReadSlotStatus,
  hasDeepReadV2Slots,
  markDeepReadSlotRunning,
  resetRunningDeepReadSlots,
  saveTemplateSkeletonNote,
  updateTemplateSlotNote,
  upsertTemplatePlanMetadataComment,
  type AppendTemplateSlotItem,
} from "./templateNoteWriter";
import {
  assembleMergedOutput,
  buildChapterSectionTitle,
  buildStepSectionTitle,
  formatMergedSection,
  renderTemplateString,
  renderTemplateStringWithDedup,
} from "./templateRenderer";
import {
  getTemplateWriteNoteActions,
  type TemplateChapterResult,
} from "./types";
import { buildContentInput } from "./templateInput";
import {
  isStepManagedBySlotResume,
  normalizeSlotId,
  resolveSingleStepSlotId,
  extractSlotInnerMarkdown,
} from "./templateStepSlots";
import {
  type StepExecutionContext,
  withDynamicHeader,
  runStepActions,
  recordSlotWrite,
} from "./templateStepExecution";

function resolveChapterSlotId(
  stepId: string,
  chapterId: string,
  existingHtml: string,
): string {
  const candidates = [
    normalizeSlotId(`${stepId}_${chapterId}`),
    normalizeSlotId(`chapter_${chapterId}`),
    normalizeSlotId(chapterId),
  ];
  if (existingHtml) {
    for (const candidate of candidates) {
      if (getDeepReadSlotStatus(existingHtml, candidate) !== null) {
        return candidate;
      }
    }
  }
  return candidates[0];
}

function buildUpcomingSingleSlots(
  ctx: StepExecutionContext,
  currentStepIndex: number,
  noteHtml: string,
): AppendTemplateSlotItem[] {
  const { slotResumeBinding, template, contextSnapshot } = ctx;
  if (!slotResumeBinding || slotResumeBinding.action.contentSource === "step") {
    return [];
  }
  const items: AppendTemplateSlotItem[] = [];
  for (let i = currentStepIndex + 1; i < template.steps.length; i++) {
    const candidate = template.steps[i];
    if (candidate.mode === "chapter_loop") {
      break;
    }
    if (candidate.mode !== "single" || !candidate.includeInMergedOutput) {
      continue;
    }
    const title =
      buildStepSectionTitle(candidate, contextSnapshot)
        .replace(/^#+\s*/, "")
        .trim() || candidate.name;
    items.push({
      id: resolveSingleStepSlotId(candidate.id, noteHtml),
      title,
      headingLevel: 2,
    });
  }
  return items;
}

export async function executeChapterLoopStep(
  ctx: StepExecutionContext,
): Promise<void> {
  const {
    template,
    parentItem,
    contextSnapshot,
    options,
    session,
    slotResumeBinding,
    state,
    stepResults,
    mergedEntries,
    slotManagedStepIds,
    pendingSingleStepSlots,
    recordResponse,
    step,
    stepIndex,
    stepBaseProgress,
    slotResumeAction,
    stepPlans,
    existingPlanMeta,
    callModelChatIsolated,
  } = ctx;
  const totalSteps = template.steps.length;
  const cfg = step.chapterConfig;
  if (!cfg) {
    throw new Error(
      getString("template-error-invalid-template", {
        args: { reason: `chapter_loop step "${step.id}" missing config` },
      }),
    );
  }

  const maxChapters = clampDeepReadChapterLimit(cfg.maxChapters || 12);

  // 6a. 读取或规划章节结构 JSON
  let chapters: ChapterInfo[] = [];
  let restoredFromPlanMeta = false;
  if (state.activeResumeHtml) {
    const planMeta = extractTemplatePlanMetadata(state.activeResumeHtml);
    if (planMeta?.stepPlans?.[step.id]?.length) {
      chapters = planMeta.stepPlans[step.id];
      restoredFromPlanMeta = true;
    } else if (
      planMeta?.chapters?.length &&
      (!planMeta.stepId || planMeta.stepId === step.id)
    ) {
      chapters = planMeta.chapters;
      restoredFromPlanMeta = true;
    }
  }

  if (!chapters.length) {
    options.onProgress?.({
      stage: "chapter-planning",
      progress: stepBaseProgress,
      message: getString("template-progress-chapter-planning", {
        args: { step: step.name },
      }),
      stepId: step.id,
      stepName: step.name,
    });

    const planningPreference = cfg.planningPreference?.trim() || "";
    const resolveCurrentHeadingTree = () => {
      const tree =
        ctx.attachmentPayload?.textSource === "mineru-markdown" &&
        !ctx.attachmentPayload.isBase64
          ? parseMarkdownHeadingTree(ctx.attachmentPayload.content)
          : null;
      const text = tree?.usable ? formatHeadingTreeForPlanning(tree) : "";
      return {
        tree,
        text,
        usable: Boolean(tree?.usable && text),
      };
    };

    const runChapterPlanAttempt = async (allowHeadingTree: boolean) => {
      let lastUsedHeadingTree = false;
      let lastHeadingTree: ReturnType<typeof parseMarkdownHeadingTree> | null =
        null;

      // 在 buildPlanRequest 内动态基于最新 ctx.attachmentPayload / ctx.prefixPlan 生成，
      // 确保脱离显式绑定伙伴后不会残留对方专属全文的标题树预览。
      const buildPlanRequest = (
        withResponseFormat: boolean,
      ): LLMChatRequest => {
        const currentTree = allowHeadingTree
          ? resolveCurrentHeadingTree()
          : { tree: null, text: "", usable: false };
        const effectiveUseHeadingTree = Boolean(
          allowHeadingTree && currentTree.usable,
        );
        lastUsedHeadingTree = effectiveUseHeadingTree;
        lastHeadingTree = effectiveUseHeadingTree ? currentTree.tree : null;

        const systemPrompt = effectiveUseHeadingTree
          ? buildChapterPlanningSystemPrompt({
              maxChapters,
              planningPreference,
              hasHeadingTree: true,
            })
          : ctx.prefixPlan.systemPrompt;
        const userPrompt = buildChapterPlanningUserPrompt({
          title: contextSnapshot.title,
          abstract: contextSnapshot.abstract,
          headingTreeText: effectiveUseHeadingTree
            ? currentTree.text
            : undefined,
          maxChapters,
          planningPreference,
          includeRules: !effectiveUseHeadingTree,
        });
        return {
          content: effectiveUseHeadingTree
            ? { kind: "text", text: "" }
            : buildContentInput(ctx.attachmentPayload),
          skipOutputLanguage: true,
          conversation: [{ role: "user", content: userPrompt }],
          generation: {
            systemPrompt,
            ...(effectiveUseHeadingTree
              ? {}
              : {
                  ...(ctx.prefixPlan.staticPrefixBlocks
                    ? { staticPrefixBlocks: ctx.prefixPlan.staticPrefixBlocks }
                    : {}),
                  ...(ctx.prefixPlan.postDocumentPrefix
                    ? { postDocumentPrefix: ctx.prefixPlan.postDocumentPrefix }
                    : {}),
                  promptCacheKey: ctx.prefixPlan.promptCacheKey,
                }),
            ...(withResponseFormat
              ? {
                  responseFormat: buildChapterPlanResponseFormat(
                    effectiveUseHeadingTree,
                  ),
                }
              : {}),
            reasoningEffort: template.generationOverrides?.reasoningEffort,
          },
          transport: { abortSignal: options.abortSignal },
        };
      };

      let response: LLMResponse;
      try {
        response = await callModelChatIsolated(() => buildPlanRequest(true));
      } catch (error) {
        if (
          !isAbortError(error, options.abortSignal) &&
          isStructuredOutputUnsupportedError(error)
        ) {
          response = await callModelChatIsolated(() => buildPlanRequest(false));
        } else {
          throw error;
        }
      }

      recordResponse(response);
      return {
        response,
        parsed: parseChapterStructureResult(response.text, maxChapters),
        usedHeadingTree: lastUsedHeadingTree,
        headingTree: lastHeadingTree,
      };
    };

    const initialHeadingTree = resolveCurrentHeadingTree();
    let attempt = initialHeadingTree.usable
      ? await runChapterPlanAttempt(true)
      : await runChapterPlanAttempt(false);

    let usedHeadingTree = false;
    let usedHeadingTreeData = attempt.headingTree;
    if (attempt.usedHeadingTree) {
      if (attempt.parsed.status === "chapters") {
        usedHeadingTree = true;
      } else {
        attempt = await runChapterPlanAttempt(false);
        usedHeadingTreeData = attempt.headingTree;
      }
    }

    state.lastResponse = attempt.response;
    const parsed = attempt.parsed;

    if (parsed.status === "empty") {
      throw Object.assign(
        new Error(getString("template-error-chapter-planning-empty")),
        {
          name: "TemplateChapterPlanningEmptyError",
          suppressTaskRetry: true,
        },
      );
    }

    if (parsed.status === "invalid") {
      const preview = attempt.response.text
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 400);
      throw Object.assign(
        new Error(
          `${getString("template-error-chapter-planning")}\n${preview || "(empty response)"}`,
        ),
        { name: "TemplateChapterPlanningError", suppressTaskRetry: true },
      );
    }

    chapters = parsed.chapters.slice(0, maxChapters);
    if (usedHeadingTree && usedHeadingTreeData) {
      chapters = enrichChaptersWithHeadingTree(chapters, usedHeadingTreeData);
    }

    if (cfg.confirmChaptersBeforeRun === true && !restoredFromPlanMeta) {
      options.onProgress?.({
        stage: "chapter-confirming",
        progress: stepBaseProgress,
        message: getString("template-progress-chapter-confirming", {
          args: { step: step.name },
        }),
        stepId: step.id,
        stepName: step.name,
      });
      const request = {
        itemTitle: contextSnapshot.title || template.name,
        stepId: step.id,
        stepName: step.name,
        chapters,
        maxChapters,
        usedHeadingTree,
      };
      let confirmed: ChapterInfo[] | null;
      if (options.confirmChapters) {
        confirmed = await options.confirmChapters(request);
      } else if (
        typeof Zotero !== "undefined" &&
        typeof Zotero.getMainWindow === "function"
      ) {
        const { openChapterConfirmDialog } =
          await import("../views/ChapterConfirmDialog");
        confirmed = await openChapterConfirmDialog({
          itemTitle: request.itemTitle,
          stepName: request.stepName,
          chapters: request.chapters,
          maxChapters: request.maxChapters,
          usedHeadingTree: request.usedHeadingTree,
          abortSignal: options.abortSignal,
        });
      } else {
        confirmed = chapters;
      }

      if (!confirmed || confirmed.length === 0) {
        throw Object.assign(
          new Error(getString("template-error-chapter-confirm-cancelled")),
          {
            name: "AbortError",
            suppressTaskRetry: true,
            chapterConfirmCancelled: true,
          },
        );
      }
      chapters = confirmed;
    }
  }

  stepPlans[step.id] = chapters;

  // 6b. 若启用 zab:slot 续跑且尚未创建骨架笔记，创建或无损补齐之
  const chapterManagedBySlot = isStepManagedBySlotResume(
    step,
    slotResumeBinding,
  );
  const stepSectionHeading = buildStepSectionTitle(step, contextSnapshot)
    .replace(/^#+\s*/, "")
    .trim();
  const chapterHeadingLevel: 2 | 3 = stepSectionHeading ? 3 : 2;
  const plannedSlots: DeepReadSlot[] = chapters.map((chapter, idx) => {
    const chapterIndex = idx + 1;
    const chapterId = chapter.id || `ch${chapterIndex}`;
    const slotId = resolveChapterSlotId(
      step.id,
      chapterId,
      chapterManagedBySlot ? state.activeResumeHtml : "",
    );
    const sectionTitle = buildChapterSectionTitle(
      step,
      chapter,
      chapterIndex,
      contextSnapshot,
    );
    return {
      id: slotId,
      title: sectionTitle.replace(/^#+\s*/, "").trim(),
      prompt: renderTemplateString(step.promptTemplate, contextSnapshot, {
        stepName: step.name,
        chapter_index: String(chapterIndex),
        chapter_title_zh: chapter.chapter_title_zh || "",
        chapter_title_en: chapter.chapter_title_en || "",
      }),
      phaseId: step.id,
      phaseTitle: step.name,
      phaseType:
        cfg.contextPolicy === "none" ? "independent" : "sequential_dynamic",
      status: "pending",
      headingLevel: chapterHeadingLevel,
      ...(stepSectionHeading ? { sectionHeading: stepSectionHeading } : {}),
    };
  });

  if (chapterManagedBySlot && slotResumeAction) {
    const noteTitle =
      renderTemplateString(
        slotResumeAction.titleTemplate,
        contextSnapshot,
      ).trim() ||
      contextSnapshot.title ||
      template.name;
    const upcomingSingleSlots = buildUpcomingSingleSlots(
      ctx,
      stepIndex,
      state.activeResumeHtml,
    );
    const priorSingleSlots: AppendTemplateSlotItem[] =
      pendingSingleStepSlots.map((entry) => ({
        id: entry.slotId,
        title: entry.title,
        headingLevel: 2,
      }));
    const allInitialSlots: AppendTemplateSlotItem[] = [
      ...priorSingleSlots,
      ...plannedSlots.map((slot) => ({
        id: slot.id,
        title: slot.title,
        headingLevel: slot.headingLevel,
        sectionHeading: slot.sectionHeading,
      })),
      ...upcomingSingleSlots,
    ];

    const activeRestrictedEndpointId =
      session.consumedPinnedEndpointId ||
      existingPlanMeta?.restrictedEndpointId;

    if (
      !state.activeResumeNote ||
      !hasDeepReadV2Slots(state.activeResumeHtml)
    ) {
      let skeletonHtml = buildTemplateChapterSkeletonHtml({
        title: noteTitle,
        templateId: template.id,
        stepId: step.id,
        chapters,
        stepPlans,
        restrictedEndpointId: activeRestrictedEndpointId,
        slots: allInitialSlots,
      });
      for (const entry of pendingSingleStepSlots) {
        skeletonHtml = fillDeepReadSlot(
          skeletonHtml,
          entry.slotId,
          entry.output,
          entry.title,
          "done",
          2,
        );
        slotManagedStepIds.add(entry.step.id);
      }
      pendingSingleStepSlots.length = 0;
      const overwriteTarget =
        state.activeResumeNote ||
        (slotResumeAction.writeMode === "overwrite"
          ? await findMatchingTemplateNoteForOverwrite({
              item: parentItem,
              templateId: template.id,
              allowTagFallback:
                getTemplateWriteNoteActions(template).length === 1,
              titleTemplate: slotResumeAction.titleTemplate,
              context: contextSnapshot,
            })
          : null);
      const saved = await saveTemplateSkeletonNote({
        item: parentItem,
        templateId: template.id,
        title: noteTitle,
        html: skeletonHtml,
        noteTags: slotResumeAction.noteTags,
        existingNote: overwriteTarget,
        protection: options,
      });
      state.activeResumeNote = saved.note;
      state.activeResumeHtml = skeletonHtml;
      await recordSlotWrite(state, options, saved.created, {
        slotPartial: true,
        forceUpdate: true,
        savedHtml: skeletonHtml,
      });
    } else {
      state.activeResumeHtml = await updateTemplateSlotNote({
        onSaved: (savedHtml) =>
          recordSlotWrite(state, options, false, {
            slotPartial: true,
            forceUpdate: true,
            savedHtml,
          }),
        parentItem,
        templateId: template.id,
        note: state.activeResumeNote,
        updater: (html) => {
          const withSlots = appendTemplateSlotsToNoteHtml(
            html,
            allInitialSlots,
          );
          return upsertTemplatePlanMetadataComment(withSlots, {
            templateId: template.id,
            stepId: existingPlanMeta?.stepId || step.id,
            chapters: existingPlanMeta?.chapters?.length
              ? existingPlanMeta.chapters
              : chapters,
            stepPlans,
            restrictedEndpointId: activeRestrictedEndpointId,
          });
        },
      });
    }
    slotManagedStepIds.add(step.id);
  }

  // 6c. 逐章执行（支持 full_history / none 与独立章节先预热首章再并发）
  const isFullHistory = cfg.contextPolicy !== "none";
  const chapterResults: TemplateChapterResult[] = new Array(chapters.length);
  const history: ConversationMessage[] = [];

  const runSingleChapter = async (
    idx: number,
    batchControl?: {
      signal: LLMAbortSignal;
      hasError: () => boolean;
      recordFailure: (error: unknown) => void;
    },
  ): Promise<void> => {
    const effectiveSignal = batchControl?.signal ?? options.abortSignal;
    const chapter = chapters[idx];
    const slot = plannedSlots[idx];
    const chapterIndex = idx + 1;
    const sectionTitle = buildChapterSectionTitle(
      step,
      chapter,
      chapterIndex,
      contextSnapshot,
    );
    let markedRunning = false;
    let slotWriteFailed = false;

    try {
      const buildChapterPrompt = () => {
        const rendered = renderTemplateStringWithDedup(
          step.promptTemplate,
          contextSnapshot,
          {
            stepName: step.name,
            chapter_index: String(chapterIndex),
            chapter_title_zh: chapter.chapter_title_zh || "",
            chapter_title_en: chapter.chapter_title_en || "",
          },
          ctx.prefixPlan.injectedLargeVars,
        );
        return idx === 0 || !isFullHistory
          ? withDynamicHeader(ctx.prefixPlan.dynamicHeader, rendered)
          : rendered;
      };

      if (
        chapterManagedBySlot &&
        state.activeResumeNote &&
        state.activeResumeHtml &&
        isDeepReadSlotDone(state.activeResumeHtml, slot.id)
      ) {
        const existingContent = extractSlotInnerMarkdown(
          state.activeResumeHtml,
          slot.id,
        );
        if (existingContent && isFullHistory) {
          history.push(
            { role: "user", content: buildChapterPrompt() },
            { role: "assistant", content: existingContent },
          );
        }
        chapterResults[idx] = {
          chapter,
          index: chapterIndex,
          slotId: slot.id,
          sectionTitle,
          output: existingContent,
          status: "resumed",
        };
        return;
      }

      throwIfAborted(effectiveSignal);
      options.onProgress?.({
        stage: "chapter",
        progress:
          stepBaseProgress +
          Math.round(
            ((idx + 0.5) / Math.max(1, chapters.length)) * (65 / totalSteps),
          ),
        message: getString("template-progress-chapter-item", {
          args: {
            step: step.name,
            index: chapterIndex,
            total: chapters.length,
            title:
              chapter.chapter_title_zh ||
              chapter.chapter_title_en ||
              `Ch ${chapterIndex}`,
          },
        }),
        stepId: step.id,
        stepName: step.name,
        chapterIndex,
        chapterTotal: chapters.length,
        chapterTitle: chapter.chapter_title_zh || chapter.chapter_title_en,
      });

      if (chapterManagedBySlot && state.activeResumeNote) {
        throwIfAborted(effectiveSignal);
        try {
          state.activeResumeHtml = await updateTemplateSlotNote({
            onSaved: (savedHtml) =>
              recordSlotWrite(state, options, false, {
                slotPartial: true,
                forceUpdate: true,
                savedHtml,
              }),
            parentItem,
            templateId: template.id,
            note: state.activeResumeNote,
            updater: (html) =>
              markDeepReadSlotRunning(
                html,
                slot.id,
                slot.title,
                chapterHeadingLevel,
              ),
          });
          markedRunning = true;
        } catch (slotErr) {
          slotWriteFailed = true;
          throw slotErr;
        }
      }

      let sentChapterPrompt = "";
      throwIfAborted(effectiveSignal);
      const response = await callModelChatIsolated(() => {
        sentChapterPrompt = buildChapterPrompt();
        const conversation: ConversationMessage[] = isFullHistory
          ? [...history, { role: "user", content: sentChapterPrompt }]
          : [{ role: "user", content: sentChapterPrompt }];
        return {
          content: buildContentInput(ctx.attachmentPayload),
          conversation,
          outputLanguage: template.outputLanguage,
          generation: {
            ...template.generationOverrides,
            systemPrompt: ctx.prefixPlan.systemPrompt,
            ...(ctx.prefixPlan.staticPrefixBlocks
              ? { staticPrefixBlocks: ctx.prefixPlan.staticPrefixBlocks }
              : {}),
            ...(ctx.prefixPlan.postDocumentPrefix
              ? { postDocumentPrefix: ctx.prefixPlan.postDocumentPrefix }
              : {}),
            outputLanguagePlacement: ctx.prefixPlan.outputLanguagePlacement,
            promptCacheKey: ctx.prefixPlan.promptCacheKey,
          },
          transport: { abortSignal: effectiveSignal },
          onProgress: (chunk) => options.onStreamChunk?.(chunk, step.id),
        };
      });
      throwIfAborted(effectiveSignal);
      recordResponse(response);
      state.lastResponse = response;
      const chapterOutput = response.text.trim();

      if (isFullHistory) {
        history.push(
          { role: "user", content: sentChapterPrompt },
          { role: "assistant", content: chapterOutput },
        );
      }

      if (chapterManagedBySlot && state.activeResumeNote) {
        throwIfAborted(effectiveSignal);
        try {
          state.activeResumeHtml = await updateTemplateSlotNote({
            onSaved: (savedHtml) =>
              recordSlotWrite(state, options, false, {
                slotPartial: true,
                forceUpdate: true,
                savedHtml,
              }),
            parentItem,
            templateId: template.id,
            note: state.activeResumeNote,
            updater: (html) => {
              const filled = fillDeepReadSlot(
                html,
                slot.id,
                chapterOutput,
                slot.title,
                "done",
                chapterHeadingLevel,
              );
              if (session.consumedPinnedEndpointId) {
                const currentMeta = extractTemplatePlanMetadata(filled);
                if (
                  currentMeta &&
                  currentMeta.restrictedEndpointId !==
                    session.consumedPinnedEndpointId
                ) {
                  return upsertTemplatePlanMetadataComment(filled, {
                    ...currentMeta,
                    restrictedEndpointId: session.consumedPinnedEndpointId,
                  });
                }
              }
              return filled;
            },
          });
        } catch (slotErr) {
          slotWriteFailed = true;
          throw slotErr;
        }
      }

      chapterResults[idx] = {
        chapter,
        index: chapterIndex,
        slotId: slot.id,
        sectionTitle,
        output: chapterOutput,
        status: "completed",
      };
    } catch (error) {
      if (batchControl) {
        if (isAbortError(error, effectiveSignal)) {
          // 并发兄弟章节被连带中止时，交由 Promise.allSettled 收尾阶段统一重置 running 槽位。
          throw error;
        }
        if (!batchControl.hasError()) {
          batchControl.recordFailure(error);
        }
        if (
          chapterManagedBySlot &&
          state.activeResumeNote &&
          markedRunning &&
          !slotWriteFailed
        ) {
          const message =
            error instanceof Error ? error.message : String(error);
          try {
            state.activeResumeHtml = await updateTemplateSlotNote({
              onSaved: (savedHtml) =>
                recordSlotWrite(state, options, false, {
                  slotPartial: true,
                  forceUpdate: true,
                  savedHtml,
                }),
              parentItem,
              templateId: template.id,
              note: state.activeResumeNote,
              updater: (html) =>
                fillDeepReadSlot(
                  html,
                  slot.id,
                  message,
                  slot.title,
                  "error",
                  chapterHeadingLevel,
                ),
            });
          } catch {
            // 不以次生写笔记错误覆盖 firstError。
          }
        }
        throw error;
      }

      if (chapterManagedBySlot && state.activeResumeNote && markedRunning) {
        if (isAbortError(error, options.abortSignal) || slotWriteFailed) {
          try {
            state.activeResumeHtml = await updateTemplateSlotNote({
              onSaved: (savedHtml) =>
                recordSlotWrite(state, options, false, {
                  slotPartial: true,
                  forceUpdate: true,
                  savedHtml,
                }),
              parentItem,
              templateId: template.id,
              note: state.activeResumeNote,
              updater: (html) => resetRunningDeepReadSlots(html),
            });
          } catch {
            // 保持原始中止或写槽位错误。
          }
        } else {
          const message =
            error instanceof Error ? error.message : String(error);
          try {
            state.activeResumeHtml = await updateTemplateSlotNote({
              onSaved: (savedHtml) =>
                recordSlotWrite(state, options, false, {
                  slotPartial: true,
                  forceUpdate: true,
                  savedHtml,
                }),
              parentItem,
              templateId: template.id,
              note: state.activeResumeNote,
              updater: (html) =>
                fillDeepReadSlot(
                  html,
                  slot.id,
                  message,
                  slot.title,
                  "error",
                  chapterHeadingLevel,
                ),
            });
          } catch {
            // 写入 error 槽位失败时降级重置 running 状态，避免残留运行中标记，同时保持原始模型错误。
            try {
              state.activeResumeHtml = await updateTemplateSlotNote({
                onSaved: (savedHtml) =>
                  recordSlotWrite(state, options, false, {
                    slotPartial: true,
                    forceUpdate: true,
                    savedHtml,
                  }),
                parentItem,
                templateId: template.id,
                note: state.activeResumeNote,
                updater: (html) => resetRunningDeepReadSlots(html),
              });
            } catch {
              // 保持原始错误。
            }
          }
        }
      }
      throw error;
    }
  };

  const concurrency =
    cfg.contextPolicy === "none" && cfg.concurrency
      ? Math.max(1, Math.min(8, Math.round(cfg.concurrency)))
      : 1;

  if (concurrency > 1) {
    const pendingIndices: number[] = [];
    for (let idx = 0; idx < chapters.length; idx++) {
      const slot = plannedSlots[idx];
      if (
        chapterManagedBySlot &&
        state.activeResumeNote &&
        state.activeResumeHtml &&
        isDeepReadSlotDone(state.activeResumeHtml, slot.id)
      ) {
        await runSingleChapter(idx);
      } else {
        pendingIndices.push(idx);
      }
    }
    if (pendingIndices.length > 0) {
      // 先串行执行首个未完成章节以完成论文前缀缓存预热，再并发执行其余章节
      const warmupIdx = pendingIndices.shift()!;
      await runSingleChapter(warmupIdx);
    }
    if (pendingIndices.length > 0) {
      const createLinkedBatchController = () => {
        const listeners: Array<() => void> = [];
        let aborted = false;
        let reason: unknown;
        const signal: LLMAbortSignal = {
          get aborted() {
            return aborted;
          },
          get reason() {
            return reason;
          },
          addEventListener(type: "abort", listener: () => void) {
            if (type !== "abort") return;
            if (aborted) listener();
            else listeners.push(listener);
          },
          removeEventListener(type: "abort", listener: () => void) {
            if (type !== "abort") return;
            const pos = listeners.indexOf(listener);
            if (pos >= 0) listeners.splice(pos, 1);
          },
        };
        const abort = (nextReason?: unknown) => {
          if (aborted) return;
          aborted = true;
          reason = nextReason;
          for (const listener of [...listeners]) {
            try {
              listener();
            } catch {
              // Ignore listener errors during cascading abort.
            }
          }
          listeners.length = 0;
        };
        const parentSignal = options.abortSignal;
        const onParentAbort = () =>
          abort((parentSignal as { reason?: unknown })?.reason);
        if (parentSignal) {
          if (parentSignal.aborted) {
            onParentAbort();
          } else {
            parentSignal.addEventListener?.("abort", onParentAbort);
          }
        }
        return {
          signal,
          abort,
          dispose: () => {
            parentSignal?.removeEventListener?.("abort", onParentAbort);
          },
        };
      };

      const batchAbort = createLinkedBatchController();
      let hasError = false;
      let firstError: unknown;
      const batchControl = {
        signal: batchAbort.signal,
        hasError: () => hasError,
        recordFailure: (error: unknown) => {
          if (!hasError) {
            hasError = true;
            firstError = error;
            batchAbort.abort(error);
          }
        },
      };

      let nextPos = 0;
      const workerCount = Math.min(concurrency, pendingIndices.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (
          nextPos < pendingIndices.length &&
          !hasError &&
          !batchAbort.signal.aborted
        ) {
          const targetIdx = pendingIndices[nextPos++];
          await runSingleChapter(targetIdx, batchControl);
        }
      });
      const settled = await Promise.allSettled(workers);
      batchAbort.dispose();

      const rejected = settled.find(
        (item): item is PromiseRejectedResult => item.status === "rejected",
      );
      if (hasError || rejected) {
        if (chapterManagedBySlot && state.activeResumeNote) {
          try {
            state.activeResumeHtml = await updateTemplateSlotNote({
              onSaved: (savedHtml) =>
                recordSlotWrite(state, options, false, {
                  slotPartial: true,
                  forceUpdate: true,
                  savedHtml,
                }),
              parentItem,
              templateId: template.id,
              note: state.activeResumeNote,
              updater: (html) => resetRunningDeepReadSlots(html),
            });
          } catch {
            // 不以次生写笔记错误覆盖 firstError。
          }
        }
        throw hasError ? firstError : rejected!.reason;
      }
    }
  } else {
    for (let idx = 0; idx < chapters.length; idx++) {
      await runSingleChapter(idx);
    }
  }

  const chapterBlocks = chapterResults
    .map((res) => formatMergedSection(res.sectionTitle, res.output))
    .join("\n\n")
    .trim();
  const combinedChapterMarkdown = stepSectionHeading
    ? formatMergedSection(`## ${stepSectionHeading}`, chapterBlocks)
    : chapterBlocks;

  contextSnapshot.stepOutputs[step.id] = combinedChapterMarkdown;
  contextSnapshot.previousOutput = combinedChapterMarkdown;
  mergedEntries.push({
    step,
    content: combinedChapterMarkdown,
  });

  const currentMerged = assembleMergedOutput(mergedEntries);
  contextSnapshot.mergedOutput = currentMerged;
  await ctx.onStepOutputReady?.(
    step,
    combinedChapterMarkdown,
    stepSectionHeading ? `## ${stepSectionHeading}` : undefined,
  );

  const stepActionResults = await runStepActions(
    ctx,
    currentMerged,
    state.lastResponse,
  );
  stepResults.push({
    stepId: step.id,
    stepName: step.name,
    mode: step.mode,
    output: combinedChapterMarkdown,
    sectionTitle: stepSectionHeading ? `## ${stepSectionHeading}` : undefined,
    includedInMergedOutput: step.includeInMergedOutput,
    chapters: chapterResults,
    actionResults: stepActionResults,
    response: state.lastResponse,
  });
}
