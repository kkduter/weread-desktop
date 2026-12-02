const { app, BrowserWindow, WebContentsView, Menu, dialog, ipcMain, net, session, shell } = require('electron')
const { existsSync } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')

const home = 'https://weread.qq.com/'
const cdn = 'https://cdn.weread.qq.com'
const staticPath = '/web/wrweb-next/_nuxt/'
const assetPattern = /^[\w.-]+\.(?:js|css|woff2|png|webp|svg)$/
const digest = data => createHash('sha256').update(data).digest('hex')
const webPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true }
const maxPackageBytes = 32 * 1024 * 1024
let win, view, readerSession, downloadSession, packageFile
let cache = new Map(), hits = 0, busy = false
const systemIcon = '/usr/share/icons/hicolor/256x256/apps/weread.png'
let failedUrl = null
let lastPage = null
let parkedReader = null
let retainReaderOnSuccess = false
let readerRefresh = false
let navigatingUrl = null
let retryTimer
let loading = false
let testOffline = false
let message = '等待后台预下载'

function isAsset(raw) {
  const url = new URL(raw)
  return url.origin === cdn && !url.username && !url.password && !url.search && !url.hash &&
    url.pathname.startsWith(staticPath) && assetPattern.test(url.pathname.slice(staticPath.length))
}

function status() {
  const active = [...cache.values()].filter(entry => entry.expiresAt > Date.now())
  return { count: active.length, bytes: active.reduce((size, entry) => size + entry.data.length, 0),
    hits, busy, message }
}

async function loadPackage() {
  try {
    if ((await fs.stat(packageFile)).size > maxPackageBytes * 2) throw new Error('资源包大小异常')
    const entries = JSON.parse(await fs.readFile(packageFile, 'utf8'))
    const loaded = new Map()
    for (const [url, entry] of entries) {
      const data = Buffer.from(entry.data, 'base64')
      if (isAsset(url) && entry.expiresAt > Date.now() && digest(data) === entry.sha256) {
        loaded.set(url, { ...entry, data })
      }
    }
    cache = loaded
    if (cache.size) message = '本地资源包已启用'
  } catch (error) {
    if (error.code !== 'ENOENT') message = '本地资源包不可用，可重新下载'
  }
}

