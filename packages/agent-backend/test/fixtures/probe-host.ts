import { directLaunchReason } from "../../src/lib/invocation-ownership.js"

// Report which services this process still has after its startup check.
const reason = await directLaunchReason()
const list = Bun.spawnSync([
  "systemctl",
  "--user",
  "list-units",
  "--plain",
  "--no-legend",
  `rfa-owner-${process.pid}-*`,
])
console.log(JSON.stringify({ reason, units: list.stdout.toString().trim() }))
