<script lang="ts" setup>
import { FolderOpen, Loader2, RefreshCw, TriangleAlert } from "@lucide/vue";
import { toast } from "sonner";
import { computed, onMounted, ref, watch } from "vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Logger } from "@/lib/logger";
import { Dialog as NeuDialog } from "@/services/dialog";
import { Gpg } from "@/services/gpg";
import { Readiness } from "@/services/readiness";
import { StoreRepair } from "@/services/store-repair";
import { StoreValidation } from "@/services/store-validation";
import { useActiveStoreStore } from "@/stores/active-store";
import { useReadinessStore } from "@/stores/readiness";
import type { SecretKey } from "@/types";
import type { ReadinessIssue } from "@/types/readiness";

type StoreStepProps = {
  /** Store path for Re-check and after a successful repair action. */
  storePath: string | null;
};

/**
 * The five store-issue variants this step repairs. `STORE_NOT_FOUND` and
 * `STORE_SCAN_FAILED` belong to the later store-init/select step (#31)
 * and never appear as remediation actions here.
 */
type GpgIdMissingIssue = Extract<
  ReadinessIssue,
  { code: "STORE_GPG_ID_MISSING" }
>;
type GpgIdEmptyIssue = Extract<ReadinessIssue, { code: "STORE_GPG_ID_EMPTY" }>;
type GpgIdParseErrorIssue = Extract<
  ReadinessIssue,
  { code: "STORE_GPG_ID_PARSE_ERROR" }
>;
type UnknownRecipientIssue = Extract<
  ReadinessIssue,
  { code: "STORE_RECIPIENT_UNKNOWN" }
>;
type BehavioralCheckFailedIssue = Extract<
  ReadinessIssue,
  { code: "STORE_BEHAVIORAL_CHECK_FAILED" }
>;

const props = defineProps<StoreStepProps>();
const readiness = useReadinessStore();
const activeStore = useActiveStoreStore();

// --- Keyring picker state (Replace recipient / Create `.gpg-id` actions) ---

const secretKeys = ref<SecretKey[]>([]);
const keysLoadError = ref<string | null>(null);
const createKeyId = ref("");
/** Chosen replacement key, keyed by the unknown recipient's keyId. */
const replaceKeys = ref<Record<string, string>>({});

function keyLabel(key: SecretKey): string {
  const uid = key.userIds?.[0] ?? key.userId ?? "Unknown";
  const shortId = key.keyId.slice(-8);
  return `${uid} (${shortId})`;
}

async function loadKeys(): Promise<void> {
  const result = await Gpg.listSecretKeys();
  if (result.isOk()) {
    secretKeys.value = result.ok;
    keysLoadError.value = null;
  } else {
    keysLoadError.value = result.error.message;
  }
}

onMounted(() => {
  void loadKeys();
});

// --- Repair action state ----------------------------------------------------

/** One lock for every repair action, so Re-check never overlaps a write. */
const actionRunning = ref(false);
const repairError = ref<string | null>(null);
const anyActionActive = computed(() => actionRunning.value);

const canRecheck = computed(
  () =>
    props.storePath !== null &&
    !readiness.isEvaluating &&
    !anyActionActive.value
);

async function recheck(): Promise<void> {
  if (props.storePath === null) return;
  await readiness.evaluate(props.storePath);
}

// --- Store issues -------------------------------------------------------------