async function downloadPackage() {
  if (busy) return
  busy = true
  message = '正在读取官网资源清单…'
  try {
    const options = { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20000) }
    const index = await downloadSession.fetch(home, options)
    if (!index.ok) throw new Error('官网首页请求失败')
    const html = await index.text()
    const urls = [...new Set(html.match(/https:\/\/cdn\.weread\.qq\.com\/web\/wrweb-next\/_nuxt\/[\w.-]+\.(?:js|css|woff2|png|webp|svg)(?=["'])/g) || [])]
      .filter(isAsset).filter(url => !url.endsWith('-legacy.js')).slice(0, 60)
    const next = new Map()
    let total = 0
    for (let offset = 0; offset < urls.length; offset += 4) {
      message = `正在检查资源 ${offset + 1}–${Math.min(offset + 4, urls.length)} / ${urls.length}`
      await Promise.allSettled(urls.slice(offset, offset + 4).map(async url => {
        const existing = cache.get(url)
        if (existing && existing.expiresAt > Date.now() + 60 * 60 * 1000) {
          if (total + existing.data.length <= maxPackageBytes) {
            total += existing.data.length
            next.set(url, existing)
          }
          return
        }
        const res = await downloadSession.fetch(url, {
          ...options, signal: AbortSignal.timeout(20000), headers: { Origin: new URL(home).origin }
        })
        const policy = res.headers.get('cache-control') || ''
        const maxAge = Number(policy.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1] ?? 86400)
        const age = Number(res.headers.get('age') || 0)
        const type = res.headers.get('content-type')
        const vary = res.headers.get('vary') || ''
        if (res.status !== 200 || !type || !(maxAge > age) || /private|no-store|no-cache/i.test(policy) ||
            res.headers.has('set-cookie') || !vary.split(',').every(item => ['', 'accept-encoding', 'origin', 'access-control-request-headers', 'access-control-request-method'].includes(item.trim().toLowerCase()))) {
          await res.body?.cancel()
          return
        }
        const blocks = []
        let size = 0
        for await (const chunk of res.body) {
          size += chunk.length
          if (size > 8 * 1024 * 1024) return
          blocks.push(chunk)
        }
        if (total + size > maxPackageBytes) return
        const data = Buffer.concat(blocks)
        total += size
        const headers = {}
        for (const key of ['content-type', 'access-control-allow-origin', 'access-control-allow-credentials',
          'cross-origin-resource-policy', 'x-content-type-options']) {
          const value = res.headers.get(key)
          if (value) headers[key] = value
        }
        const expiresAt = Date.now() + Math.min(maxAge - age, 7 * 86400) * 1000
        next.set(url, { data, sha256: digest(data), expiresAt, headers })
      }))
    }
    if (!next.size) throw new Error('没有找到符合缓存条件的资源')
    if (next.size === cache.size && [...next].every(([url, entry]) => cache.get(url) === entry)) {
      message = '本地资源包已是最新'
      return
    }
    const serialized = [...next].map(([url, entry]) => [url, { ...entry, data: entry.data.toString('base64') }])
    await fs.writeFile(packageFile + '.tmp', JSON.stringify(serialized), { mode: 0o600 })
    await fs.rename(packageFile + '.tmp', packageFile)
    cache = next
    message = '本地资源包已就绪'
  } catch (error) {
    message = `预下载未完成：${error.message}`
  } finally {
    busy = false
  }
}

function isOfficialNavigation(raw) {
  const url = new URL(raw)
  return url.protocol === 'https:' && ['weread.qq.com', 'x.weread.qq.com', 'open.weixin.qq.com',
    'login.weixin.qq.com', 'lp.open.weixin.qq.com', 'long.open.weixin.qq.com'].includes(url.host)
}

function protect(contents) {
  const route = (event, url) => {
    if (!isOfficialNavigation(url)) event.preventDefault()
  }
  contents.on('will-navigate', route)
  contents.on('will-redirect', route)
  contents.setWindowOpenHandler(({ url }) => {
    if (isOfficialNavigation(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: {
        webPreferences: { ...webPreferences, session: readerSession }
      } }
    }
    if (url.startsWith('https://')) void shell.openExternal(url).catch(() => {})
    return { action: 'deny' }
  })
  contents.on('did-create-window', child => protect(child.webContents))
}

function isReaderPage(raw) {
  const url = URL.parse(raw || '')
  return url?.origin === new URL(home).origin && /^\/(?:web\/)?reader\/[^/]+/.test(url.pathname)
}

function layout() {
  const [width, height] = win.getContentSize()
  view.setBounds({ x: 0, y: 0, width, height })
}

function createView() {
  const next = new WebContentsView({ webPreferences: { ...webPreferences, session: readerSession } })
  protect(next.webContents)
  installNavigation(next)
  win.contentView.addChildView(next)
  return next
}

function parkReader() {
  if (failedUrl || !isReaderPage(lastPage) || !isReaderPage(view.webContents.getURL())) return
  if (parkedReader) {
    win.contentView.removeChildView(parkedReader.view)
    parkedReader.view.webContents.close()
  }
  parkedReader = { view, url: view.webContents.getURL() }
  view.setVisible(false)
  view = createView()
  layout()
}

function restoreReader() {
  clearTimeout(retryTimer)
  const abandoned = view
  view = parkedReader.view
  lastPage = parkedReader.url
  parkedReader = null
  failedUrl = null
  navigatingUrl = null
  loading = false
  retainReaderOnSuccess = false
  readerRefresh = false
  win.contentView.removeChildView(abandoned)
  abandoned.webContents.close()
  layout()
  view.setVisible(true)
  view.webContents.focus()
}

function scheduleRetry() {
  clearTimeout(retryTimer)
  if (failedUrl && !loading) retryTimer = setTimeout(() => void reloadPage(), 5000)
}

function showFailure(url) {
  if (!isOfficialNavigation(url)) return
  if (readerRefresh && parkedReader?.url === url) {
    restoreReader()
    return
  }
  failedUrl = url
  view.setVisible(false)
  win.webContents.focus()
  scheduleRetry()
}

function showPage(url) {
  if (retainReaderOnSuccess && parkedReader?.url === url) {
    const recovered = view
    setImmediate(() => {
      if (view === recovered && retainReaderOnSuccess) restoreReader()
    })
    return
  }
  retainReaderOnSuccess = false
  readerRefresh = false
  lastPage = url
  clearTimeout(retryTimer)
  if (failedUrl) {
    failedUrl = null
    view.setVisible(true)
    view.webContents.focus()
  }
}

async function navigate(url) {
  clearTimeout(retryTimer)
  parkReader()
  const target = view
  try {
    await target.webContents.loadURL(url)
  } catch (error) {
    if (view === target && error.errno !== -3 && !failedUrl) showFailure(url)
  }
}

function openHome() {
  return navigate(home)
}

function reloadPage() {
  if (failedUrl) {
    if (!loading) {
      retainReaderOnSuccess = parkedReader?.url === failedUrl
      return navigate(failedUrl)
    }
    return
  }
  if (isReaderPage(lastPage)) {
    if (!net.isOnline() || testOffline) return
    readerRefresh = true
    return navigate(view.webContents.getURL())
  }
  view.webContents.reload()
}

function goBack() {
  const history = view.webContents.navigationHistory
  if (parkedReader && (failedUrl || !history.canGoBack())) return restoreReader()
  if (failedUrl && lastPage && lastPage !== failedUrl) {
    const previous = history.getEntryAtIndex(history.getActiveIndex() - 1)
    if (previous?.url !== lastPage) return navigate(lastPage)
  }
  if (history.canGoBack()) {
    clearTimeout(retryTimer)
    history.goBack()
  } else if (failedUrl) {
    return openHome()
  }
}

function handleKeys(contents) {
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) {
      event.preventDefault()
      void reloadPage()
    } else if (input.key === 'BrowserBack' || (input.alt && input.key === 'ArrowLeft')) {
      event.preventDefault()
      void goBack()
    }
  })
}

