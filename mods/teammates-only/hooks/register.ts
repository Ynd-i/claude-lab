import type { Register } from 'claude-code'

// A teammate is a separate process, so its requests count as a main
// conversation and keep the 1-hour prompt cache. Every other agent (a subagent,
// a workflow's agent(), a command's fork such as /fork) gets 5 minutes.
// guard-agent.sh names each Agent call of the lead, which makes it a teammate.
// Any other agent is refused here, in the lead and in each teammate.
const REFUSED =
  "Blocked: this agent would run on the 5-minute prompt cache, which this session does not allow. Start agents with the lead's Agent tool, which makes each one a teammate. Inside a teammate, do the work yourself, or end with a note that it needs another teammate."

export const register: Register = on => {
  on('agent.spawn', (_, e, next) => (e.isTeammate ? next(e) : { deny: REFUSED })).catch(
    ($, e, next) => (next.called ? next(e) : { deny: REFUSED }),
  )
}
