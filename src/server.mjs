import { createApp, defaultConfig } from './app.mjs';

const config = defaultConfig();
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';

if (config.allowDevLogin) {
  console.warn('[warn] ALLOW_DEV_LOGIN=1: development login is enabled. Do not use in production.');
}
if (!config.discordClientId || !config.discordGuildIds.length) {
  console.warn('[warn] Discord login is not configured (DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET / DISCORD_GUILD_IDS).');
}

const { server } = createApp(config);
server.listen(port, host, () => {
  console.log(`portfolio-platform listening on http://${host}:${port} (data: ${config.dataDir})`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
