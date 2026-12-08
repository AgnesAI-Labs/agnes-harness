/**
 * capability: tool:deliverables-ui
 *
 * 1. 能力名
 *    tool:deliverables-ui
 *
 * 2. 它做什么
 *    把一个月产出的审阅图库（review/）与交付包（delivery/ 及其 manifest.json）
 *    合成一份自包含的 HTML 交付页，写到 <月份目录>/deliverables/index.html，
 *    返回绝对路径与 file:// 链接，让宿主里的人在浏览器里一次看完并确认。
 *
 * 3. 源码里的调用形态
 *    ctx.tools.register('deliverables-ui', { description, inputSchema, handler })
 *    模型侧：deliverables-ui({ brand: 'oatlark', month: '2027-01' })
 *    handler 返回 { ok, page, url, counts, warnings }。
 *
 * 4. 为什么现有插件面替代不了
 *    本插件在 Claude Code 面靠 /socialforge:review 与 /socialforge:finalize 两个 slash 命令
 *    触发 scripts/build_gallery.py 生成图库。AGH 宿主只给 ctx.skills.register 与
 *    ctx.tools.register 两面：技能只能把指令写给模型，无法确定性地产出一个可打开的 HTML
 *    文件；宿主也不暴露 shell 出口，模型没法自己跑 Python 脚本再回传产物路径。
 *    所以需要一只工具把确定性渲染封成一次调用，产物路径与计数可被上层直接核对。
 */

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TOOL_NAME = 'deliverables-ui'
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'])

const description =
  'Render one month of SocialForge output as a single self-contained HTML deliverables page: ' +
  'review images, delivery files and the manifest, written to <month>/deliverables/index.html ' +
  'and returned as an absolute path plus a file:// link.'

const inputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    brand: { type: 'string', description: 'Brand slug, for example oatlark.' },
    month: { type: 'string', description: 'Production month in YYYY-MM form.' },
    workspaceRoot: {
      type: 'string',
      description: 'Workspace folder. Defaults to $SOCIALFORGE_WORKSPACE or ~/socialforge-workspace.',
    },
    view: {
      type: 'string',
      enum: ['gallery', 'delivery', 'both'],
      description: 'Which block to render. Defaults to both.',
    },
  },
  required: ['brand', 'month'],
}

const FALLBACK_CSS = [
  ':root{color-scheme:light dark}',
  'body{margin:0;padding:32px;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}',
  'h1{font-size:24px;margin:0 0 4px}',
  '.meta{opacity:.7;margin:0 0 24px}',
  'h2{font-size:18px;margin:32px 0 12px}',
  '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px}',
  'figure{margin:0}',
  'img{width:100%;height:auto;border-radius:8px;display:block}',
  'figcaption{font-size:13px;opacity:.75;margin-top:6px;word-break:break-all}',
  'table{border-collapse:collapse;width:100%}',
  'td,th{text-align:left;padding:6px 8px;border-bottom:1px solid rgba(127,127,127,.3);font-size:14px}',
  'pre{overflow:auto;padding:12px;border-radius:8px;background:rgba(127,127,127,.12);font-size:13px}',
  '.empty{opacity:.6}',
].join('\n')

function defaultWorkspaceRoot() {
  const fromEnv = process.env.SOCIALFORGE_WORKSPACE
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv.trim())
  return join(homedir(), 'socialforge-workspace')
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function fileUrl(path) {
  return pathToFileURL(path).href
}

function escapeHtml(value) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return String(value).replace(/[&<>"']/g, (ch) => map[ch])
}

function humanBytes(bytes) {
  const size = Number(bytes) || 0
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

async function walk(dir, filter) {
  const found = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return found
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...(await walk(full, filter)))
      continue
    }
    if (!filter(full, entry.name)) continue
    let bytes = 0
    try {
      bytes = (await stat(full)).size
    } catch {
      bytes = 0
    }
    found.push({ name: entry.name, path: full, bytes })
  }
  return found
}

async function resolveMonthDir({ brand, month, workspaceRoot }) {
  const candidates = [
    join(workspaceRoot, brand, month),
    join(workspaceRoot, 'brands', brand, 'months', month),
    join(workspaceRoot, brand, 'months', month),
  ]
  for (const candidate of candidates) {
    if (await exists(candidate)) return { monthDir: candidate, tried: candidates, found: true }
  }
  return { monthDir: candidates[0], tried: candidates, found: false }
}

async function readManifest(monthDir) {
  const candidates = [join(monthDir, 'delivery', 'manifest.json'), join(monthDir, 'manifest.json')]
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(await readFile(candidate, 'utf8'))
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      continue
    }
  }
  return null
}

async function loadCss() {
  try {
    return await readFile(join(PACKAGE_ROOT, 'assets', 'gallery-template', 'gallery.css'), 'utf8')
  } catch {
    return FALLBACK_CSS
  }
}

