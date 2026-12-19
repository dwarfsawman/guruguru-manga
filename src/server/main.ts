import { startMangaServer } from "./server";

const running = startMangaServer({
  port: Number(process.env.PORT ?? 5180),
  hostname: process.env.HOST ?? "127.0.0.1",
  dataDir: process.env.GURUGURU_MANGA_DATA_DIR ?? "./data",
  compositorBinPath: process.env.GURUGURU_COMPOSITOR_BIN ?? null,
  development: process.env.NODE_ENV !== "production",
});

console.log(`guruguru-manga server listening on ${running.baseUrl}`);

const shutdown = async () => {
  await running.stop(true);
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
