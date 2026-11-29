<script setup lang="ts">
// Renders a ```mermaid fence. mermaid is imported on mount, so its ~700KB
// bundle only loads on pages that have a diagram (#319).
import { onMounted, ref, useId, watch } from 'vue'
import { useData } from 'vitepress'

const props = defineProps<{ graph: string }>()
const { isDark } = useData()
const svg = ref('')
const baseId = `mermaid-${useId()}`
let renders = 0

// webwhen palette: warm canvas, near-black ink, single ember accent.
const themeVariables = {
  primaryColor: '#FAFAF7',
  primaryTextColor: '#0B0B0C',
  primaryBorderColor: '#0B0B0C',
  secondaryColor: '#FFFFFF',
  secondaryTextColor: '#0B0B0C',
  secondaryBorderColor: '#E6E6E0',
  tertiaryColor: '#F4F2EC',
  tertiaryTextColor: '#5C5C60',
  tertiaryBorderColor: '#E6E6E0',
  background: '#FFFFFF',
  mainBkg: '#FAFAF7',
  lineColor: '#0B0B0C',
  textColor: '#0B0B0C',
  fontFamily: 'Instrument Sans, Inter, system-ui, sans-serif',
  fontSize: '16px',
  nodeBorder: '#0B0B0C',
  clusterBkg: '#F4F2EC',
  clusterBorder: '#0B0B0C',
  defaultLinkColor: '#0B0B0C',
  nodeTextColor: '#0B0B0C',
  accentColor: '#C9582A',
  accentTextColor: '#FFFFFF',
}

// Each render gets a fresh element id (mermaid removes the old one), and only
// the latest render's result is kept when the theme is toggled quickly.
async function render() {
  const n = ++renders
  const { default: mermaid } = await import('mermaid')
  mermaid.initialize(
    isDark.value
      ? { startOnLoad: false, theme: 'dark' }
      : { startOnLoad: false, theme: 'base', themeVariables },
  )
  const { svg: out } = await mermaid.render(`${baseId}-${n}`, decodeURIComponent(props.graph))
  if (n === renders) svg.value = out
}

onMounted(render)
watch(isDark, render)
</script>

<template>
  <div class="mermaid" v-html="svg" />
</template>