const missingIssues = computed(
  () =>
    readiness.snapshot?.issues.filter(
      (issue): issue is GpgIdMissingIssue =>
        issue.code === "STORE_GPG_ID_MISSING"
    ) ?? []
);
const emptyIssues = computed(
  () =>
    readiness.snapshot?.issues.filter(
      (issue): issue is GpgIdEmptyIssue => issue.code === "STORE_GPG_ID_EMPTY"
    ) ?? []
);
const parseErrorIssues = computed(
  () =>
    readiness.snapshot?.issues.filter(
      (issue): issue is GpgIdParseErrorIssue =>
        issue.code === "STORE_GPG_ID_PARSE_ERROR"
    ) ?? []
);
const unknownIssues = computed(
  () =>
    readiness.snapshot?.issues.filter(
      (issue): issue is UnknownRecipientIssue =>
        issue.code === "STORE_RECIPIENT_UNKNOWN"
    ) ?? []
);
const behavioralIssues = computed(
  () =>
    readiness.snapshot?.issues.filter(
      (issue): issue is BehavioralCheckFailedIssue =>
        issue.code === "STORE_BEHAVIORAL_CHECK_FAILED"
    ) ?? []
);

const storeIssues = computed(() => [
  ...missingIssues.value,
  ...emptyIssues.value,
  ...parseErrorIssues.value,
  ...unknownIssues.value,
  ...behavioralIssues.value,
]);

const subtitle = computed(() => {
  if (storeIssues.value.length > 0) {
    return "The active Store has blocking issues — see the remediation actions below.";
  }
  return readiness.snapshot === null
    ? "No readiness snapshot yet — run Re-check to evaluate."
    : "The Store has no blocking issues.";
});

// --- Remediation actions -----------------------------------------------------

/** Writes `.gpg-id` with the picked key — the missing case. */
async function createGpgId(): Promise<void> {
  if (
    props.storePath === null ||
    createKeyId.value === "" ||
    actionRunning.value
  ) {
    return;
  }
  actionRunning.value = true;
  repairError.value = null;

  const result = await StoreRepair.createGpgId(
    props.storePath,
    createKeyId.value
  );
  actionRunning.value = false;

  if (result.isError()) {
    repairError.value = `Could not write .gpg-id: ${result.error.message}`;
    await Logger.error(
      `StoreStep: createGpgId failed: ${result.error.message}`
    );
    toast.error(repairError.value);
    return;
  }

  createKeyId.value = "";
  toast.success("`.gpg-id` created.");
  await readiness.evaluate(props.storePath);
}

/**
 * Replaces one unknown Recipient: the selected key is written on line 1
 * of `.gpg-id` and the old entries are kept as `#` comments.
 */
async function replaceRecipient(issue: UnknownRecipientIssue): Promise<void> {
  const keyId = replaceKeys.value[issue.keyId] ?? "";
  if (props.storePath === null || keyId === "" || actionRunning.value) {
    return;
  }
  actionRunning.value = true;
  repairError.value = null;

  const result = await StoreRepair.replaceRecipient(props.storePath, keyId);
  actionRunning.value = false;

  if (result.isError()) {
    repairError.value = `Could not rewrite .gpg-id: ${result.error.message}`;
    await Logger.error(
      `StoreStep: replaceRecipient failed: ${result.error.message}`
    );
    toast.error(repairError.value);
    return;
  }

  replaceKeys.value[issue.keyId] = "";
  toast.success("Recipient replaced.");
  await readiness.evaluate(props.storePath);
}

// --- Store init / adopt offer (missing or empty Store) -----------------------

type HealthyStore = { name: string; path: string };

const offerOpen = ref(false);
const newStoreName = ref("");
const newStorePath = ref("~/.password-store");
const newKeyId = ref("");
const detection = ref<{
  running: boolean;
  result: { exists: boolean; initialized: boolean } | null;
  error: string | null;
}>({ running: false, result: null, error: null });
const healthyStores = ref<HealthyStore[]>([]);

const nameError = computed(() => {
  const name = newStoreName.value.trim();
  if (name === "") return "Store name is required.";
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    return "Name can only contain letters, numbers, hyphens, and underscores.";
  }
  if (activeStore.stores[name]) {
    return "A store with this name already exists.";
  }
  return "";
});

const hasMissingStoreIssues = computed(
  () =>
    readiness.snapshot?.issues.some(
      issue =>
        issue.code === "STORE_DIR_NOT_FOUND" ||
        issue.code === "STORE_DIR_NOT_DIRECTORY"
    ) === true
);