function installNavigation(source) {
  const web = source.webContents
  web.on('will-navigate', (event, url) => {
    if (view !== source || !isOfficialNavigation(url) || !isReaderPage(lastPage)) return
    const current = new URL(web.getURL())
    const next = new URL(url)
    if (current.pathname === next.pathname) return
    event.preventDefault()
    void navigate(url)
  })
  web.on('did-start-navigation', (_event, url, inPlace, mainFrame) => {
    if (view === source && mainFrame && !inPlace) {
      navigatingUrl = url
      loading = true
      clearTimeout(retryTimer)
    }
  })
  web.on('did-redirect-navigation', (_event, url, inPlace, mainFrame) => {
    if (view === source && mainFrame && !inPlace) navigatingUrl = url
  })
  web.on('did-stop-loading', () => {
    if (view !== source) return
    navigatingUrl = null
    loading = false
    scheduleRetry()
  })
  web.on('did-fail-load', (_event, code, _description, url, mainFrame) => {
    if (view === source && mainFrame && code !== -3) showFailure(url)
  })
  web.on('did-navigate', (_event, url, statusCode) => {
    if (view !== source || !isOfficialNavigation(url)) return
    if (statusCode >= 500 || statusCode < 0) showFailure(url)
    else showPage(url)
  })
  web.on('did-navigate-in-page', (_event, url, mainFrame) => {
    if (view === source && mainFrame && !failedUrl) lastPage = url
  })
  handleKeys(web)
}

function installRecovery() {
  handleKeys(win.webContents)
  const isRecovery = event => event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame
  ipcMain.handle('recovery-status', event => isRecovery(event) ? loading : false)
  ipcMain.handle('recovery-navigate', (event, action) => {
    if (!isRecovery(event)) return
    if (action === 'retry') return reloadPage()
    if (action === 'back') return goBack()
    if (action === 'home') return openHome()
  })
}

