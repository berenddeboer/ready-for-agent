/** Reserve a tab during the Connect click, then leave sign-in to OpenCode. */
export const OPENCODE_SESSION_POPUP_BLOCKED =
  "The browser blocked the OpenCode window. Allow pop-ups for this site, then try again."

const CONNECTION_FAILED =
  "Could not connect to OpenCode. Check the server and try Connect to OpenCode again."

export type OpenCodeLaunchWindow = {
  location: { href: string }
  closed: boolean
  close: () => void
  opener: unknown
}

export type OpenCodeSessionLaunchRequest =
  | {
      readonly connectUrl: string
      readonly sessionUrl: string
    }
  | { readonly unavailableReason: string }

const httpOrigin = (value: string): string | null => {
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return null
    if (url.username.length > 0 || url.password.length > 0) return null
    return url.origin
  } catch {
    return null
  }
}

/** Both URLs must be credential-free and on the same OpenCode origin. */
const isOpenCodeSessionLaunch = (value: {
  readonly connectUrl: string
  readonly sessionUrl: string
}): boolean => {
  const connectOrigin = httpOrigin(value.connectUrl)
  const sessionOrigin = httpOrigin(value.sessionUrl)
  if (connectOrigin === null || connectOrigin !== sessionOrigin) return false
  try {
    const connect = new URL(value.connectUrl)
    return connect.pathname.startsWith("/auth/connect/")
  } catch {
    return false
  }
}

export const connectOpenCodeWindow = async (input: {
  readonly openBlank: () => OpenCodeLaunchWindow | null
  readonly request: () => Promise<OpenCodeSessionLaunchRequest>
  readonly sessionUrl: string
}): Promise<
  | { readonly kind: "opened" }
  | { readonly kind: "popup-blocked" }
  | { readonly kind: "unavailable"; readonly message: string }
> => {
  const tab = input.openBlank()
  if (tab === null) {
    return { kind: "popup-blocked" }
  }
  let launch: OpenCodeSessionLaunchRequest
  try {
    launch = await input.request()
  } catch {
    tab.close()
    return {
      kind: "unavailable",
      message: CONNECTION_FAILED,
    }
  }
  if ("unavailableReason" in launch) {
    tab.close()
    return { kind: "unavailable", message: launch.unavailableReason }
  }
  if (tab.closed || !isOpenCodeSessionLaunch(launch)) {
    tab.close()
    return {
      kind: "unavailable",
      message: CONNECTION_FAILED,
    }
  }
  if (launch.sessionUrl !== input.sessionUrl) {
    tab.close()
    return {
      kind: "unavailable",
      message:
        "The OpenCode server or Session changed. Reload this dialog and connect again.",
    }
  }
  // Clear the reverse link while the tab is still the harness origin.
  // After it navigates to OpenCode, assigning opener throws and would leave
  // the OpenCode page able to reach this window.
  try {
    tab.opener = null
    tab.location.href = launch.connectUrl
  } catch {
    tab.close()
    return {
      kind: "unavailable",
      message: CONNECTION_FAILED,
    }
  }
  return { kind: "opened" }
}
