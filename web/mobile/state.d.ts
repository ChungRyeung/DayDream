type Notice = 'waiting' | 'question' | 'failed' | 'recovery' | 'complete'
type View = {
  runs: { id: string; state: string; postTest?: string; needsResponse: boolean; generation: number; pcQuestions?: string[] }[]
  bots: { id: string; pending: number; questions: string[] }[]
}
export const notices: Record<Notice, string>
export function notificationView(snapshot: View): View
export function notificationChanges(previous: View | undefined, next: View): Notice[]
