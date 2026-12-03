import type { Register } from 'claude-code'

// A teammate's report reaches the lead as an idle notification, and Claude Code
// cuts the report in it at 4,000 characters. agent-result.sh publishes the full
// report, and this decides what the lead reads:
// - While that hook holds an Agent call for the teammate, the report is the
//   call's result. The hook keeps a file with its pid. This consumes the
//   notification, so the lead reads the report once, and removes the file to
//   tell the hook.
// - Otherwise (a follow-up, a call that waited 55 minutes) the notification is
//   the only delivery. When it lacks part of the report, this sends the
//   published report in its place.
const SAVED = 4
const TAKE = [
  'd="/tmp/claude-lab-$(id -u)"; w="$d/$1/$2.waiting"',
  'if kill -0 "$(cat "$w" 2>/dev/null)" 2>/dev/null; then rm -f "$w"; exit 0; fi',
  'r="$d/$2@$(cat "$d/$1/team" 2>/dev/null).report"',
  `[ -f "$r" ] && jq -j .text "$r" && rm -f "$r" && exit ${SAVED}`,
  'exit 3',
].join('\n')

export const register: Register = on => {
  on('session.receive', async ($, e, next) => {
    if (!/"type"\s*:\s*"idle_notification"/.test(e.text)) return next(e)
    const from = /"from"\s*:\s*"([A-Za-z0-9._-]+)"/.exec(e.text)?.[1]
    if (!from) return next(e)
    const taken = await $.process.run(['/bin/sh', '-c', TAKE, 'sh', await $.session.id(), from], {
      timeoutMs: 5000,
    })
    if (taken.exitCode === 0) return { consumed: 'returned as the result of the Agent call' }
    const report = taken.stdout
    if (taken.exitCode !== SAVED || e.text.includes(JSON.stringify(report))) return next(e)
    // Plain text, not the notification with a longer `result`: Claude Code cuts
    // that field again after this hook, and drops a field it does not know.
    return next({ ...e, text: `Teammate "${from}" is idle. Its report, in full:\n\n${report}` })
  })
}
