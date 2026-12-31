"use client";

import { useEffect, useState } from "react";
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  arrayMove,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { createClient } from "@/lib/data/client";
import type { Pipeline, PipelineStage } from "@/types";
import {
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionSelect } from "@/components/ui/option-select";
import { useWorkspaceChannels } from "@/hooks/use-workspace-channels";
import { AiMovesSection, useAiMoves } from "./ai-moves";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Check,
  Trash2,
  Plus,
  GripVertical,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

const STAGE_COLORS = [
  "#3b82f6",
  "#6366f1",
  "#8b5cf6",
  "#ec4899",
  "#f43f5e",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#14b8a6",
  "#06b6d4",
];

/** v1.3-i: days before the close date a deal's owner is reminded ("" = off). The database allows 0 to 30. */
const CLOSING_REMINDER_DAYS = ["", "0", "1", "3", "7"];

interface PipelineSettingsProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pipeline: Pipeline;
  stages: PipelineStage[];
  onPipelinesChanged: () => void;
  onStagesChanged: () => void;
}

export function PipelineSettings({
  open,
  onOpenChange,
  pipeline,
  stages,
  onPipelinesChanged,
  onStagesChanged,
}: PipelineSettingsProps) {
  const t = useTranslations("Pipelines.settings");
  const db = createClient();
  const tasksOn = useWorkspaceChannels().data?.tasks === true;

  const [name, setName] = useState(pipeline.name);
  const [closingDays, setClosingDays] = useState(String(pipeline.closing_reminder_days ?? ""));
  const [localStages, setLocalStages] = useState<PipelineStage[]>(stages);
  const [newStageName, setNewStageName] = useState("");
  const [newStageColor, setNewStageColor] = useState(STAGE_COLORS[0]);
  const [saving, setSaving] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const aiMoves = useAiMoves(pipeline.id, open);

  // Reset form state when the dialog opens or its prop inputs change
  // — legitimate prop-driven sync.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!open) return;
    setName(pipeline.name);
    setClosingDays(String(pipeline.closing_reminder_days ?? ""));
    setLocalStages([...stages].sort((a, b) => a.position - b.position));
    setShowDeleteConfirm(false);
  }, [open, pipeline, stages]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  );

  function handleReorder(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = localStages.findIndex((s) => s.id === active.id);
    const newIndex = localStages.findIndex((s) => s.id === over.id);
    if (oldIndex < 0 || newIndex < 0) return;
    setLocalStages(arrayMove(localStages, oldIndex, newIndex));
  }

  async function handleSave() {
    setSaving(true);
    // First, so a step that is refused leaves the window open with everything still in it.
    if (!(await aiMoves.save())) {
      setSaving(false);
      return;
    }

    // One upsert for all stages — batches N stage writes into a single
    // round-trip. Previous implementation did N sequential UPDATEs which
    // latency-scaled linearly with stage count.
    const stageRows = localStages.map((s, i) => ({
      id: s.id,
      pipeline_id: s.pipeline_id,
      name: s.name,
      color: s.color,
      position: i,
    }));

    const [renameRes, stagesRes] = await Promise.all([
      db
        .from("pipelines")
        .update({ name: name.trim(), ...(tasksOn ? { closing_reminder_days: closingDays === "" ? null : Number(closingDays) } : {}) })
        .eq("id", pipeline.id),
      db.from("pipeline_stages").upsert(stageRows, { onConflict: "id" }),
    ]);

    setSaving(false);

    if (renameRes.error || stagesRes.error) {
      toast.error(t("toastFailedSave"));
      return;
    }

    onOpenChange(false);
    onPipelinesChanged();
    onStagesChanged();
    toast.success(t("toastSaved"));
  }

  async function handleAddStage() {
    const trimmed = newStageName.trim();
    if (!trimmed) return;
    const { data, error } = await db
      .from("pipeline_stages")
      .insert({
        pipeline_id: pipeline.id,
        name: trimmed,
        color: newStageColor,
        position: localStages.length,
      })
      .select()
      .single();
    if (error || !data) {
      toast.error(t("toastFailedAddStage"));
      return;
    }
    setLocalStages([...localStages, data as PipelineStage]);
    setNewStageName("");
    setNewStageColor(STAGE_COLORS[(localStages.length + 1) % STAGE_COLORS.length]);
  }

  async function handleRemoveStage(stageId: string) {
    // Refuse to delete if deals still reference the stage (FK would fail).
    const { count } = await db
      .from("deals")
      .select("id", { count: "exact", head: true })
      .eq("stage_id", stageId);
    if (count && count > 0) {
      toast.error(t("toastMoveOrDeleteDeals"));
      return;
    }
    const { error } = await db
      .from("pipeline_stages")
      .delete()
      .eq("id", stageId);
    if (error) {
      toast.error(t("toastFailedDeleteStage"));
      return;
    }
    setLocalStages(localStages.filter((s) => s.id !== stageId));
    aiMoves.stageRemoved(stageId);
  }

  async function handleDeletePipeline() {
    // ON DELETE CASCADE handles deals + stages.
    const { error } = await db
      .from("pipelines")
      .delete()
      .eq("id", pipeline.id);
    if (error) {
      toast.error(t("toastFailedDeletePipeline"));
      return;
    }
    onOpenChange(false);
    onPipelinesChanged();
    toast.success(t("toastDeleted"));
  }

  return (
    <>
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="md" className="gap-0 bg-popover border-border p-0" data-support-area="sales.pipelines.settings">
        <SheetHeader className="border-b border-border/50 pr-12">
          <SheetTitle className="text-popover-foreground">{t("managePipeline")}</SheetTitle>
        </SheetHeader>

            <div className="grid flex-1 gap-4 overflow-y-auto p-4">
              <div className="grid gap-2">
                <Label htmlFor="pipeline-name">{t("pipelineName")}</Label>
                <Input
                  id="pipeline-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>

              <div className="grid gap-2">
                <h3 className="text-sm font-medium text-foreground">{t("stages")}</h3>
                <DndContext
                  sensors={sensors}
                  collisionDetection={closestCenter}
                  onDragEnd={handleReorder}
                >
                  <SortableContext
                    items={localStages.map((s) => s.id)}
                    strategy={verticalListSortingStrategy}
                  >
                    <div className="divide-y divide-separator rounded-2xl bg-muted/60">
                      {localStages.map((stage, index) => (
                        <SortableStageRow
                          key={stage.id}
                          stage={stage}
                          onNameChange={(v) => {
                            const updated = [...localStages];
                            updated[index] = { ...updated[index], name: v };
                            setLocalStages(updated);
                          }}
                          onColorChange={(v) => {
                            const updated = [...localStages];
                            updated[index] = { ...updated[index], color: v };
                            setLocalStages(updated);
                          }}
                          onRemove={() => handleRemoveStage(stage.id)}
                          colors={STAGE_COLORS}
                          t={t}
                        />
                      ))}
                    </div>
                  </SortableContext>
                </DndContext>

                {/* Add new stage */}
                <div className="flex items-center gap-2 ps-9 pe-2">
                  <ColorSwatch value={newStageColor} onChange={setNewStageColor} colors={STAGE_COLORS} t={t} />
                  <Input
                    value={newStageName}
                    onChange={(e) => setNewStageName(e.target.value)}
                    placeholder={t("newStageNamePlaceholder")}
                    aria-label={t("newStageNamePlaceholder")}
                    className="text-sm"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleAddStage();
                    }}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleAddStage}
                    disabled={!newStageName.trim()}
                    className="shrink-0"
                  >
                    <Plus aria-hidden />
                    {t("add")}
                  </Button>
                </div>
              </div>

              {tasksOn && (
                <div className="grid gap-2">
                  <Label htmlFor="pipeline-closing-reminder" >{t("closingReminder.label")}</Label>
                  <OptionSelect
                    id="pipeline-closing-reminder"
                    aria-label={t("closingReminder.label")}
                    value={closingDays}
                    onValueChange={setClosingDays}
                    options={[...new Set([...CLOSING_REMINDER_DAYS, closingDays])].map((value) => ({
                      value,
                      label: value === "" ? t("closingReminder.off") : value === "0" ? t("closingReminder.sameDay") : t("closingReminder.days", { count: Number(value) }),
                    }))}
                  />
                  <p className="text-xs text-muted-foreground">{t("closingReminder.help")}</p>
                </div>
              )}

              <AiMovesSection state={aiMoves} stages={localStages} disabled={saving} />
            </div>

            <SheetFooter className="flex-row flex-wrap justify-end border-t border-border/50">
              <Button
                variant="ghost"
                onClick={() => setShowDeleteConfirm(true)}
                className="mr-auto text-destructive"
              >
                {t("deletePipeline")}
              </Button>
              <Button
                variant="outline"
                onClick={() => onOpenChange(false)}
              >
                {t("cancel")}
              </Button>
              <Button
                onClick={handleSave}
                disabled={saving || !name.trim()}
              >
                {saving ? t("saving") : t("saveChanges")}
              </Button>
            </SheetFooter>
      </SheetContent>
    </Sheet>
    <ConfirmDialog
      open={showDeleteConfirm}
      onOpenChange={setShowDeleteConfirm}
      title={t("deletePipeline")}
      body={t("deletePipelineDesc")}
      cancelLabel={t("cancel")}
      confirmLabel={t("deletePipelineBtn")}
      destructive
      onConfirm={handleDeletePipeline}
    />
    </>
  );
}