async function readBrowserCache(request) {
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== new URL(home).origin ||
      request.headers.has('range') || request.headers.has('authorization') ||
      !isReaderPage(view?.webContents.getURL())) return null

  try {
    const response = await readerSession.fetch(request, {
      bypassCustomProtocolHandlers: true,
      cache: 'only-if-cached',
      mode: 'same-origin'
    })
    const policy = response.headers.get('cache-control') || ''
    const lifetime = Number(policy.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1])
    const timestamp = Date.parse(response.headers.get('date') || '')
    const age = Number(response.headers.get('age') || 0)
    const elapsed = Math.max(age, (Date.now() - timestamp) / 1000)
    if (!response.ok || /(?:^|,)\s*(?:no-cache|no-store)\b/i.test(policy) ||
        !(elapsed < lifetime)) {
      await response.body?.cancel()
      return null
    }
    return response
  } catch {
    return null
  }
}

function installMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '阅读', submenu: [
      { label: '首页', accelerator: 'Alt+Home', click: () => void openHome() },
      { label: '返回', accelerator: 'Alt+Left', click: () => void goBack() },
      { label: '刷新', accelerator: 'CmdOrCtrl+R', click: () => void reloadPage() },
      { label: '全屏', role: 'togglefullscreen', accelerator: 'F11' },
      { type: 'separator' },
      { role: 'quit', label: '退出' }
    ] },
    { label: '资源包', submenu: [
      { label: '查看缓存状态', click: () => {
        const current = status()
        void dialog.showMessageBox(win, {
          title: '资源包',
          message: current.message,
          detail: `${current.count} 项可用资源 · ${(current.bytes / 1048576).toFixed(2)} MB
本次磁盘命中 ${current.hits} 次`
        })
      } },
      { label: '清空资源包', click: () => void clearPackage() }
    ] }
  ]))
}

async function clearPackage() {
  if (busy) {
    void dialog.showMessageBox(win, { message: '正在更新资源包，请稍后再清理。' })
    return
  }
  busy = true
  try {
    await fs.rm(packageFile, { force: true })
    cache.clear()
    hits = 0
    message = '本地资源包已清空，下次启动或定期检查时将自动下载'
  } catch (error) {
    message = `清理失败：${error.message}`
    void dialog.showMessageBox(win, { message })
  } finally {
    busy = false
  }
}

