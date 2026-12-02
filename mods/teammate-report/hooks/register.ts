import type { Register } from 'claude-code'

// agent-result.sh returns a teammate's report as the result of the Agent call
// that started it. The same report then arrives as an idle notification. While
// that hook waits it holds a file with its pid. When the file is there and the
// hook is alive, this consumes the notification, so the lead reads the report
// once, and removes the file to tell the hook.
const TAKE =
  'f="/tmp/claude-lab-$(id -u)/$1/$2.waiting"; kill -0 "$(cat "$f" 2>/dev/null)" 2>/dev/null && rm -f "$f"'

export const register: Register = on => {
  on('session.receive', async ($, e, next) => {
    if (!/"type"\s*:\s*"idle_notification"/.test(e.text)) return next(e)
    const from = /"from"\s*:\s*"([A-Za-z0-9._-]+)"/.exec(e.text)?.[1]
    if (!from) return next(e)
    const taken = await $.process.run(['/bin/sh', '-c', TAKE, 'sh', await $.session.id(), from], {
      timeoutMs: 5000,
    })
    return taken.exitCode === 0 ? { consumed: 'returned as the result of the Agent call' } : next(e)
  })
}
