/**
 * 客户端图表（2026-12-23 起**全部**换成 ECharts，按需引入）。
 *
 * 用户原话：「全部换成 echarts + 按需打包，自己画的组件太粗糙了」。
 * 所以：
 * - 折线（TrendChart）、雷达（RadarChart）、横条（Bars）都走这一份 `EChart` 壳；
 * - 只 `import` 实际用到的 `echarts/core` 模块（charts / components / renderers），
 *   不引整包；由 `tsdown.client.config.ts` 打进 `client/index.js`；
 * - 业务侧仍只传**数据**（轴、序列、提示文案），不接触 ECharts 的 option 细节；
 * - 悬浮提示由 ECharts 自己画（带来源、全部系列值），主题颜色从宿主 CSS token 现场读。
 */
import { init, use } from 'echarts/core'
import { BarChart, LineChart, RadarChart as EChartsRadarChart } from 'echarts/charts'
import {
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  RadarComponent,
  TooltipComponent,
} from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'

use([
  BarChart,
  LineChart,
  EChartsRadarChart,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  RadarComponent,
  TooltipComponent,
  CanvasRenderer,
])

declare const require: (name: string) => unknown

interface ReactLike {
  createElement: (...args: unknown[]) => unknown
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => void
  useRef: <T>(initial: T) => { current: T }
}

const react = require('react') as ReactLike
const h = react.createElement

