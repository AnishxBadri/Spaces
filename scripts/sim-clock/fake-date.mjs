// The fallback clock: `node --import <this file's URL>` replaces the global
// `Date` with one that adds the offset in SIM_CLOCK_FILE (the same "+<seconds>"
// file libfaketime reads). Only JavaScript's wall clock moves: timers,
// performance.now(), and OpenSSL's certificate checks stay on real time, so
// TLS to real hosts keeps working. run.sh uses it when SIM_CLOCK_NODE=import.
import { readFileSync } from 'node:fs'

const file = process.env.SIM_CLOCK_FILE ?? '/tmp/sim-clock/faketime.rc'
const RealDate = Date
const realNow = RealDate.now.bind(RealDate)

// Re-read at most every 200ms of real time: Date.now() is hot in a server.
let offsetMs = 0
let readAt = -Infinity
const currentOffset = () => {
  const now = performance.now()
  if (now - readAt < 200) return offsetMs
  readAt = now
  try {
    const m = /^\+(\d+(?:\.\d+)?)$/.exec(readFileSync(file, 'utf8').trim())
    // Forward only, as advance.sh promises: never let a bad read move back.
    if (m) offsetMs = Math.max(offsetMs, Number(m[1]) * 1000)
  } catch {
    // No file yet: keep the last offset.
  }
  return offsetMs
}
const fakeNow = () => realNow() + currentOffset()

// A Proxy rather than a subclass, so `Date()` called bare still returns a
// string, `instanceof Date` holds and every static but `now` is the original.
globalThis.Date = new Proxy(RealDate, {
  construct(target, args, newTarget) {
    return Reflect.construct(
      target,
      args.length === 0 ? [fakeNow()] : args,
      newTarget,
    )
  },
  apply() {
    return new RealDate(fakeNow()).toString()
  },
  get(target, prop, receiver) {
    if (prop === 'now') return fakeNow
    return Reflect.get(target, prop, receiver)
  },
})
