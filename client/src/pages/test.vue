<script lang="ts" setup>
import { onMounted, ref } from "vue";
import { os } from "@neutralinojs/lib";

const envs = ref({});
onMounted(async () => {
  console.dir(await os.getEnvs());
  envs.value = await os.getEnvs();
});
</script>

<template>
  <main class="mx-auto max-w-3xl space-y-8 p-6">
    <h1 class="text-2xl font-semibold">Test Page</h1>

    <h2 class="text-sm font-medium">Envs</h2>
    <pre
      class="bg-muted rounded p-2 text-xs whitespace-pre-wrap"
    >{{ envs }}</pre>
  </main>
</template>
