// Edition is fixed for the lifetime of the PC daemon. A client request cannot
// install a service or change provider policy.
const presets = ['core', 'focus', 'canvas', 'desktop', 'full']
const edition = process.env.AC_EDITION ?? 'full'
if (!presets.includes(edition)) throw new Error('INVALID_EDITION')
const index = presets.indexOf(edition)
export const features = Object.freeze({
  edition,
  pc: index >= 1,
  teams: index >= 1,
  canvas: index >= 2,
  bots: index >= 3,
  skills: index >= 3,
  remote: index >= 4,
})
export function supported(name: string) {
  if (['personal_bots', 'bot_automations'].includes(name)) return features.bots
  if (name === 'mobile_remote') return features.remote
  if (name === 'skill_management' || name.endsWith('_direct')) return features.skills
  if (['canvas', 'flow_versions', 'typed_ports'].includes(name)) return features.canvas
  if (
    [
      'focus',
      'fix-and-test',
      'best-of-n',
      'local-to-review',
      'plan-and-code',
      'role_retry',
      'comments',
      'manual_handoff',
      'local_only',
      'skills',
      'hooks',
      'sessions',
      'checkpoint',
    ].includes(name)
  )
    return features.teams
  return true
}
export const isolation = Object.freeze({
  default: 'independent_selected_files',
  // Only host Git can borrow objects, never the candidate or a child agent.
  borrowObjects: process.env.DAYDREAM_BORROW_OBJECTS === '1' && process.env.DAYDREAM_PRIVATE_WORKTREE === '1',
  privateWorktree: process.env.DAYDREAM_PRIVATE_WORKTREE === '1',
  worktree: false,
  reason: 'SHARED_GIT_MUTABLE',
})