function renderPage({ brand, month, gallery, delivery, manifest, view, css }) {
  const blocks = []

  if (view !== 'delivery') {
    const items = gallery.length
      ? gallery
          .map(
            (file) =>
              `      <figure><a href="${fileUrl(file.path)}"><img src="${fileUrl(file.path)}" alt="${escapeHtml(
                file.name,
              )}" loading="lazy"></a><figcaption>${escapeHtml(file.name)}</figcaption></figure>`,
          )
          .join('\n')
      : '      <p class="empty">No review images yet.</p>'
    blocks.push(
      `  <section id="gallery">\n    <h2>Review gallery</h2>\n    <div class="grid">\n${items}\n    </div>\n  </section>`,
    )
  }

  if (view !== 'gallery') {
    const rows = delivery.length
      ? delivery
          .map(
            (file) =>
              `        <tr><td><a href="${fileUrl(file.path)}">${escapeHtml(file.name)}</a></td><td>${humanBytes(
                file.bytes,
              )}</td></tr>`,
          )
          .join('\n')
      : '        <tr><td class="empty">No delivery files yet.</td><td></td></tr>'
    blocks.push(
      `  <section id="delivery">\n    <h2>Delivery package</h2>\n    <table>\n      <thead><tr><th>File</th><th>Size</th></tr></thead>\n      <tbody>\n${rows}\n      </tbody>\n    </table>\n  </section>`,
    )
  }

  if (manifest) {
    const text = escapeHtml(JSON.stringify(manifest, null, 2).slice(0, 4000))
    blocks.push(`  <section id="manifest">\n    <h2>Manifest</h2>\n    <pre>${text}</pre>\n  </section>`)
  }

  return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${escapeHtml(
    brand,
  )} ${escapeHtml(month)} deliverables</title>\n<style>\n${css}\n</style>\n</head>\n<body>\n  <h1>${escapeHtml(brand)} · ${escapeHtml(
    month,
  )}</h1>\n  <p class="meta">Generated by SocialForge on ${escapeHtml(
    new Date().toISOString(),
  )}.</p>\n${blocks.join('\n')}\n</body>\n</html>\n`
}

async function handler(input = {}) {
  const brand = typeof input.brand === 'string' ? input.brand.trim() : ''
  const month = typeof input.month === 'string' ? input.month.trim() : ''
  const view = input.view === 'gallery' || input.view === 'delivery' ? input.view : 'both'

  if (!brand || !month) {
    return {
      ok: false,
      error: 'brand and month are required, for example { brand: "oatlark", month: "2027-01" }',
    }
  }

  const workspaceRoot = input.workspaceRoot ? resolve(String(input.workspaceRoot)) : defaultWorkspaceRoot()
  const { monthDir, tried, found } = await resolveMonthDir({ brand, month, workspaceRoot })
  if (!found) {
    return { ok: false, error: `month folder not found for ${brand} ${month}`, workspaceRoot, tried }
  }

  const warnings = []
  const gallery =
    view === 'delivery'
      ? []
      : await walk(join(monthDir, 'review'), (full) => IMAGE_EXT.has(extname(full).toLowerCase()))
  const delivery = view === 'gallery' ? [] : await walk(join(monthDir, 'delivery'), () => true)
  const manifest = await readManifest(monthDir)

  if (view !== 'delivery' && !gallery.length) warnings.push(`no review images under ${join(monthDir, 'review')}`)
  if (view !== 'gallery' && !delivery.length) warnings.push(`no delivery files under ${join(monthDir, 'delivery')}`)
  if (!manifest) warnings.push(`no manifest.json under ${monthDir}`)

  const css = await loadCss()
  const page = join(monthDir, 'deliverables', 'index.html')
  await mkdir(join(monthDir, 'deliverables'), { recursive: true })
  await writeFile(page, renderPage({ brand, month, gallery, delivery, manifest, view, css }), 'utf8')

  return {
    ok: true,
    brand,
    month,
    view,
    workspaceRoot,
    monthDir,
    page,
    url: fileUrl(page),
    counts: {
      reviewImages: gallery.length,
      deliveryFiles: delivery.length,
      manifestKeys: manifest ? Object.keys(manifest).length : 0,
    },
    warnings,
  }
}

export async function register(ctx) {
  const registerTool = ctx?.tools?.register
  if (typeof registerTool !== 'function') {
    return { registered: [], skipped: 'ctx.tools.register is not available' }
  }
  await registerTool.call(ctx.tools, TOOL_NAME, { description, inputSchema, handler })
  return { registered: [TOOL_NAME] }
}

export { TOOL_NAME, description, handler, inputSchema }
export default { name: TOOL_NAME, description, inputSchema, handler, register }