const showInitOffer = computed(
  () => !activeStore.hasStore || hasMissingStoreIssues.value
);

const detectionText = computed(() => {
  if (detection.value.running) {
    return "Checking the Store at this path…";
  }
  if (detection.value.error) {
    return detection.value.error;
  }
  const result = detection.value.result;
  if (!result) {
    if (newStorePath.value.trim() === "") return "Enter the directory path.";
    return "A path without `.gpg-id` is not an initialized Store yet.";
  }
  if (!result.exists) {
    return "Directory does not exist yet — Initialize will create it.";
  }
  if (result.initialized) {
    return "Initialized Store detected — adopt registers it as the Active store.";
  }
  return "Not an initialized store — Initialize will create it.";
});

const initDisabled = computed(
  () =>
    actionRunning.value ||
    detection.value.running ||
    nameError.value !== "" ||
    newKeyId.value === "" ||
    newStorePath.value.trim() === "" ||
    detection.value.error !== null
);

const adoptDisabled = computed(
  () =>
    actionRunning.value ||
    nameError.value !== "" ||
    detection.value.error !== null ||
    detection.value.result?.initialized !== true
);

async function runDetection(path: string): Promise<void> {
  if (path === "") {
    detection.value = { running: false, result: null, error: null };
    return;
  }
  detection.value = { running: true, result: null, error: null };
  try {
    const result = await StoreValidation.validate(path);
    detection.value = {
      running: false,
      result: result.isOk()
        ? { exists: result.ok.exists, initialized: result.ok.initialized }
        : null,
      error: result.isError() ? result.error.message : null,
    };
  } catch (err) {
    detection.value = {
      running: false,
      result: null,
      error: `Could not inspect "${path}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

async function pickFolder(): Promise<void> {
  if (actionRunning.value) return;
  const result = await NeuDialog.showFolderDialog("Select Store directory");
  if (result.isOk() && result.ok) {
    newStorePath.value = result.ok;
    await runDetection(result.ok);
  }
}

/**
 * Re-probes the health of the other configured stores when the readiness
 * snapshot or the store set changes — feeds the fix-first secondary
 * actions ("switch to a healthy Store", "create a new store").
 */
let probeSeq = 0;
watch(
  () => ({
    snapshot: readiness.snapshot,
    stores: activeStore.stores,
    name: activeStore.storeName,
    path: activeStore.storePath,
  }),
  async state => {
    const seq = ++probeSeq;
    if (!state.snapshot) {
      healthyStores.value = [];
      return;
    }
    const probes = Object.entries(activeStore.stores)
      .filter(([name]) => name !== activeStore.storeName)
      .filter(([, cfg]) => cfg.path !== activeStore.storePath)
      .map(async ([name, cfg]): Promise<HealthyStore | null> => {
        try {
          const snap = await Readiness.check(cfg.path);
          return snap.state === "READY" || snap.state === "STORE_EMPTY"
            ? { name, path: cfg.path }
            : null;
        } catch (err) {
          // Best-effort probe: a failed probe is not "healthy".
          await Logger.error(
            `StoreStep: health probe of "${cfg.path}" failed: ${err}`
          );
          return null;
        }
      });
    const settled = await Promise.allSettled(probes);
    if (seq !== probeSeq) return;
    healthyStores.value = settled.flatMap(entry =>
      entry.status === "fulfilled" && entry.value !== null ? [entry.value] : []
    );
  },
  { immediate: true }
);

// Run detection when the offer becomes visible (mount or evaluation lands).
watch(
  () => showInitOffer.value,
  value => {
    if (value) {
      void runDetection(newStorePath.value);
    }
  },
  { immediate: true }
);

async function doInit(): Promise<void> {
  if (initDisabled.value) return;
  const name = newStoreName.value.trim();
  const path = newStorePath.value.trim();
  actionRunning.value = true;
  repairError.value = null;

  const result = await activeStore.createStore(name, {
    path,
    gpgKeyId: newKeyId.value,
  });
  actionRunning.value = false;

  if (result.isError()) {
    repairError.value = `Could not create Store: ${result.error.message}`;
    await Logger.error(
      `StoreStep: createStore("${name}") failed: ${result.error.message}`
    );
    toast.error(repairError.value);
    return;
  }

  toast.success(`Store "${name}" created — switching to it.`);
  await switchTo(name);
  newStoreName.value = "";
  newKeyId.value = "";
  offerOpen.value = false;
}

async function doAdopt(): Promise<void> {
  if (adoptDisabled.value) return;
  const name = newStoreName.value.trim();
  const path = newStorePath.value.trim();
  actionRunning.value = true;
  repairError.value = null;

  const result = await activeStore.addStore(name, { path });
  actionRunning.value = false;

  if (result.isError()) {
    repairError.value = `Could not adopt Store: ${result.error.message}`;
    await Logger.error(
      `StoreStep: addStore("${name}") failed: ${result.error.message}`
    );
    toast.error(repairError.value);
    return;
  }

  toast.success(`Store "${name}" adopted — switching to it.`);
  await switchTo(name);
}

/**
 * Activates `name` as the Active store: `switchStore` applies the path
 * first, then Re-check runs so the step machine can advance.
 */
async function switchTo(name: string): Promise<void> {
  if (actionRunning.value) return;
  actionRunning.value = true;
  repairError.value = null;

  const result = await activeStore.switchStore(name);
  if (result.isError()) {
    repairError.value = `Could not switch to Store "${name}": ${result.error.message}`;
    await Logger.error(
      `StoreStep: switchStore("${name}") failed: ${result.error.message}`
    );
    toast.error(repairError.value);
    actionRunning.value = false;
    return;
  }

  toast.success(`Switched to Store "${name}".`);
  const target = activeStore.storePath;
  if (target !== null) {
    await readiness.evaluate(target);
  }
  actionRunning.value = false;
}
</script>

<template>
  <section class="space-y-4">
    <div class="flex items-center justify-between gap-2">
      <div>
        <p class="text-sm font-medium">Store</p>
        <p class="text-muted-foreground text-xs">{{ subtitle }}</p>
      </div>
      <Button
        size="sm"
        variant="outline"
        :disabled="!canRecheck"
        @click="recheck"
      >
        <Loader2 class="size-3.5 animate-spin" v-if="readiness.isEvaluating" />
        <RefreshCw class="size-3.5" v-else />
        {{ readiness.isEvaluating ? "Checking..." : "Re-check" }}
      </Button>
    </div>

    <p
      class="border-destructive/40 bg-destructive/5 text-destructive flex items-start gap-2 rounded-lg border p-3 text-xs"
      v-if="readiness.error"
    >
      <TriangleAlert class="mt-0.5 size-3.5 shrink-0" />
      <span>
        Readiness check failed: {{ readiness.error.message }} — fix the system
        and run Re-check again.
      </span>
    </p>

    <p class="text-destructive text-xs" v-if="keysLoadError">
      Could not load GPG keys: {{ keysLoadError }}
    </p>

    <!-- Missing/empty Store — initialize new or point at existing. -->
    <section
      class="space-y-3 rounded-lg border p-3"
      v-if="showInitOffer || offerOpen"
    >
      <div>
        <p class="text-sm font-medium">Initialize or adopt a Store</p>
        <p class="text-muted-foreground text-xs">
          {{
            offerOpen
              ? "This Store was not initialized — initialize a new one or point at an existing path."
              : "The active Store is missing — initialize a new one or point at an existing path."
          }}
        </p>
      </div>
      <div class="space-y-2">
        <Label for="offer-name">Store name</Label>
        <Input id="offer-name" placeholder="my-store" v-model="newStoreName" />
        <p class="text-destructive text-xs" v-if="nameError">
          {{ nameError }}
        </p>
      </div>
      <div class="space-y-2">
        <Label for="offer-path">Store directory</Label>
        <div class="flex gap-2">
          <Input
            class="font-mono"
            id="offer-path"
            placeholder="~/.password-store"
            v-model="newStorePath"
            @keydown.enter="runDetection(newStorePath.trim())"
          />
          <Button
            aria-label="Pick a folder"
            class="shrink-0"
            size="icon"
            variant="outline"
            @click="pickFolder"
          >
            <FolderOpen class="size-4" />
          </Button>
        </div>
        <p class="text-destructive text-xs" v-if="detection.error">
          {{ detection.error }}
        </p>
        <p class="text-muted-foreground text-xs" v-else>{{ detectionText }}</p>
      </div>
      <div class="space-y-2" v-if="!detection.result?.initialized">
        <Label>Encryption Key</Label>
        <Select v-model="newKeyId">
          <SelectTrigger class="w-full sm:w-[22rem]">
            <SelectValue placeholder="Select a GPG key" />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem
                v-for="key in secretKeys"
                :key="key.keyId"
                :value="key.keyId"
              >
                {{ keyLabel(key) }}
              </SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <Button size="sm" :disabled="initDisabled" @click="doInit">
          <Loader2 class="size-3.5 animate-spin" v-if="actionRunning" />
          Initialize a new Store
        </Button>
        <Button
          size="sm"
          variant="outline"
          :disabled="adoptDisabled"
          @click="doAdopt"
        >
          Point at an existing path
        </Button>
      </div>
    </section>

    <!-- `.gpg-id` absent — no Recipient list; distinct remediation. -->
    <div
      class="space-y-2 rounded-lg border p-3"
      v-for="issue in missingIssues"
      :key="`missing-${issue.path}`"
    >
      <p class="text-sm font-medium">
        No `.gpg-id` — the Store has no Recipient list
      </p>
      <p class="text-muted-foreground text-xs">
        The store directory exists, but `.gpg-id` is absent — no Recipient list
        points at the keys this Store encrypts to. Pick a secret key and create
        `.gpg-id`; or create it yourself and Re-check.
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <Select v-model="createKeyId">
          <SelectTrigger class="w-full sm:w-[22rem]">
            <SelectValue placeholder="Select a GPG key" />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem
                v-for="key in secretKeys"
                :key="key.keyId"
                :value="key.keyId"
              >
                {{ keyLabel(key) }}
              </SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
        <Button
          size="sm"
          variant="outline"
          :disabled="anyActionActive || createKeyId === ''"
          @click="createGpgId"
        >
          <Loader2 class="size-3.5 animate-spin" v-if="actionRunning" />
          Create `.gpg-id`
        </Button>
      </div>
    </div>

    <!-- `.gpg-id` present but parses to no valid key IDs — distinct. -->
    <div
      class="space-y-1 rounded-lg border p-3"
      v-for="issue in emptyIssues"
      :key="`empty-${issue.path}`"
    >
      <p class="text-sm font-medium">`.gpg-id` contains no valid key IDs</p>
      <p class="text-muted-foreground text-xs">
        `.gpg-id` exists, but none of its lines parses to a key ID or
        fingerprint — there is no Recipient this Store encrypts to. Add a secret
        key's ID or fingerprint on its own line, then run Re-check.
      </p>
    </div>

    <!-- Recipients could not be verified against the keyring — distinct. -->
    <div
      class="space-y-2 rounded-lg border p-3"
      v-for="issue in parseErrorIssues"
      :key="`parse-${issue.path}`"
    >
      <p class="text-sm font-medium">
        Recipients could not be verified against the keyring
      </p>
      <p class="text-muted-foreground text-xs">
        `.gpg-id` exists, but it could not be checked against your secret keys:
        {{ issue.parseError.message }}
      </p>
      <p class="text-muted-foreground text-xs">
        The file is left untouched — fix the cause and run Re-check again.
      </p>
    </div>

    <!-- Unknown recipients — name the keyId, offer picker + Replace. -->
    <div
      class="space-y-2 rounded-lg border p-3"
      v-for="issue in unknownIssues"
      :key="`unknown-${issue.keyId}`"
    >
      <p class="text-sm font-medium">Unknown Recipient: {{ issue.keyId }}</p>
      <p class="text-muted-foreground text-xs">
        {{ issue.keyId }} is not in your keyring, so passwords in this Store
        cannot be decrypted with it. Pick a secret key to replace it with — the
        new key is written on line 1 of `.gpg-id` and the old entry is kept as a
        comment.
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <Select v-model="replaceKeys[issue.keyId]">
          <SelectTrigger class="w-full sm:w-[22rem]">
            <SelectValue placeholder="Select a GPG key" />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem
                v-for="key in secretKeys"
                :key="key.keyId"
                :value="key.keyId"
              >
                {{ keyLabel(key) }}
              </SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
        <Button
          size="sm"
          variant="outline"
          :disabled="anyActionActive || !replaceKeys[issue.keyId]"
          @click="replaceRecipient(issue)"
        >
          <Loader2 class="size-3.5 animate-spin" v-if="actionRunning" />
          Replace recipient
        </Button>
      </div>
    </div>

    <!-- Behavioral check failure — actionable hint + stderr. -->
    <div
      class="space-y-2 rounded-lg border p-3"
      v-for="issue in behavioralIssues"
      :key="`behavioral-${issue.path}`"
    >
      <p class="text-sm font-medium">The store's behavioral check failed</p>
      <p class="text-muted-foreground text-xs">
        Running <code class="font-mono">pass ls</code> against the Store
        returned an error. The Recipients in `.gpg-id` are all in your keyring,
        so the failure is environmental: check that PASSWORD_STORE_DIR points at
        the right directory, that the store's GNUPGHOME (when the config sets
        one) is reachable, and that the GPG agent is running.
      </p>
      <pre
        class="bg-muted/40 max-h-40 overflow-auto rounded border p-2 font-mono text-xs whitespace-pre-wrap"
        v-if="issue.stderr.trim() !== ''"
      >{{ issue.stderr }}</pre>
      <p class="text-muted-foreground text-xs">
        Re-check after fixing the cause — nothing in `.gpg-id` was changed.
      </p>
    </div>

    <!-- Fix-first: another healthy Store exists — switch or create. -->
    <section
      class="space-y-2 rounded-lg border border-dashed p-3"
      v-if="storeIssues.length > 0 && healthyStores.length > 0"
    >
      <p class="text-sm font-medium">Another Store is already healthy</p>
      <p class="text-muted-foreground text-xs">
        {{ activeStore.storeName ?? "The Active Store" }} is blocking startup,
        but another Store is healthy. The repairs above stay primary; switch to
        a healthy Store or create a new one.
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          v-for="store in healthyStores"
          :key="store.name"
          :disabled="anyActionActive"
          @click="switchTo(store.name)"
        >
          Switch to {{ store.name }}
        </Button>
        <Button
          size="sm"
          variant="outline"
          :disabled="anyActionActive"
          @click="offerOpen = true"
        >
          Create a new store
        </Button>
      </div>
    </section>

    <p
      class="border-destructive/40 bg-destructive/5 text-destructive flex items-start gap-2 rounded-lg border p-3 text-xs"
      role="alert"
      v-if="repairError"
    >
      <TriangleAlert class="mt-0.5 size-3.5 shrink-0" />
      <span>{{ repairError }}</span>
    </p>

    <p
      class="text-muted-foreground rounded-lg border border-dashed p-4 text-sm"
      v-if="storeIssues.length === 0"
    >
      {{ subtitle }}
    </p>
  </section>
</template>
