import { z } from 'zod'
export { z }
import { validateShape, type Graph } from '../web/graph.js'
import { looksSecret } from './contracts.ts'

export const graphSchema = z
  .custom<Graph>(validateShape)
  .refine((g) => !looksSecret(JSON.stringify(g)), 'SECRET_DETECTED')
export const flowInput = z.strictObject({
  graph: graphSchema,
  flowId: z.uuid().optional(),
  version: z.number().int().positive().optional(),
  corrections: z.strictObject({
    stateVersion:z.number().int().positive(),
    items:z.array(z.strictObject({
      ref:z.string().regex(/^[a-f0-9]{64}$/),
      role:z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/),
    })).min(1).max(64),
    includePatch:z.boolean(),
  }).optional(),
  answers: z.record(z.string().max(40), z.string().trim().min(1).max(2048)).optional(),
  rerun: z
    .strictObject({
      parentId: z.uuid(),
      from: z.array(z.string().min(1).max(40)).min(1).max(64),
      intent: z.enum(['compare','replace']).optional(),
      stateVersion: z.number().int().positive().optional(),
    })
    .optional(),
  reply: z
    .strictObject({
      role: z.string().min(1).max(40),
      stateVersion: z.number().int().positive(),
      questionId: z.uuid(),
      memo: z.string().trim().min(1).max(4096),
    })
    .optional(),
})
export const flowRun = flowInput.extend({
  allowSend: z.literal(true),
  planHash: z.string().regex(/^[a-f0-9]{64}$/),
})
export type FlowInput = z.infer<typeof flowInput>
