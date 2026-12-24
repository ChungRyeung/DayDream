import type { Graph } from './graph.js'
export function leadPlan(g: Graph, id: string): Graph
export function distribute(
  g: Graph,
  id: string,
  groups: unknown,
  reserved?: number,
  researchId?: string,
  spent?: number,
): { graph: Graph; base: number; calls: number; parallel: number; roles: { id: string; paths: string[] }[]; adviser?:{id:string;files:string[];provider:string;model:string} }