if (!app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  app.on('second-instance', () => { win?.restore(); win?.focus() })
  app.whenReady().then(async () => {
    packageFile = path.join(app.getPath('userData'), 'static-package.json')
    readerSession = session.fromPartition('persist:weread')
    downloadSession = session.fromPartition('public-assets', { cache: false })
    readerSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    readerSession.setPermissionCheckHandler(() => false)
    await loadPackage()
    await readerSession.protocol.handle('https', async request => {
      const networkFailure = () => request.url === navigatingUrl ||
        request.headers.get('sec-fetch-dest') === 'document'
        ? new Response('', { status: 503 })
        : Response.error()
      const entry = request.method === 'GET' && !request.headers.has('range') &&
        (!request.headers.has('origin') || request.headers.get('origin') === new URL(home).origin) &&
        cache.get(request.url)
      if (entry && entry.expiresAt > Date.now()) {
        hits++
        return new Response(entry.data, { headers: { ...entry.headers, 'cache-control': 'no-store' } })
      }
      if (!testOffline && net.isOnline()) {
        try {
          return await readerSession.fetch(request, { bypassCustomProtocolHandlers: true })
        } catch {
          // Keep genuinely offline requests within the browser cache.
        }
      }
      return await readBrowserCache(request) || networkFailure()
    })

    installMenu()
    win = new BrowserWindow({ width: 1240, height: 850, minWidth: 320, minHeight: 280,
      icon: existsSync(systemIcon) ? systemIcon : undefined,
      title: '微信读书 · 桌面阅读', autoHideMenuBar: true, backgroundColor: '#fff',
      useContentSize: true,
      webPreferences: { ...webPreferences, preload: path.join(__dirname, 'recovery-preload.cjs') } })
    win.on('page-title-updated', event => event.preventDefault())
    win.webContents.on('will-navigate', event => event.preventDefault())
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    view = createView()
    installRecovery()
    for (const event of ['resize', 'enter-full-screen', 'leave-full-screen']) win.on(event, layout)
    win.on('closed', () => {
      view.webContents.close()
      parkedReader?.view.webContents.close()
    })
    layout()
    await win.loadFile(path.join(__dirname, 'recovery.html'))
    const initialPage = openHome()
    const initialDownload = downloadPackage()
    const updateTimer = setInterval(downloadPackage, 6 * 60 * 60 * 1000)
    app.once('before-quit', () => {
      clearInterval(updateTimer)
      clearTimeout(retryTimer)
    })
    if (process.argv.includes('--verify')) {
      try {
        await Promise.all([initialPage, initialDownload])
        const sizes = []
        for (const [width, height] of [[400, 470], [760, 560], [1240, 850]]) {
          win.setContentSize(width, height)
          await new Promise(resolve => setTimeout(resolve, 150))
          const actual = win.getContentSize()
          const bounds = view.getBounds()
          if (bounds.x !== 0 || bounds.y !== 0 || actual[0] !== bounds.width || actual[1] !== bounds.height) {
            throw new Error('阅读视图未铺满窗口')
          }
          sizes.push(actual)
        }
        if (!cache.size) throw new Error(message)
        await view.webContents.loadURL(home)
        const page = await view.webContents.executeJavaScript(
          '({ title: document.title, login: [...document.querySelectorAll("button, a, span")].some(e => e.textContent.trim() === "登录") })'
        )
        console.log(JSON.stringify({ ...status(), page, sizes }))
        if (!hits || !page.title.includes('微信读书')) throw new Error('官网或缓存验证失败')
        const checkRecovery = async destination => {
          testOffline = true
          await navigate(destination)
          const deadline = Date.now() + 5000
          while (failedUrl !== destination && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
          if (failedUrl !== destination || view.getVisible()) throw new Error(`断网恢复页未显示：${failedUrl}，可见：${view.getVisible()}，当前地址：${view.webContents.getURL()}`)
          const button = await win.webContents.executeJavaScript('document.querySelector("#retry").textContent')
          if (button !== '立即重试') throw new Error('重试按钮未显示')
          testOffline = false
        }
        const destination = home + '?reconnect-check=1'
        await checkRecovery(destination)
        const deadline = Date.now() + 14000
        while (failedUrl && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200))
        if (failedUrl || !view.getVisible()) throw new Error('恢复联网后未自动重试')
        await checkRecovery(home + '?reconnect-check=2')
        await goBack()
        const backDeadline = Date.now() + 10000
        while (failedUrl && Date.now() < backDeadline) await new Promise(resolve => setTimeout(resolve, 200))
        const restored = view.webContents.getURL()
        if (failedUrl || new URL(restored).origin !== new URL(home).origin ||
            restored.includes('reconnect-check=2')) throw new Error(`失败页面无法返回上一页：${restored}`)
        const readerUrl = home + 'web/reader/8cb322605e2c008cb4c4217'
        await navigate(readerUrl)
        const loadDeadline = Date.now() + 10000
        while (!isReaderPage(lastPage) && Date.now() < loadDeadline) await new Promise(resolve => setTimeout(resolve, 100))
        if (!isReaderPage(lastPage)) throw new Error(`公开阅读页未加载：${view.webContents.getURL()}`)
        const original = view
        await original.webContents.executeJavaScript('globalThis.__readerPositionCheck = 43')
        await checkRecovery(home + '?reader-back-check=1')
        testOffline = true
        await goBack()
        await reloadPage()
        const position = await view.webContents.executeJavaScript(
          'globalThis.__readerPositionCheck += 1'
        )
        if (view !== original || position !== 44 || failedUrl) throw new Error('断网时原有阅读页面未保留')
        await checkRecovery(readerUrl)
        const readerDeadline = Date.now() + 14000
        while (view !== original && Date.now() < readerDeadline) await new Promise(resolve => setTimeout(resolve, 200))
        if (view !== original || failedUrl) throw new Error('刷新后未恢复原有阅读页面')
        console.log('已验证：断网返回原阅读页面，恢复联网重试后保留原阅读页面')
        app.quit()
      } catch (error) {
        console.error(error)
        app.exit(1)
      }
    }
  }).catch(error => { console.error(error); app.exit(1) })
  app.on('window-all-closed', () => app.quit())
}