/** 时间戳 → `MM-DD HH:mm` 或 `HH:mm`（不走 toLocale：面板不该被系统语言设置改写格式）。 */
export function stampOf(at: number, withDate: boolean): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return withDate ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}` : hm
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 图表的主题色：从挂载点继承的 DSH CSS token 里读；读不到就用中性的浅色兜底。 */
interface ChartTheme {
  text: string
  sub: string
  fill: string
  track: string
  tick: string
  grid: string
  tipBg: string
  tipBorder: string
  font: string
}

function themeOf(el: Element): ChartTheme {
  const fallback: ChartTheme = {
    text: '#1f2937',
    sub: '#6b7280',
    fill: '#8ab4ff',
    track: 'rgba(127,127,127,0.18)',
    tick: 'rgba(127,127,127,0.45)',
    grid: 'rgba(140,140,150,0.18)',
    tipBg: '#ffffff',
    tipBorder: 'rgba(127,127,127,0.22)',
    font: 'sans-serif',
  }
  if (typeof getComputedStyle !== 'function') return fallback
  let style: CSSStyleDeclaration
  try {
    style = getComputedStyle(el)
  } catch {
    return fallback
  }
  const read = (name: string, fb: string): string => {
    const value = style.getPropertyValue(name).trim()
    return value === '' ? fb : value
  }
  return {
    text: read('--dsw-alias-label-primary', fallback.text),
    sub: read('--dsw-alias-label-secondary', fallback.sub),
    fill: read('--dsw-alias-brand-primary', fallback.fill),
    track: read('--dsw-alias-border-l1', fallback.track),
    tick: read('--dsw-alias-border-l2', fallback.tick),
    grid: fallback.grid,
    tipBg: read('--dsw-alias-bg-layer-2', fallback.tipBg),
    tipBorder: read('--dsw-alias-border-l1', fallback.tipBorder),
    font: style.fontFamily !== '' ? style.fontFamily : fallback.font,
  }
}

interface TooltipParam {
  dataIndex?: number
  seriesIndex?: number
  value?: unknown
}

function tooltipParams(raw: unknown): TooltipParam[] {
  return (Array.isArray(raw) ? raw : [raw]) as TooltipParam[]
}

/**
 * ECharts 的公共壳。
 *
 * 为什么把 option 传成 `build(theme)` 而不是直接给一个对象：ECharts 画在 canvas 上，
 * 颜色必须是**解析后的实际颜色**（`var(--x)` 不认）。而 token 只有在挂载点（弹窗里）
 * 才能继承到——所以等拿到真实 DOM 后再建 option，主题色就永远跟当前皮肤一致。
 */
function EChart(props: {
  build: (theme: ChartTheme) => Record<string, unknown>
  height: number
  ariaLabel?: string
}): unknown {
  const host = react.useRef<unknown>(null)
  const instance = react.useRef<unknown>(null)

  react.useEffect(() => {
    const el = host.current as HTMLElement | null
    if (el === null || typeof window === 'undefined') return
    const chart = init(el, undefined, { renderer: 'canvas' })
    instance.current = chart
    const resize = (): void => {
      chart.resize()
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : undefined
    observer?.observe(el)
    window.addEventListener('resize', resize)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', resize)
      chart.dispose()
      instance.current = null
    }
  }, [])

  react.useEffect(() => {
    const chart = instance.current as { setOption?: (option: unknown, opts?: unknown) => void } | null
    const el = host.current as HTMLElement | null
    if (chart?.setOption === undefined || el === null) return
    chart.setOption(props.build(themeOf(el)), { notMerge: false, lazyUpdate: true })
  })

  return h('div', {
    ref: host,
    style: { width: '100%', height: `${props.height}px`, minWidth: 0 },
    ...(props.ariaLabel === undefined ? {} : { role: 'img', 'aria-label': props.ariaLabel }),
  })
}

function tooltipOf(theme: ChartTheme, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    // 弹窗本身是滚动容器，挂在图里会把长 tooltip 裁掉；挂到 body 上由 ECharts 定位。
    appendTo: 'body',
    backgroundColor: theme.tipBg,
    borderColor: theme.tipBorder,
    borderWidth: 1,
    padding: [8, 10],
    transitionDuration: 0,
    textStyle: { color: theme.text, fontSize: 12, fontFamily: theme.font },
    extraCssText:
      'border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,0.18);max-width:320px;white-space:normal;',
    ...extra,
  }
}

// ─────────────────────────────────────────────────────────
// 横条（原来的 Bar）：心境三条 / 性格五条
// ─────────────────────────────────────────────────────────

export interface BarItem {
  name: string
  value: number
  min?: number
  max?: number
  /** 要额外画的一条刻线（效价的 0、性格的出厂 0.5）。 */
  tick?: number
  /** 条末显示的文字（默认两位小数）。 */
  label?: string
  /**
   * 固定在最右侧那一列的文字（性格的证据数）。
   * 条末的 `label` 留给数值；证据是另一列，所以不跟着条的终点跑。
   */
  rightLabel?: string
  /** 悬浮说明：这一项是什么、值从哪来。 */
  tip?: string[]
}

const BAR_LABEL_MAX_WIDTH = 92
const BAR_RIGHT_LABEL_MAX_WIDTH = 84
const BAR_LABEL_GAP = 12
const BAR_VALUE_GAP = 8
const BAR_EDGE_PADDING = 2

interface FittedText {
  text: string
  width: number
}

/** 用 canvas 量一段文字的真实像素宽；没有 canvas（例如测试环境）就按字数估。 */
function textWidth(text: string, font: string, fontSize: number): number {
  if (text === '') return 0
  if (typeof document === 'undefined') return Array.from(text).length * fontSize
  try {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (ctx === null) return Array.from(text).length * fontSize
    ctx.font = `${fontSize}px ${font}`
    return ctx.measureText(text).width
  } catch {
    return Array.from(text).length * fontSize
  }
}

/** 超过上限就截断并加 `…`；返回的 width 是截断后实际占的宽度。 */
function fitText(text: string, font: string, fontSize: number, maxWidth: number): FittedText {
  const full = textWidth(text, font, fontSize)
  if (full <= maxWidth) return { text, width: full }
  const chars = Array.from(text)
  for (let length = chars.length - 1; length > 0; length--) {
    const candidate = `${chars.slice(0, length).join('')}…`
    const width = textWidth(candidate, font, fontSize)
    if (width <= maxWidth) return { text: candidate, width }
  }
  const ellipsis = '…'
  return { text: ellipsis, width: textWidth(ellipsis, font, fontSize) }
}

/** 一组横条共用一张 ECharts 画布；每行一个 grid，所以每行可以有各自的 min/max。 */
export function Bars(props: { items: BarItem[]; ariaLabel?: string }): unknown {
  // 值为 0 的项不画（用户：像情绪一样，0 不显示）；所有项都是 0 时整块也不占位。
  const items = props.items.filter((item) => item.value !== 0)
  if (items.length === 0) return null
  const height = 18 + items.length * 40
  return h(EChart, {
    height,
    ariaLabel: props.ariaLabel,
    build: (theme: ChartTheme) => barsOption(items, theme),
  })
}

function barsOption(items: BarItem[], theme: ChartTheme): Record<string, unknown> {
  const pitch = 40
  const top = 8
  const rowHeight = 28
  // 左列按最长标签算宽度（封顶后省略号）；右列（证据）也固定成自己的列。
  // 数值标签留在条末，所以还要给它留出它实际需要的那点宽度。
  const labels = items.map((item) => fitText(item.name, theme.font, 12, BAR_LABEL_MAX_WIDTH))
  const valueLabels = items.map((item) =>
    fitText(item.label ?? item.value.toFixed(2), theme.font, 11, 64),
  )
  const hasRightLabels = items.some((item) => item.rightLabel !== undefined)
  const rightLabels = items.map((item) =>
    fitText(item.rightLabel ?? '', theme.font, 11, BAR_RIGHT_LABEL_MAX_WIDTH),
  )
  const leftWidth = Math.ceil(Math.max(0, ...labels.map((label) => label.width)))
  // 效价这种跨零的量，负值的数值标签会贴在条的左端往左伸；给它留出同样的数值位。
  const negativeWidths = items
    .map((item, index) => (item.value < 0 ? valueLabels[index].width : 0))
    .filter((width) => width > 0)
  const negativeWidth =
    negativeWidths.length === 0 ? 0 : Math.ceil(Math.max(...negativeWidths)) + BAR_VALUE_GAP
  const rightWidth = hasRightLabels
    ? Math.ceil(Math.max(0, ...rightLabels.map((label) => label.width)))
    : 0
  const valueWidth = Math.ceil(Math.max(0, ...valueLabels.map((label) => label.width))) + BAR_VALUE_GAP
  const gridLeft = leftWidth + BAR_LABEL_GAP + negativeWidth
  const gridRight = valueWidth + rightWidth
  const labelMargin = gridLeft - BAR_EDGE_PADDING
  return {
    animation: false,
    grid: items.map((_, index) => ({
      left: gridLeft,
      right: gridRight,
      top: top + index * pitch,
      height: rowHeight,
      containLabel: false,
    })),
    xAxis: items.map((item, index) => ({
      type: 'value',
      gridIndex: index,
      min: item.min ?? 0,
      max: item.max ?? 1,
      show: false,
    })),
    // 左边一列是名字（左对齐，按最长标签定列宽）；
    // 右边的证据是每行第二个 y 轴，固定在右侧那一列，不跟条尾走。
    yAxis: [
      ...items.map((_, index) => ({
        type: 'category',
        gridIndex: index,
        data: [labels[index].text],
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: {
          align: 'left',
          color: theme.text,
          fontSize: 12,
          fontFamily: theme.font,
          // 轴标签的锚点在轴线上；把 margin 设回列宽，标签就从左边距处开始排。
          margin: labelMargin,
        },
      })),
      ...(hasRightLabels
        ? items.map((_, index) => ({
            type: 'category',
            gridIndex: index,
            position: 'right',
            data: [rightLabels[index].text],
            axisLine: { show: false },
            axisTick: { show: false },
            splitLine: { show: false },
            axisLabel: {
              align: 'left',
              color: theme.sub,
              fontSize: 11,
              fontFamily: theme.font,
              // 条尾数值占住 valueWidth 这段；证据列从右边开始，两者不打架。
              margin: valueWidth,
            },
          }))
        : []),
    ],
    series: items.map((item, index) => {
      const label = valueLabels[index].text
      return {
        type: 'bar',
        xAxisIndex: index,
        yAxisIndex: index,
        data: [item.value],
        barWidth: 8,
        showBackground: true,
        backgroundStyle: { color: theme.track, borderRadius: 4 },
        itemStyle: { color: theme.fill, borderRadius: 4 },
        label: {
          show: true,
          position: item.value < 0 ? 'left' : 'right',
          color: theme.sub,
          fontSize: 11,
          fontFamily: theme.font,
          formatter: () => label,
        },
        ...(item.tick === undefined
          ? {}
          : {
              markLine: {
                silent: true,
                symbol: 'none',
                animation: false,
                z: 10,
                label: { show: false },
                lineStyle: { color: theme.tick, width: 1.5, type: 'solid' },
                data: [{ xAxis: item.tick }],
              },
            }),
        emphasis: { disabled: true },
      }
    }),
    tooltip: tooltipOf(theme, {
      trigger: 'item',
      formatter: (raw: unknown) => {
        const param = tooltipParams(raw)[0]
        const item = param?.seriesIndex === undefined ? undefined : items[param.seriesIndex]
        if (item === undefined) return ''
        const lines = item.tip ?? [`${item.name}：${item.label ?? item.value.toFixed(2)}`]
        return lines.map((line) => `<div>${escapeHtml(line)}</div>`).join('')
      },
    }),
  }
}

// ─────────────────────────────────────────────────────────
// 折线（原来的 TrendChart）：四类历史
// ─────────────────────────────────────────────────────────

export interface TrendSeries {
  label: string
  color: string
  values: number[]
}

export function TrendChart(props: {
  times: number[]
  series: TrendSeries[]
  min: number
  max: number
  baseline?: number
  /** 与 times 对齐：每条记录的来源（为什么变）；悬浮时显示。 */
  sources?: string[]
  yFormat?: (value: number) => string
  emptyText?: string
}): unknown {
  // 整条都为 0 的序列等于"这段没有这个量"：不占图例，也不画一条贴底的空线。
  const series = props.series.filter((item) => item.values.some((value) => value !== 0))
  if (props.times.length === 0 || series.length === 0) {
    return h('p', { style: { margin: 0, fontSize: 12, opacity: 0.6 } }, props.emptyText ?? '还没有记录。')
  }
  return h(EChart, {
    height: 250,
    ariaLabel: '历史曲线',
    build: (theme: ChartTheme) => trendOption({ ...props, series }, theme),
  })
}

function trendOption(
  props: {
    times: number[]
    series: TrendSeries[]
    min: number
    max: number
    baseline?: number
    sources?: string[]
    yFormat?: (value: number) => string
  },
  theme: ChartTheme,
): Record<string, unknown> {
  const { times, series } = props
  const fmt = props.yFormat ?? ((value: number) => value.toFixed(2))
  const min = Number.isFinite(props.min) ? props.min : 0
  const max = Number.isFinite(props.max) && props.max > min ? props.max : min + 1
  const withDate = (times[times.length - 1] as number) - (times[0] as number) > 86_400_000
  return {
    animation: false,
    grid: { left: 40, right: 16, top: 10, bottom: 44, containLabel: false },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: theme.grid } },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: {
        color: theme.sub,
        fontSize: 10,
        fontFamily: theme.font,
        hideOverlap: true,
        formatter: (value: number) => stampOf(value, withDate),
      },
    },
    yAxis: {
      type: 'value',
      min,
      max,
      splitNumber: 2,
      axisLine: { show: false },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: theme.grid } },
      axisLabel: {
        color: theme.sub,
        fontSize: 10,
        fontFamily: theme.font,
        formatter: (value: number) => fmt(value),
      },
    },
    legend: {
      bottom: 0,
      left: 0,
      right: 0,
      // 基线是一条不参与图例的辅助线，别让它也占一个图例项。
      data: series.map((item) => item.label),
      icon: 'circle',
      itemWidth: 8,
      itemHeight: 8,
      itemGap: 10,
      textStyle: { color: theme.sub, fontSize: 11, fontFamily: theme.font },
      inactiveColor: 'rgba(150,150,150,0.45)',
    },
    tooltip: tooltipOf(theme, {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: theme.grid } },
      formatter: (raw: unknown) => {
        const param = tooltipParams(raw)[0]
        const index = param?.dataIndex
        const at = index === undefined ? undefined : times[index]
        const source = index === undefined ? '' : (props.sources?.[index] ?? '')
        const rows =
          index === undefined
            ? ''
            : series
                .map((item) => {
                  const value = item.values[index] ?? 0
                  return `<div style="display:flex;justify-content:space-between;gap:12px;"><span><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${item.color};margin-right:5px;"></span>${escapeHtml(item.label)}</span><b>${escapeHtml(fmt(value))}</b></div>`
                })
                .join('')
        return (
          `<div style="font-weight:600;margin-bottom:2px;">${escapeHtml(at === undefined ? '' : stampOf(at, true))}</div>` +
          `<div style="opacity:.7;margin-bottom:4px;">来源：${escapeHtml(source === '' ? '这条记录没有来源' : source)}</div>` +
          rows
        )
      },
    }),
    series: [
      ...series.map((item) => ({
        name: item.label,
        type: 'line',
        showSymbol: times.length <= 2,
        symbol: 'circle',
        symbolSize: 6,
        data: times.map((at, index) => [at, item.values[index] ?? 0]),
        lineStyle: { color: item.color, width: 1.8 },
        itemStyle: { color: item.color },
        emphasis: { focus: 'series' },
      })),
      ...(props.baseline === undefined
        ? []
        : [
            {
              // 出厂/静息线保持虚线；没有图例项，所以点掉哪条线它都在。
              name: '基线',
              type: 'line',
              silent: true,
              showSymbol: false,
              symbol: 'none',
              data: times.map((at) => [at, props.baseline]),
              lineStyle: { color: theme.grid, width: 1, type: 'dashed' },
              itemStyle: { color: theme.grid },
              z: 0,
            },
          ]),
    ],
  }
}

