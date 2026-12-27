import { createHash } from 'node:crypto'
import { inDemo } from './output.js'

const style = `
:root{color-scheme:light dark;--bg:#f2f2f7;--card:#fff;--text:#1c1c1e;--dim:#636366;--line:#d1d1d6;--blue:#0067d6;--bad:#c4221a}
@media(prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--text:#f2f2f7;--dim:#a1a1a6;--line:#3a3a3c;--blue:#0a84ff;--bad:#ff6961}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:17px/1.45 system-ui,sans-serif}
main{max-width:27rem;margin:0 auto;padding:2rem 1rem}
form{background:var(--card);border-radius:1.1rem;padding:1.4rem;margin:0}
h1{font-size:1.45rem;line-height:1.25;margin:0 0 .4rem}
p{margin:0 0 1rem;color:var(--dim)}p b{color:var(--text)}
fieldset{border:0;margin:0 0 1.2rem;padding:0}legend,.label{font-weight:600;padding:0;margin:0 0 .5rem;display:block}
.option{display:flex;gap:.7rem;padding:.7rem .8rem;border:1px solid var(--line);border-radius:.8rem;margin-bottom:.5rem}
.option:has(:checked){border-color:var(--blue);box-shadow:inset 0 0 0 1px var(--blue)}
.option input{margin:.25rem 0 0;accent-color:var(--blue);width:1.1rem;height:1.1rem;flex:none}
.option small{display:block;color:var(--dim)}
#code{width:100%;font:600 1.5rem/1.2 ui-monospace,monospace;letter-spacing:.12em;text-align:center;text-transform:uppercase;padding:.7rem;border:1px solid var(--line);border-radius:.8rem;background:transparent;color:inherit}
.hint{font-size:.9rem;margin:.5rem 0 1.2rem}code{font:.9em ui-monospace,monospace;overflow-wrap:anywhere}
.bad{color:var(--bad);font-weight:600}.address{overflow-wrap:anywhere}
ol{margin:0;padding-left:1.3rem}li{margin-bottom:.8rem}
button{width:100%;font:600 1.05rem system-ui,sans-serif;padding:.8rem;border:0;border-radius:.8rem;background:var(--blue);color:#fff;cursor:pointer}
button.quiet{background:none;color:var(--dim);font-weight:400;margin-top:.4rem}
:focus-visible{outline:3px solid var(--blue);outline-offset:2px}`
const policy = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'; frame-ancestors 'none'; base-uri 'none'`

const options = {
  read: ['Read', 'Read and search chats, messages, photos and contacts.'],
  ask: ['Read, and ask before sending', 'Each send waits until you approve it on your machine.'],
  send: ['Read and send', 'Messages, reactions and read receipts go out at once, without asking you.']
}

const escape = value => String(value).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`)

const called = ({ name, client }) => name && name !== URL.parse(client)?.host ? ` It calls itself “${escape(name)}”, which freebubbles cannot check.` : ''

const newApp = request => `<h1>Approve this app first</h1>
  <p>freebubbles does not know <b>${escape(request.client)}</b>. You return to <b class="address">${escape(request.callback)}</b>. Continue only if you started this just now and know both addresses.</p>
  <ol><li>On the machine that runs freebubbles, run:<br><code>freebubbles remote approve ${request.id}</code></li>
  <li>Go back to the app and connect again.</li><li>Type the code that the command gave you.</li></ol>`

function form({ app, host, local, unknown, offered, demo, access = offered.includes('ask') ? 'ask' : 'read', refused }) {
  const choices = offered.map(level => `<label class="option"><input type="radio" name="access" value="${level}"${level === access ? ' checked' : ''}>
    <span>${options[level][0]}<small>${options[level][1]}</small></span></label>`).join('')
  return `<form method="post"><h1>Connect ${escape(app)} to ${demo ? 'the demo chats' : 'your iMessages'}</h1>
    ${unknown ? `<p>freebubbles does not know this app.${called(unknown)} You return to <b class="address">${escape(unknown.callback)}</b>. Continue only if you started this just now and know that address.</p>` :
    `<p>You return to <b>${escape(host)}</b>. Continue only if you started this${local ? ' on this computer' : ''} just now.</p>`}
    <fieldset><legend>It may</legend>${choices}</fieldset>
    <label class="label" for="code">Pairing code</label>
    <input id="code" name="code" maxlength="12" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" required${refused ? ' aria-invalid="true" aria-describedby="problem"' : ''}>
    ${refused ? `<p class="hint bad" id="problem" role="alert">${escape(refused)}</p>` : ''}
    ${unknown ? `<p class="hint">For a code, run this on the machine that runs freebubbles: <code>freebubbles remote approve ${unknown.id}</code></p>` : refused ? '' :
    '<p class="hint">From <code>freebubbles remote on</code>. Run it again for a new code, or ask your agent.</p>'}
    <button>Connect</button><button class="quiet" name="cancel" value="1" formnovalidate>Cancel</button></form>`
}

export function consentPage(res, page) {
  res.set({ 'Content-Security-Policy': policy, 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' })
  const body = page.ended ? `<form><h1>Not connected</h1><p>${escape(page.ended)}</p></form>` :
    (page.demo ? inDemo : String)(page.approve ? `<form>${newApp(page.approve)}</form>` : form(page))
  return res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Connect to freebubbles</title><style>${style}</style><main>${body}</main></html>`)
}
