// Keep the executable entrypoint small. Runtime setup lives in server-runtime;
// request, monitor, terminal, and chore routes live in src/server modules.
import { startDashboardServer } from "./server-runtime.mjs"

await startDashboardServer()
