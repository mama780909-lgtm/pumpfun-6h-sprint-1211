// Pump.fun 6H Paper Sprint — entrypoint.
//
// Thin wiring only: strategy.ts decides the orders, the vendored shim owns
// the agent-fun/replay/v2 wire protocol on stdin/stdout.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
