import type { Register } from 'claude-code'

// A teammate's report reaches the lead as an idle notification, and Claude Code
// cuts the report in it at 4,000 characters. team-report.sh publishes the full
// report. When the notification lacks part of it, this sends the published
// report in its place.
const TAKE = [
  'd="/tmp/claude-lab-$(id -u)"',
  'r="$d/$2@$(cat "$d/$1/team" 2>/dev/null).report"',
  '[ -f "$r" ] && cat "$r" && rm -f "$r"',
].join('\n')

export const register: Register = on => {
  on('session.receive', async ($, e, next) => {
    if (!/"type"\s*:\s*"idle_notification"/.test(e.text)) return next(e)
    const from = /"from"\s*:\s*"([A-Za-z0-9._-]+)"/.exec(e.text)?.[1]
    if (!from) return next(e)
    const taken = await $.process.run(['/bin/sh', '-c', TAKE, 'sh', await $.session.id(), from], {
      timeoutMs: 5000,
    })
    const report = taken.stdout
    const isWhole = e.text.includes(JSON.stringify(report))
    if (taken.exitCode !== 0 || report === '' || isWhole) return next(e)
    // Plain text, not the notification with a longer `result`: Claude Code cuts
    // that field again after this hook, and drops a field it does not know.
    return next({ ...e, text: `Teammate "${from}" is idle. Its report, in full:\n\n${report}` })
  })
}
