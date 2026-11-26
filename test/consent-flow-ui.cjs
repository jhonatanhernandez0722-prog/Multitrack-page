/**
 * Prueba en un navegador real (Electron) de lo que vive un admin con los documentos EN VIGOR: acepta una
 * sola vez y después no se le vuelve a pedir (al recargar, al salir y entrar, al renovarse la sesión del
 * panel), y puede subir una canción.
 *
 * Uso (con el Electron de la app): electron test/consent-flow-ui.cjs
 */
const { app, BrowserWindow } = require('electron')
const { spawn } = require('node:child_process')
const path = require('node:path')

let failures = 0
const ok = (cond, msg) => {
  console.log(`${cond ? '✔' : '✘'} ${msg}`)
  if (!cond) failures++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
app.on('window-all-closed', () => {})

app.whenReady().then(async () => {
  const root = path.resolve(__dirname, '..')
  const today = new Date().toISOString().slice(0, 10)
  const server = spawn(process.env.NODE_BIN || 'node', ['--import', './test/register.mjs', 'test/server.mjs'], {
    cwd: root,
    env: { ...process.env, GOSEN_LEGAL_PREVIEW: JSON.stringify({ effective: today }) }
  })
  const port = await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => {
      const m = /PORT (\d+)/.exec(String(d))
      if (m) resolve(Number(m[1]))
    })
    server.stderr.on('data', (d) => process.stderr.write(d))
    server.on('exit', (c) => reject(new Error(`servidor terminó (${c})`)))
  })
  const base = `http://127.0.0.1:${port}`
  const errors = []
  const newWindow = (width, height) => {
    const w = new BrowserWindow({ show: false, width, height, webPreferences: { offscreen: true } })
    w.webContents.on('console-message', (e) => e.level === 'error' && errors.push(e.message))
    return w
  }
  let win = newWindow(1280, 900)
  const js = (code) => win.webContents.executeJavaScript(code, true)
  const waitFor = async (cond, label, ms = 8000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await js(cond).catch(() => false)) return true
      await sleep(100)
    }
    ok(false, `tiempo agotado: ${label}`)
    return false
  }
  const consentShown = `!$('consentForm').classList.contains('hide')`
  const panelShown = `!$('panel').classList.contains('hide')`

  try {
    await win.loadURL(base + '/admin')
    await js(`localStorage.clear(); $('email').value = 'admin@iglesia.com'; $('pass').value = 'x'; $('lbtn').click(); 0`)
    await waitFor(consentShown, 'formulario de aceptación')
    ok(await js(consentShown), 'la primera vez se piden los documentos')
    await js(`$('cTerms').click(); $('cPrivacy').click(); $('cbtn').click(); 0`)
    await waitFor(panelShown, 'panel tras aceptar')
    ok(await js(panelShown), 'tras aceptar entra al panel')

    await win.loadURL(base + '/admin')
    await waitFor(panelShown, 'panel al recargar')
    ok((await js(panelShown)) && !(await js(consentShown)), 'al recargar la página no se vuelve a pedir')

    await js(`$('logout').click(); 0`)
    await js(`$('email').value = 'admin@iglesia.com'; $('pass').value = 'x'; $('lbtn').click(); 0`)
    await waitFor(panelShown, 'panel al volver a entrar')
    ok((await js(panelShown)) && !(await js(consentShown)), 'al salir y volver a entrar no se vuelve a pedir')

    // La sesión del panel (2 h) se acaba: se pide otra sin volver a pedir la aceptación.
    await js(`(() => { const s = JSON.parse(localStorage.getItem('gosen.cloud.session')); s.panel.exp = Date.now() - 1000; localStorage.setItem('gosen.cloud.session', JSON.stringify(s)); location.reload() })(); 0`)
    await waitFor(panelShown, 'panel con la sesión renovada')
    ok((await js(panelShown)) && !(await js(consentShown)), 'al renovarse la sesión del panel no se vuelve a pedir')

    // Subida de un ZIP mínimo (una pista WAV vacía).
    await js(`(async () => {
      const name = new TextEncoder().encode('pista.wav')
      const data = new Uint8Array(44)
      const crc = 0
      const local = new Uint8Array(30 + name.length); const lv = new DataView(local.buffer)
      lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint32(14, crc, true); lv.setUint32(18, data.length, true); lv.setUint32(22, data.length, true); lv.setUint16(26, name.length, true); local.set(name, 30)
      const central = new Uint8Array(46 + name.length); const cv = new DataView(central.buffer)
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true); cv.setUint16(28, name.length, true); cv.setUint32(42, 0, true); central.set(name, 46)
      const end = new Uint8Array(22); const ev = new DataView(end.buffer)
      ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, 1, true); ev.setUint16(10, 1, true); ev.setUint32(12, central.length, true); ev.setUint32(16, local.length + data.length, true)
      const f = new File([local, data, central, end], 'Prueba subida.zip', { type: 'application/zip' })
      const dt = new DataTransfer(); dt.items.add(f)
      $('drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    })(); 0`)
    await waitFor(`!!document.querySelector('#queue .job.ok, #queue .job.fail')`, 'subida terminada', 15000)
    const job = await js(`(() => { const j = document.querySelector('#queue .job'); return j ? { ok: j.classList.contains('ok'), text: j.textContent } : null })()`)
    ok(job && job.ok, `la subida termina bien (${job ? job.text.trim() : 'sin trabajo'})`)
    ok(!(await js(consentShown)), 'durante la subida no se pide la aceptación')
    ok(!errors.length, `sin errores en la consola${errors.length ? ': ' + errors.join(' | ') : ''}`)

    // --- En el celular: el panel tiene sus secciones arriba y la página principal un menú ------------
    const fs = require('node:fs')
    const out = path.join(root, 'test-output')
    fs.mkdirSync(out, { recursive: true })
    const shot = async (w, name) => fs.writeFileSync(path.join(out, `${name}.png`), (await w.webContents.capturePage()).toPNG())
    win.destroy()
    win = newWindow(390, 844)
    await win.loadURL(base + '/admin#biblioteca')
    await waitFor(panelShown, 'panel en el celular')
    const tabs = await js(`(() => { const s = getComputedStyle(document.querySelector('.sidebar')); const items = [...document.querySelectorAll('.sidebar .nav-item')].map(a => ({ t: a.textContent.trim(), w: a.getBoundingClientRect().width })); return { shown: s.display !== 'none', items, scrollX: document.documentElement.scrollWidth > innerWidth } })()`)
    ok(tabs.shown && tabs.items.length === 6 && tabs.items.every((i) => i.w > 40) && tabs.items.some((i) => /Subir canciones/.test(i.t)), `en el celular el panel muestra sus 6 secciones arriba (${tabs.items.map((i) => i.t).join(', ')})`)
    ok(!tabs.scrollX, 'el panel no se desborda de lado en el celular')
    await shot(win, 'celular-panel-biblioteca')
    await js(`document.querySelector('.sidebar .nav-item[data-view="upload"]').click(); 0`)
    ok(await js(`document.querySelector('.app-main').dataset.view === 'upload' && getComputedStyle($('drop')).display !== 'none'`), 'en el celular se llega a «Subir canciones»')
    await sleep(400)
    ok(await js(`document.querySelector('.sidebar .nav-item.active').dataset.view === 'upload'`), 'en el celular la pestaña marcada es la de la vista abierta')
    await shot(win, 'celular-panel-subir')
    ok(await js(`getComputedStyle(document.querySelector('.mobile-legal')).display !== 'none'`), 'en el celular el panel muestra los documentos legales al final')

    await win.loadURL(base + '/')
    await sleep(400)
    const menu = await js(`({ btn: getComputedStyle($('#menuBtn') || document.getElementById('menuBtn')).display !== 'none', hidden: getComputedStyle(document.getElementById('navLinks')).display === 'none' })`.replace(/\$\('#menuBtn'\) \|\| /, ''))
    ok(menu.btn && menu.hidden, 'en el celular la página principal tiene botón de menú (las secciones están dentro)')
    await js(`document.getElementById('menuBtn').click(); 0`)
    await sleep(200)
    const opened = await js(`(() => { const n = document.getElementById('navLinks'); const links = [...n.querySelectorAll('a')].filter(a => a.getBoundingClientRect().height > 0).map(a => a.textContent.trim()); return { shown: getComputedStyle(n).display !== 'none', links, expanded: document.getElementById('menuBtn').getAttribute('aria-expanded') } })()`)
    ok(opened.shown && opened.expanded === 'true' && ['Precios', 'Legal', 'Funciones', 'Contratar un plan'].every((t) => opened.links.includes(t)), `al tocarlo muestra las secciones (${opened.links.join(', ')})`)
    await shot(win, 'celular-inicio-menu')
    await js(`[...document.querySelectorAll('#navLinks a')].find(a => a.textContent.trim() === 'Precios').click(); 0`)
    await sleep(600)
    ok(await js(`getComputedStyle(document.getElementById('navLinks')).display === 'none' && location.hash === '#precios'`), 'al elegir «Precios» va a los precios y el menú se cierra')
    await js(`document.getElementById('menuBtn').click(); 0`)
    await sleep(150)
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); 0`)
    ok(await js(`getComputedStyle(document.getElementById('navLinks')).display === 'none'`), 'Escape cierra el menú')
    win.destroy()
    win = newWindow(1280, 900)
    await win.loadURL(base + '/')
    await sleep(300)
    const desk = await js(`({ w: innerWidth, btn: getComputedStyle(document.getElementById('menuBtn')).display, links: getComputedStyle(document.getElementById('navLinks')).display })`)
    ok(desk.btn === 'none' && desk.links !== 'none', `en computador se ven las secciones y no el botón de menú (${JSON.stringify(desk)})`)
  } catch (err) {
    ok(false, 'error: ' + err.message)
  } finally {
    server.kill()
    console.log(failures ? `\n${failures} fallaron` : '\nTodo bien')
    app.exit(failures ? 1 : 0)
  }
})