// ─────────────────────────────────────────────────────────
// 雷达（原来的 RadarChart）：此刻情绪 / 人设说话习惯
// ─────────────────────────────────────────────────────────

export interface RadarAxis {
  label: string
  value: number
  /** 轴名下面那行小字（人设的"偏短"）；情绪不传。 */
  note?: string
  /** 顶点/轴名的颜色（情绪按词固定色）；缺省用主题文字色。 */
  color?: string
  /** 悬浮提示里跟着数值的一小句由来（情绪的"最近因为…"）；可缺省。 */
  brief?: string
}

export function RadarChart(props: {
  axes: RadarAxis[]
  baseline?: number
  ariaLabel?: string
  /** 卡片可以显式收一点高度；不传时轴多则 320、否则 360。 */
  height?: number
}): unknown {
  // 值为 0 的轴不画（与情绪一样只保留当前有值的项）。
  const axes = props.axes.filter((axis) => axis.value !== 0)
  if (axes.length === 0) return null
  // ECharts 的雷达至少要 3 根轴才成形状；只有 1–2 个情绪时退化成横条，
  // 比一个退化的三角形（或一条孤线）好读得多。仍然走同一套 ECharts。
  if (axes.length < 3) {
    return h(Bars, {
      ariaLabel: props.ariaLabel,
      items: axes.map((axis) => ({
        name: axis.label,
        value: clamp01(axis.value),
        label: clamp01(axis.value).toFixed(2),
        tip: [
          `${axis.label} ${clamp01(axis.value).toFixed(2)}`,
          ...(axis.brief === undefined || axis.brief === '' ? [] : [axis.brief]),
        ],
      })),
    })
  }
  return h(EChart, {
    // 情绪轴可能很多（当前 14 个词），窄卡片里 360 高 + 58% 半径会把轴名顶出画布；
    // 轴多时收一点高度和半径，给外围标签留空间。
    height: props.height ?? (axes.length > 8 ? 320 : 360),
    ariaLabel: props.ariaLabel,
    build: (theme: ChartTheme) => radarOption(axes, props.baseline, theme),
  })
}

