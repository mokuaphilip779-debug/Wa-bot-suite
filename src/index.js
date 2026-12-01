'use strict';

const app = require('./server');
const config = require('./config');
const wa = require('./wa/manager');
const media = require('./lib/media');

const server = app.listen(config.port, () => {
  console.log(`\n  ${config.bot.name} ${config.bot.version} listening on port ${config.port}`);
  console.log(`  Base URL: ${config.baseUrl}`);
  console.log(`  Payment provider: ${config.payment.provider}`);
  console.log(`  Plan: KES ${config.plan.priceKes} / ${config.plan.days} days`);
  console.log(`  Send Money to: ${config.payment.sendMoney.display} (${config.payment.sendMoney.name})`);
  console.log(`  Owner: ${config.owner.name} <${config.owner.email}>`);
  console.log(`  Commands loaded: ${require('./commands').allCommandNames().length}\n`);

  wa.restoreAll().catch((err) => {
    console.error('Session restore failed:', err.message);
  });
});

// Sweep leftover media files every 30 minutes.
setInterval(() => {
  const n = media.sweepTmp();
  if (n) console.log(`Swept ${n} temp file(s).`);
}, 30 * 60 * 1000).unref();

function shutdown(signal) {
  console.log(`\n${signal} received — shutting down.`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err?.message || err);
});
