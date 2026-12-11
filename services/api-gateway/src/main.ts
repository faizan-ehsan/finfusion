import { createGateway } from './app.js';

/**
 * Entry point: build the gateway (`app.ts`) and listen. Kept to wiring so the
 * gateway's behaviour lives somewhere a test can construct it.
 */
const port = Number(process.env.GATEWAY_PORT ?? 8080);
const { app, attachUpgrades } = createGateway(process.env);

const server = app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`api-gateway listening on http://localhost:${port}`);
});
attachUpgrades(server);
