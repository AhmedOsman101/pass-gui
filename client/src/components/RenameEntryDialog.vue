<script lang="ts" setup>
import { computed, ref, watch } from "vue";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Logger } from "@/lib/logger";
import { buildIndex } from "@/lib/tree-index";
import { Fs } from "@/services/filesystem";
import { useEntryTreeStore } from "@/stores/entry-tree";

const props = defineProps<{
  currentPath: string;
  nodeType?: "FILE" | "DIRECTORY";
  open?: boolean;
}>();

const emit = defineEmits<{
  "update:open": [value: boolean];
}>();

const treeStore = useEntryTreeStore();

const newName = ref("");
const currentName = ref("");
const parentDir = ref("");
const isSubmitting = ref(false);
const formError = ref<string | null>(null);

const isDirectory = computed(() => props.nodeType === "DIRECTORY");
const dialogTitle = computed(() =>
  isDirectory.value ? "Rename Folder" : "Rename Entry"
);

watch(
  () => props.open,
  open => {
    if (!open) return;
    formError.value = null;

    void (async () => {
      const parts = await Fs.getPathParts(props.currentPath);
      if (parts.isError()) {
        await Logger.error(
          `RenameEntryDialog: cannot split "${props.currentPath}": ${parts.error.message}`
        );
        return;
      }
      currentName.value = parts.ok.filename;
      parentDir.value = parts.ok.parentPath;
      newName.value = parts.ok.filename;
    })();
  },
  { immediate: true }
);

async function handleSubmit(): Promise<void> {
  const name = newName.value.trim();
  if (!name) {
    formError.value = "Name is required";
    return;
  }

  if (name === currentName.value) {
    formError.value = "Name is the same as current name";
    return;
  }

  const fullPath = parentDir.value ? `${parentDir.value}/${name}` : name;

  // Fast-fail against the loaded tree; Entries.move re-checks on disk
  // and stays the authoritative no-clobber guard.
  if (buildIndex(treeStore.tree).byPath.has(fullPath)) {
    formError.value = `Entry already exists: ${fullPath}`;
    return;
  }

  isSubmitting.value = true;
  formError.value = null;

  const result = await treeStore.moveEntry(
    props.currentPath,
    fullPath,
    props.nodeType
  );

  isSubmitting.value = false;

  result.match({
    okFn: () => {
      emit("update:open", false);
    },
    errFn: e => {
      formError.value = e.message;
    },
  });
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{{ dialogTitle }}</DialogTitle>
        <DialogDescription>
          Rename <code class="font-mono">{{ currentPath }}</code>
        </DialogDescription>
      </DialogHeader>

      <form class="space-y-4" @submit.prevent="handleSubmit">
        <div class="space-y-2">
          <label class="text-sm font-medium" for="new-name">New name</label>
          <input
            class="border-input bg-background ring-offset-background placeholder:text-muted-foreground focus:ring-ring w-full rounded-md border px-3 py-2 font-mono text-sm focus:ring-2 focus:ring-offset-2 focus:outline-none"
            id="new-name"
            type="text"
            v-model="newName"
            :placeholder="currentName"
          >
        </div>

        <p class="text-destructive text-sm" v-if="formError">
          {{ formError }}
        </p>

        <DialogFooter>
          <Button type="submit" :disabled="isSubmitting">
            {{ isSubmitting ? "Renaming..." : "Rename" }}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