function SortableStageRow({
  stage,
  onNameChange,
  onColorChange,
  onRemove,
  colors,
  t,
}: {
  stage: PipelineStage;
  onNameChange: (v: string) => void;
  onColorChange: (v: string) => void;
  onRemove: () => void;
  colors: string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  t: any;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: stage.id });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className="flex min-h-11 items-center gap-2 px-2.5 py-1"
    >
      <button
        type="button"
        {...attributes}
        {...listeners}
        className="cursor-grab touch-none text-muted-foreground hover:text-foreground active:cursor-grabbing"
        aria-label={t("dragToReorder")}
      >
        <GripVertical className="h-4 w-4" />
      </button>
      <ColorSwatch value={stage.color} onChange={onColorChange} colors={colors} t={t} />
      <Input
        value={stage.name}
        onChange={(e) => onNameChange(e.target.value)}
        aria-label={t("stageName")}
        className="h-8 flex-1 border-transparent bg-transparent px-2 text-sm text-foreground hover:bg-card focus:bg-card"
      />
      <Button
        variant="ghost"
        size="icon-xs"
        onClick={onRemove}
        aria-label={t("removeStage")}
        className="text-muted-foreground hover:text-destructive"
      >
        <Trash2 className="h-3 w-3" />
      </Button>
    </div>
  );
}

function ColorSwatch({
  value,
  onChange,
  colors,
  t,
}: {
  value: string;
  onChange: (v: string) => void;
  colors: string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  t: any;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger aria-label={t("changeColor")}
        className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-full outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11">
        <span aria-hidden className="size-3.5 rounded-full" style={{ backgroundColor: value }} />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-2">
        <div className="grid grid-cols-5 gap-1">
          {colors.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={t("pickColor", { color: c })}
              aria-pressed={c === value}
              onClick={() => {
                onChange(c);
                setOpen(false);
              }}
              className="grid size-8 cursor-pointer place-items-center rounded-full outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11"
            >
              <span aria-hidden className="grid size-5 place-items-center rounded-full text-white" style={{ backgroundColor: c }}>
                {c === value && <Check className="size-3" strokeWidth={3} />}
              </span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
