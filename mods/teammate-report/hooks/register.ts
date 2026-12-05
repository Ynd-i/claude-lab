import type { Register } from 'claude-code'

// A teammate's report reaches the lead as an idle notification, and Claude Code
// cuts the report in it at 4,000 characters. team-report.sh publishes the full
// report. When the notification lacks part of it, this sends the published
// report in its place.
//
// Then the teammate is stopped, as a subagent ends when it reports. Claude Code
// shows a teammate in a pane of its own as running until it is stopped. Only a
// teammate's last turn publishes a report: one that waits for background work,
// or that the person interrupted in its pane, publishes none and keeps running.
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
    const isPublished = taken.exitCode === 0
    const report = taken.stdout
    const isWhole = e.text.includes(JSON.stringify(report))
    // Plain text, not the notification with a longer `result`: Claude Code cuts
    // that field again after this hook, and drops a field it does not know.
    const delivered = await next(
      !isPublished || report === '' || isWhole
        ? e
        : { ...e, text: `Teammate "${from}" finished. Its report, in full:\n\n${report}` },
    )
    // On a timer, so this hook returns before the teammate's pane closes.
    if (isPublished) $.clock.after(0, () => void $.tool.call({ tool: 'TaskStop', task_id: from }))
    return delivered
  })
}
