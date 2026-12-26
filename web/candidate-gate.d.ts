import type { Candidate, Run, AgentRole } from '../shared/contracts.ts'
import type { previewSelection } from '../daemon/candidate-selection.ts'
export type GroupPreview = ReturnType<typeof previewSelection>
type Target={path:string;side:'old'|'new';line:number}
type Delta={text:string;old?:number;new?:number;mark?:string}
export function parseDiff(patch:string):{header:string;old?:string;new?:string;lines:Delta[]}[]
export function patchLine(patch:string,target:Target):Delta|undefined
export function candidateLineAuthors(run:Run,candidate:Candidate,target:Target):AgentRole[]
export function candidateAuthors(r: Run, candidate: string): AgentRole[]
export function candidateLock(r: Run & { allowedActions?: string[] }, c?: Candidate): string
export function selectionMatches(preview: GroupPreview, version: number, candidate: Candidate, ids: string[]): boolean
export function selectionBlocker(preview: GroupPreview): string
