// Question 1: does Node's wall clock follow the faketime file while the
// process runs, and do timers still fire on real time? Run it through
// probe-node.sh, which moves the clock while this runs. `/proc/uptime` is the
// real reference: libfaketime does not intercept a file read.
import { readFileSync } from 'node:fs'

const uptime = () => Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0])
const start = { wall: Date.now(), up: uptime(), mono: performance.now() }

const line = (label) => {
  const up = uptime() - start.up
  const mono = (performance.now() - start.mono) / 1000
  const wall = (Date.now() - start.wall) / 1000
  console.log(
    `${label.padEnd(16)} date=${new Date().toISOString()} wallΔ=${wall.toFixed(1)}s realΔ=${up.toFixed(1)}s monoΔ=${mono.toFixed(1)}s`,
  )
}

line('start')
let ticks = 0
const interval = setInterval(() => {
  ticks += 1
  line(`interval#${String(ticks)}`)
  // Stop on real elapsed time, not on a timer the fake clock could fire early.
  if (uptime() - start.up >= 8) {
    line('end')
    clearInterval(interval)
    process.exit(0)
  }
}, 1000)
setTimeout(() => line('timeout 3s'), 3000)
// Must not fire inside an 8s run on a real monotonic clock; fires at once
// after a jump if libfaketime shifts CLOCK_MONOTONIC too.
setTimeout(() => line('timeout 1h'), 3_600_000)
