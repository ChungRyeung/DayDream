import type { Graph, Node, GraphIssue } from './graph.js'
export type Fragment = {
  id: string
  version: number
  name: string
  digest: string
  members: Record<string, string>
}
export function validFragments(pins: unknown): pins is Fragment[]
export function isMember(node?: Node): boolean
export function fragmentIssues(graph: Graph): GraphIssue[]
export function fragmentLabel(graph: Graph, id: string): string
