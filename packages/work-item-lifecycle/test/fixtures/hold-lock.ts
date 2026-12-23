import { writeFileSync } from "node:fs"
import { createServer } from "node:net"

/** Hold a port, which every OS releases only when its holder is gone. */
const [port, ready] = process.argv.slice(2)
const server = createServer()
server.once("error", (error) => {
  console.error(error.message)
  process.exit(3)
})
server.listen(
  { port: Number(port), host: "127.0.0.1", exclusive: true },
  () => {
    if (ready === undefined) server.close()
    else writeFileSync(ready, String(process.pid))
  },
)
