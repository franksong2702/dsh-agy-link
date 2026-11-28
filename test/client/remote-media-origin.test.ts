// Remote / mobile browser media URL rewriting and DSH lK imageAlt recovery tests.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import {
  buildMediaUrl,
  extractImageMarkdownMatches,
  extractPluginMediaPath,
  isAudioFile,
  isImageFile,
  isLocalMediaTarget,
  isVideoFile,
  matchAltSpanToImage,
  rewritePluginLoopbackUrl,
} from '../../src/client/images/media.ts'
import { installImageEnhancer, scanAndEnhanceImages } from '../../src/client/images/scanner.ts'
import { rewriteImageMarkdown } from '../../src/provider/mapper/text.ts'

const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html?: string, options?: Record<string, unknown>) => any
}

function withDom(url: string, fn: (dom: any) => void | Promise<void>): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevMutationObserver = globalThis.MutationObserver
  const prevHTMLElement = globalThis.HTMLElement
  const prevNode = globalThis.Node
  ;(globalThis as unknown as { window: unknown }).window = dom.window
  ;(globalThis as unknown as { document: unknown }).document = dom.window.document
  ;(globalThis as unknown as { MutationObserver: unknown }).MutationObserver = dom.window.MutationObserver
  ;(globalThis as unknown as { HTMLElement: unknown }).HTMLElement = dom.window.HTMLElement
  ;(globalThis as unknown as { Node: unknown }).Node = dom.window.Node
  return Promise.resolve()
    .then(() => fn(dom))
    .finally(() => {
      ;(globalThis as unknown as { window: unknown }).window = prevWindow
      ;(globalThis as unknown as { document: unknown }).document = prevDocument
      ;(globalThis as unknown as { MutationObserver: unknown }).MutationObserver = prevMutationObserver
      ;(globalThis as unknown as { HTMLElement: unknown }).HTMLElement = prevHTMLElement
      ;(globalThis as unknown as { Node: unknown }).Node = prevNode
      dom.window.close()
    })
}

test('rewritePluginLoopbackUrl rewrites loopback plugin URLs only for remote origins', () => {
  const remote = 'https://dsh.cowboyblues.space'
  assert.equal(
    rewritePluginLoopbackUrl('http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fa%2Fpic.png', remote),
    'https://dsh.cowboyblues.space/plugins/agy-link/media?path=%2FUsers%2Fa%2Fpic.png',
  )
  assert.equal(
    rewritePluginLoopbackUrl('http://localhost:3085/plugins/agy-link/embed?path=%2Ftmp%2Fa.html', remote),
    'https://dsh.cowboyblues.space/plugins/agy-link/embed?path=%2Ftmp%2Fa.html',
  )
  assert.equal(
    rewritePluginLoopbackUrl('http://[::1]:3085/plugins/agy-link/assets/icon.svg', remote),
    'https://dsh.cowboyblues.space/plugins/agy-link/assets/icon.svg',
  )
  assert.equal(
    rewritePluginLoopbackUrl('https://cdn.example.com/photo.png', remote),
    'https://cdn.example.com/photo.png',
  )
  assert.equal(
    rewritePluginLoopbackUrl('http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fa%2Fpic.png', 'http://127.0.0.1:3085'),
    'http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fa%2Fpic.png',
  )
  assert.equal(
    rewritePluginLoopbackUrl('http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fa%2Fpic.png', ''),
    'http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fa%2Fpic.png',
  )
})

test('media URL helpers classify and extract local paths from loopback plugin media URLs', async () => {
  const loopbackVideo = 'http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fclip.mp4'
  assert.equal(extractPluginMediaPath(loopbackVideo), '/Users/demo/clip.mp4')
  assert.equal(isVideoFile(loopbackVideo), true)
  assert.equal(isImageFile('http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fpic.png'), true)
  assert.equal(isAudioFile('http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fvoice.mp3'), true)
  assert.equal(isLocalMediaTarget(loopbackVideo), true)
  assert.equal(isLocalMediaTarget('https://example.com/clip.mp4'), false)

  await withDom('https://dsh.cowboyblues.space/chat', () => {
    assert.equal(
      buildMediaUrl(loopbackVideo),
      'https://dsh.cowboyblues.space/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fclip.mp4',
    )
    assert.equal(
      buildMediaUrl(loopbackVideo, { compat: true }),
      'https://dsh.cowboyblues.space/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fclip.mp4&compat=1',
    )
  })
})

test('rewriteImageMarkdown and extractImageMarkdownMatches support macOS /Users paths and loopback plugin URLs', () => {
  const md = 'Look: ![Shot](/Users/demo/shot.png) and ![Clip](http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fframe.webp)'
  const rewritten = rewriteImageMarkdown('![Shot](/Users/demo/shot.png)', 'http://127.0.0.1:3085/plugins/agy-link/media')
  assert.equal(rewritten, '![Shot](http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fshot.png)')

  const matches = extractImageMarkdownMatches(md)
  assert.equal(matches.length, 2)
  assert.equal(matches[0]?.target, '/Users/demo/shot.png')
  assert.equal(matches[1]?.target, 'http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fframe.webp')

  const hit = matchAltSpanToImage('加载失败 · Clip', matches, 0)
  assert.ok(hit)
  assert.equal(hit.displayAlt, 'Clip')
  assert.equal(hit.match.target, matches[1]?.target)
})

test('remote scanner immediately rewrites loopback media tags and recovers DSH failed imageAlt spans', async () => {
  await withDom('https://dsh.cowboyblues.space/session/1', async () => {
    const dispose = installImageEnhancer()
    try {
      const wrap = document.createElement('div')
      wrap.className = '_markdown_abc'
      const md = '![Render](http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Frender.png)'
      ;(wrap as unknown as Record<string, unknown>).__reactPropsTest = { text: md }

      const liveImg = document.createElement('img')
      liveImg.setAttribute('src', 'http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Flive.png')
      const liveVideo = document.createElement('video')
      liveVideo.setAttribute('src', 'http://127.0.0.1:3085/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fclip.mp4')
      const failedAlt = document.createElement('span')
      failedAlt.className = '_imageAlt_xyz'
      failedAlt.textContent = '加载失败 · Render'

      wrap.appendChild(liveImg)
      wrap.appendChild(liveVideo)
      wrap.appendChild(failedAlt)
      document.body.appendChild(wrap)

      // MutationObserver microtask runs BEFORE the 100ms debounced scan.
      await Promise.resolve()
      assert.equal(
        liveImg.getAttribute('src'),
        'https://dsh.cowboyblues.space/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Flive.png',
        'live img src must be rewritten immediately on remote clients',
      )
      assert.equal(
        liveVideo.getAttribute('src'),
        'https://dsh.cowboyblues.space/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Fclip.mp4',
        'live video src must be rewritten immediately on remote clients',
      )

      scanAndEnhanceImages()
      const card = wrap.querySelector('.agy-image-card')
      assert.ok(card, 'failed _imageAlt_ span must be recovered into an .agy-image-card')
      const recoveredImg = card.querySelector('img') as HTMLImageElement | null
      assert.equal(
        recoveredImg?.getAttribute('src'),
        'https://dsh.cowboyblues.space/plugins/agy-link/media?path=%2FUsers%2Fdemo%2Frender.png',
      )
      assert.equal(card.querySelector('.agy-image-caption')?.textContent, 'Render')
      assert.equal(failedAlt.style.display, 'none')
    } finally {
      dispose()
    }
  })
})
