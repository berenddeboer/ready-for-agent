import type {
  RemoteExecutionInput,
  RemoteExecutionOptions,
} from "@ready-for-agent/graphql-client"
import { ui } from "./ui.js"

const defaults: RemoteExecutionInput = {
  profile: "",
  region: "ap-southeast-2",
  architecture: "ARM_64",
  memoryMiB: 4096,
  lifetimeSeconds: 28800,
}

export function RemoteExecutionSettings({
  value,
  options,
  failed,
  onChange,
}: {
  value: RemoteExecutionInput | null
  options: Omit<RemoteExecutionOptions, "__typename"> | undefined
  failed: boolean
  onChange: (next: RemoteExecutionInput | null) => void
}) {
  return (
    <section className={ui.dialogSection} aria-labelledby="settings-sec-remote">
      <div className={ui.dialogSectionHead}>
        <h3 id="settings-sec-remote" className={ui.dialogSectionTitle}>
          Remote execution
        </h3>
      </div>
      <label className={ui.dialogCheck} htmlFor="remote-enabled">
        <input
          id="remote-enabled"
          type="checkbox"
          className={ui.dialogCheckInput}
          checked={value !== null}
          onChange={(event) => onChange(event.target.checked ? defaults : null)}
        />
        Configure AWS Lambda MicroVMs across repositories
      </label>
      {value && (
        <>
          <p className={ui.dialogFieldHint}>
            Use only trusted repositories. The MicroVM receives your GitHub CLI
            token with all of its permissions in every repository it can reach.
            Repository code can read it and has internet access. The token stays
            valid after the VM is gone.
          </p>
          {!options ? (
            <p role="status">
              {failed
                ? "Could not load AWS profiles."
                : "Loading AWS profiles…"}
            </p>
          ) : (
            <>
              <label className={ui.dialogField} htmlFor="remote-profile">
                AWS profile
                <select
                  id="remote-profile"
                  className={ui.dialogInput}
                  required
                  value={value.profile}
                  onChange={(e) =>
                    onChange({ ...value, profile: e.target.value })
                  }
                >
                  <option value="">Select a profile</option>
                  {value.profile &&
                    !options.profiles.includes(value.profile) && (
                      <option disabled value={value.profile}>
                        {value.profile} (unavailable)
                      </option>
                    )}
                  {options.profiles.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
                {options.profiles.length === 0 ? (
                  <span className={ui.dialogFieldHint}>
                    Configure an AWS profile on the Harness host, then reopen
                    Settings.
                  </span>
                ) : (
                  value.profile &&
                  !options.profiles.includes(value.profile) && (
                    <span role="alert">
                      Saved profile unavailable. Select another profile.
                    </span>
                  )
                )}
              </label>
              <label className={ui.dialogField} htmlFor="remote-region">
                AWS region
                <select
                  id="remote-region"
                  className={ui.dialogInput}
                  value={value.region}
                  onChange={(e) =>
                    onChange({ ...value, region: e.target.value })
                  }
                >
                  {options.regions.map((region) => (
                    <option key={region} value={region}>
                      {region === "ap-southeast-2"
                        ? "Sydney (ap-southeast-2)"
                        : region}
                    </option>
                  ))}
                </select>
              </label>
              <label className={ui.dialogField} htmlFor="remote-arch">
                Architecture
                <select
                  id="remote-arch"
                  className={ui.dialogInput}
                  value={value.architecture}
                  onChange={(e) =>
                    onChange({ ...value, architecture: e.target.value })
                  }
                >
                  <option value="ARM_64">ARM64</option>
                  <option value="X86_64">x86_64</option>
                </select>
              </label>
              <label className={ui.dialogField} htmlFor="remote-size">
                Baseline capacity
                <select
                  id="remote-size"
                  className={ui.dialogInput}
                  value={value.memoryMiB}
                  onChange={(e) =>
                    onChange({ ...value, memoryMiB: Number(e.target.value) })
                  }
                >
                  {options.sizesMiB.map((size) => (
                    <option key={size} value={size}>
                      {size / 2048} vCPU / {size / 1024} GB
                    </option>
                  ))}
                </select>
                <span className={ui.dialogFieldHint}>
                  The default 2 vCPU / 4 GB size can burst to 8 vCPU / 16 GB.
                </span>
              </label>
              <label className={ui.dialogField} htmlFor="remote-lifetime">
                Maximum lifetime (seconds)
                <input
                  id="remote-lifetime"
                  className={ui.dialogInput}
                  type="number"
                  required
                  min={1}
                  max={28800}
                  step={1}
                  value={value.lifetimeSeconds || ""}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      lifetimeSeconds: Number(e.target.value),
                    })
                  }
                />
                <span className={ui.dialogFieldHint}>
                  1 to 28,800 seconds (8 hours), including time suspended.
                </span>
              </label>
            </>
          )}
        </>
      )}
    </section>
  )
}
