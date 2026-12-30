import type { Actor } from '../writes/attributes/values'

/**
 * The means a chain's write is made by: the chain's name and the run it ran
 * under. A chain writes as the member it acts for, so the actor columns name
 * that member; this rides on the actor beside them, in memory only. No
 * column stores it: a write's rows name the member, and only the run names
 * the chain.
 */
export type ChainMeans = {
  readonly chain: string
  readonly runId: string
}

/** The actor a chain's `act` step writes with: its member, by way of the chain. */
export type ChainActor = {
  readonly type: 'user'
  readonly id: string
  readonly via: ChainMeans
}

/**
 * Whether a write by `actor` may start a chain or send an event a chain
 * listens for. A chain's own write never does, so no chain feeds itself.
 */
export const startsChains = (actor: Actor): boolean =>
  actor.type !== 'user' || actor.via === undefined
