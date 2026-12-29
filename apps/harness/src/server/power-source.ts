import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { Effect } from "effect"

export type PowerSource = "battery" | "external" | "unknown"

/**
 * Read the Linux power supply files. This starts no process and needs no
 * timer: callers read when they need the answer. Every other platform, and any
 * state that is not clearly battery or external power, is unknown.
 */
export const readPowerSource = (
  directory = "/sys/class/power_supply",
): Effect.Effect<PowerSource> =>
  Effect.promise(async () => {
    const attribute = async (supply: string, name: string) =>
      (
        await readFile(join(directory, supply, name), "utf8").catch(() => "")
      ).trim()
    const supplies = await readdir(directory).catch(() => [])
    let discharging = false
    for (const supply of supplies) {
      // A mouse or headset battery does not power this machine.
      if ((await attribute(supply, "scope")) === "Device") continue
      if ((await attribute(supply, "type")) === "Battery") {
        discharging ||= (await attribute(supply, "status")) === "Discharging"
      } else if ((await attribute(supply, "online")) === "1") {
        return "external"
      }
    }
    return discharging ? "battery" : "unknown"
  })
