const LOCAL_HOSTNAMES = ["127.0.0.1", "localhost"]

export function localHostHeader(host, ports) {
  if (typeof host !== "string") return false
  const normalized = host.toLowerCase()
  return ports.some((port) => LOCAL_HOSTNAMES.some((hostname) => normalized === `${hostname}:${port}`))
}
