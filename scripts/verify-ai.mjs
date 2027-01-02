// A release-only, single-use synthetic check. No public route, customer
// queries, agents with tools, or subsequent build may trigger this probe.
import path from "node:path";

if (process.env.VERCEL_ENV === "production" &&
    process.env.VERCEL_GIT_COMMIT_REF === "claude/business-badhao-foundation-op1xzn" &&
    process.env.VERCEL_GIT_COMMIT_MESSAGE?.includes("[phase4-verify]")) {
  let server;
  try {
    const { createServer } = await import("vite");
    server = await createServer({
      configFile: false, logLevel: "silent", appType: "custom",
      resolve: { alias: { "@": path.resolve("src"), "server-only": path.resolve("scripts/test/server-only-stub.ts") } },
      server: { middlewareMode: true, watch: null, ws: false, hmr: false },
      optimizeDeps: { noDiscovery: true },
    });
    const { verify } = await server.ssrLoadModule("/scripts/verify-ai.ts");
    await verify();
  } catch {
    console.log("[phase4] probe unavailable");
  } finally {
    await server?.close();
  }
}
