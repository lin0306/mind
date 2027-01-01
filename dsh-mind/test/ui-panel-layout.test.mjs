/**
 * 心念页的卡片布局。
 *
 * 2026-12-18 的要求：进度条在前、图在后，内核/自我介绍/每个人设各自一张卡。
 * 2027-01-01 用户再要求：心境和情绪不要挤在「此刻」一张卡里，性格和说话习惯
 * 不要挤在「人设」一张卡里。四类现在各一张卡，不再共用。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(path.join(ROOT, 'client/src/index.ts'), 'utf8')

const slice = (from, to) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to)
  assert.ok(start >= 0 && end > start, `找不到片段：${from} → ${to}`)
  return source.slice(start, end)
}

test('心境与情绪各自一张卡：条和雷达不混卡', () => {
  const mood = slice('const moodCard = h(', 'const emotionCard = h(')
  const emotion = slice('const emotionCard = h(', '// ── ② 人设')
  assert.match(mood, /ariaLabel: '心境'/, '心境卡里找不到进度条')
  assert.ok(!/h\(RadarChart/.test(mood), '心境卡里不该再有情绪雷达')
  assert.match(emotion, /h\(RadarChart/, '情绪卡里找不到雷达图')
  assert.ok(!/ariaLabel: '心境'/.test(emotion), '情绪卡里不该再有心境条')
  assert.match(emotion, /key: 'tension'/, '「这一轮」是情绪合成的档位，应跟情绪卡')
})

test('性格与说话习惯各自一张卡：条和雷达不混卡', () => {
  const character = slice('const characterCard = h(', 'const voiceCard = h(')
  const voice = slice('const voiceCard = h(', 'const kernelCard = h(')
  assert.match(character, /ariaLabel: '性格'/, '性格卡里找不到进度条')
  assert.ok(!/h\(RadarChart/.test(character), '性格卡里不该再有说话习惯雷达')
  assert.match(voice, /h\(RadarChart/, '说话习惯卡里找不到雷达图')
  assert.ok(!/ariaLabel: '性格'/.test(voice), '说话习惯卡里不该再有性格条')
})

test('人设的另外两项各自成卡：内核、自我介绍', () => {
  // 内核那几行（内核 / 内核变化历史 / 硬边界）从人设节的文字里拆出来
  assert.match(source, /const isKernelLine = \(line: string\): boolean => line\.startsWith\('内核'\) \|\| line\.startsWith\('硬边界'\)/)
  assert.match(source, /const kernelLines = personaLines\.filter\(isKernelLine\)/)
  // 两张新卡各有自己的标题
  assert.match(source, /key: 'kernel', style: \{ \.\.\.S\.card, marginTop: 0(?:, \.\.\.S\.masonryCard)? \}/, '没有内核卡')
  assert.match(source, /h\('h2', \{ key: 'h', style: S\.cardTitle \}, '内核'\)/, '内核卡没标题')
  assert.match(source, /key: 'who', style: \{ \.\.\.S\.card, marginTop: 0(?:, \.\.\.S\.masonryCard)? \}/, '没有自我介绍卡')
  assert.match(source, /h\('h2', \{ key: 'h', style: S\.cardTitle \}, '自我介绍'\)/, '自我介绍卡没标题')
  // 标题已是「内核」，行首的「内核：」去掉（别的行照原样）
  assert.match(source, /line\.startsWith\('内核：'\) \? line\.slice\('内核：'\.length\) : line/)
})

test('人设卡不再抱着「自我介绍」的文档正文', () => {
  const card = slice('const characterCard = h(', 'const kernelCard = h(')
  assert.ok(!/style: S\.doc/.test(card), '人设卡里还有旧文档 pre')
  // 固定字段现在在 who 卡里，不再是文档 pre
  const who = slice('const whoCard = h(', '// ⚠️ 这里原来有一块')
  assert.match(who, /introRows/, '自我介绍卡没有读固定字段')
  assert.match(source, /const intro = view\.selfIntro/, '没有从 view.selfIntro 读固定字段')
  assert.ok(!/style: S\.doc/.test(who), '自我介绍卡还在用旧文档 pre')
})

test('六张卡同在一个瀑布流里', () => {
  assert.match(
    source,
    /S\.masonry \},[\s\S]*?moodCard,\s*characterCard,\s*kernelCard,\s*whoCard,\s*emotionCard,\s*voiceCard/,
    '瀑布流没有六张卡（心境/情绪/性格/说话习惯/内核/自我介绍）',
  )
  assert.match(source, /columnWidth: '300px'/, '瀑布流没有设置响应式列宽')
  assert.match(source, /breakInside: 'avoid'/, '卡片没有防止被拆到两列')
  assert.match(source, /\.\.\.S\.masonryCard/, '当前六张卡没有接瀑布流卡片样式')
})
