// Shell fragment for fake CLIs. The temporary server needs an authenticated
// startup probe; the fake CLI supplies the plugin and model responses.
export const serveCatalog = `if [ "$1" = serve ]; then
  exec ${JSON.stringify(process.execPath)} -e '
    const password = process.env.OPENCODE_SERVER_PASSWORD
    const auth = "Basic " + btoa("opencode:" + password)
    Bun.serve({
      hostname: "127.0.0.1", port: Number(process.argv[1]),
      fetch: request => request.headers.get("authorization") === auth
        ? Response.json([]) : new Response(null, {status: 401})
    })
  ' "$5"
fi`