function radarOption(
  axes: RadarAxis[],
  baseline: number | undefined,
  theme: ChartTheme,
): Record<string, unknown> {
  const labelSize = Math.max(10, Math.min(13, Math.floor(167 / axes.length)))
  const values = axes.map((axis) => clamp01(axis.value))
  const byName = new Map(axes.map((axis) => [axis.label, clamp01(axis.value)]))
  const series: Record<string, unknown>[] = []
  if (baseline !== undefined) {
    series.push({
      type: 'radar',
      name: '出厂',
      silent: true,
      symbol: 'none',
      data: [{ value: axes.map(() => clamp01(baseline)) }],
      lineStyle: { color: theme.grid, width: 1, type: 'dashed' },
      itemStyle: { color: theme.grid },
      z: 1,
    })
  }
  series.push({
    type: 'radar',
    name: '现在',
    symbol: 'circle',
    symbolSize: 5,
    data: [{ value: values, name: '现在' }],
    lineStyle: { color: '#5A78C8', width: 1.8 },
    itemStyle: { color: '#5A78C8' },
    areaStyle: { color: 'rgba(90,120,200,0.16)' },
    z: 2,
  })
  return {
    animation: false,
    radar: {
      shape: 'polygon',
      center: ['50%', '52%'],
      radius: axes.length > 8 ? '48%' : '66%',
      startAngle: 90,
      splitNumber: 4,
      splitArea: { show: false },
      axisLine: { lineStyle: { color: theme.grid } },
      axisTick: { show: false },
      splitLine: { lineStyle: { color: theme.grid } },
      axisNameGap: axes.length > 8 ? 6 : 8,
      indicator: axes.map((axis) => ({
        name: axis.label,
        max: 1,
        min: 0,
        ...(axis.color === undefined ? {} : { color: axis.color }),
      })),
      axisName: {
        color: theme.text,
        fontSize: labelSize,
        fontFamily: theme.font,
        formatter: (name?: string) => {
          const value = byName.get(name ?? '')
          return value === undefined ? (name ?? '') : `${name ?? ''} ${value.toFixed(2)}`
        },
      },
    },
    tooltip: tooltipOf(theme, {
      trigger: 'item',
      formatter: () => {
        return axes
          .map((axis) => {
            const bits = [axis.note, axis.brief].filter(
              (item): item is string => typeof item === 'string' && item !== '',
            )
            return `<div style="margin-top:2px;"><span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:${axis.color ?? theme.fill};margin-right:5px;"></span>${escapeHtml(axis.label)} <b>${clamp01(axis.value).toFixed(2)}</b>${bits.length === 0 ? '' : ` <span style="opacity:.65">${escapeHtml(bits.join(' · '))}</span>`}</div>`
          })
          .join('')
      },
    }),
    series,
  }
}
