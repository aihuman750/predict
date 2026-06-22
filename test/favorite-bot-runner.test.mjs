import test from "node:test";
import assert from "node:assert/strict";

import {
  applyFavoriteBotWalletEventToState,
  buildFavoriteBotMarketChunks,
  buildFavoriteBotWebSocketTopics,
  buildFavoriteBotWebSocketUrl,
  createFavoriteBotWebSocketShard,
  favoriteBotTopicNamesForMarket,
  fetchFavoriteBotCommands,
  normalizeFavoriteBotOrderbook,
  reportFavoriteBotStatuses,
  runFavoriteBotMarketDecision,
  subtractFavoriteBotOwnOrdersFromOrderbook,
} from "../scripts/favorite-bot-runner.mjs";

test("buildFavoriteBotMarketChunks splits 1000 markets into bounded websocket groups", () => {
  const marketIds = Array.from({ length: 1000 }, (_item, index) => String(index + 1));
  const chunks = buildFavoriteBotMarketChunks(marketIds, 150);
  assert.equal(chunks.length, 7);
  assert.equal(chunks[0].length, 150);
  assert.equal(chunks.at(-1).length, 100);
});

test("favoriteBotTopicNamesForMarket subscribes orderbook and trading-status topics", () => {
  assert.deepEqual(favoriteBotTopicNamesForMarket("470707"), [
    "predictOrderbook/470707",
    "predictTradingStatus/470707",
  ]);
});

test("fetchFavoriteBotCommands uses runner bearer token and offset", async () => {
  const calls = [];
  const payload = await fetchFavoriteBotCommands({
    after: 41,
    baseUrl: "https://worker.test",
    fetchImpl: async (url, init) => {
      calls.push({ headers: init.headers, url: String(url) });
      return Response.json({ commands: [{ sequence: 42, type: "start" }] });
    },
    runnerToken: "runner-secret",
  });
  assert.deepEqual(payload.commands, [{ sequence: 42, type: "start" }]);
  assert.deepEqual(calls, [{
    headers: { Authorization: "Bearer runner-secret", accept: "application/json" },
    url: "https://worker.test/api/bot/runner/commands?after=41",
  }]);
});

test("reportFavoriteBotStatuses posts compact low-frequency status mirrors", async () => {
  const calls = [];
  const payload = await reportFavoriteBotStatuses({
    baseUrl: "https://worker.test",
    fetchImpl: async (url, init) => {
      calls.push({ body: JSON.parse(init.body), headers: init.headers, method: init.method, url: String(url) });
      return Response.json({ ok: true });
    },
    runnerToken: "runner-secret",
    statuses: [{ favoriteKey: "470707", marketId: "470707", runId: "run-1", status: "running" }],
  });
  assert.deepEqual(payload, { ok: true });
  assert.deepEqual(calls, [{
    body: { statuses: [{ favoriteKey: "470707", marketId: "470707", runId: "run-1", status: "running" }] },
    headers: { Authorization: "Bearer runner-secret", "content-type": "application/json" },
    method: "POST",
    url: "https://worker.test/api/bot/runner/status",
  }]);
});

test("buildFavoriteBotWebSocketUrl uses query auth so Node can use the built-in WebSocket", () => {
  assert.equal(
    buildFavoriteBotWebSocketUrl({ apiKey: "secret value", baseUrl: "wss://ws.predict.fun/ws" }),
    "wss://ws.predict.fun/ws?apiKey=secret+value",
  );
});

test("buildFavoriteBotWebSocketTopics includes wallet events only when a JWT is configured", () => {
  assert.deepEqual(buildFavoriteBotWebSocketTopics(["1", "1", "2"], { walletJwt: "jwt-token" }), [
    "predictOrderbook/1",
    "predictTradingStatus/1",
    "predictOrderbook/2",
    "predictTradingStatus/2",
    "predictWalletEvents/jwt-token",
  ]);
});

test("createFavoriteBotWebSocketShard subscribes topics and echoes heartbeats", () => {
  const received = [];
  class FakeSocket {
    static instances = [];
    constructor(url) {
      this.sent = [];
      this.url = url;
      FakeSocket.instances.push(this);
    }
    send(message) {
      this.sent.push(JSON.parse(message));
    }
  }

  const shard = createFavoriteBotWebSocketShard({
    apiKey: "api-key",
    marketIds: ["470707"],
    onOrderbook: (event) => received.push(event),
    WebSocketImpl: FakeSocket,
  });
  const socket = FakeSocket.instances[0];
  socket.onopen();
  socket.onmessage({
    data: JSON.stringify({
      data: { asks: [[0.53, 300]], bids: [[0.49, 250]], marketId: 470707 },
      topic: "predictOrderbook/470707",
      type: "M",
    }),
  });
  socket.onmessage({ data: JSON.stringify({ data: 1_736_696_400_000, topic: "heartbeat", type: "M" }) });

  assert.equal(socket.url, "wss://ws.predict.fun/ws?apiKey=api-key");
  assert.deepEqual(socket.sent, [
    { method: "subscribe", params: ["predictOrderbook/470707"], requestId: 1 },
    { method: "subscribe", params: ["predictTradingStatus/470707"], requestId: 2 },
    { data: 1_736_696_400_000, method: "heartbeat" },
  ]);
  assert.equal(received[0].marketId, "470707");
  shard.close();
});

test("normalizeFavoriteBotOrderbook converts Predict YES-side levels into Activate Points summary", () => {
  const summary = normalizeFavoriteBotOrderbook({
    favorite: { id: "470707", shareThreshold: 100, spreadThreshold: 0.06, tick: 0.01 },
    orderbook: { asks: [[0.53, 300]], bids: [[0.49, 250]], marketId: 470707, updateTimestampMs: 1 },
  });
  assert.equal(summary.marketId, 470707);
  assert.equal(summary.spreadEligible, true);
  assert.equal(summary.bids[0].yesPrice, 0.49);
  assert.equal(summary.asks[0].noPrice, 0.47);
});

test("subtractFavoriteBotOwnOrdersFromOrderbook removes known self liquidity before level selection", () => {
  assert.deepEqual(subtractFavoriteBotOwnOrdersFromOrderbook({
    openOrders: [
      { price: 0.49, remainingShares: 40, side: "yes", status: "OPEN", type: "buy" },
      { price: 0.47, remainingShares: 25, side: "no", status: "OPEN", type: "buy" },
    ],
    orderbook: { asks: [[0.53, 100]], bids: [[0.49, 80]] },
  }), {
    asks: [[0.53, 75]],
    bids: [[0.49, 40]],
  });
});

test("applyFavoriteBotWalletEventToState tracks accepted orders and filled buy positions idempotently", () => {
  const openOrdersByMarket = new Map();
  const positionsByMarket = new Map();
  const seenEventIds = new Set();
  applyFavoriteBotWalletEventToState({
    event: {
      details: { marketId: 470707, outcome: "YES", price: "0.49", quantity: "100", quantityFilled: "0", quoteType: "BID" },
      orderId: "order-1",
      type: "orderAccepted",
    },
    openOrdersByMarket,
    positionsByMarket,
    seenEventIds,
  });
  applyFavoriteBotWalletEventToState({
    event: {
      details: { marketId: 470707, outcome: "YES" },
      fill: { executedPriceWei: "490000000000000000", executedSizeWei: "25000000000000000000" },
      kind: "PURCHASE",
      orderId: "order-1",
      type: "orderTransactionSuccess",
    },
    openOrdersByMarket,
    positionsByMarket,
    seenEventIds,
  });
  applyFavoriteBotWalletEventToState({
    event: {
      details: { marketId: 470707, outcome: "YES" },
      fill: { executedPriceWei: "490000000000000000", executedSizeWei: "25000000000000000000" },
      kind: "PURCHASE",
      orderId: "order-1",
      type: "orderTransactionSuccess",
    },
    openOrdersByMarket,
    positionsByMarket,
    seenEventIds,
  });
  assert.equal(openOrdersByMarket.get("470707")[0].remainingShares, 75);
  assert.deepEqual(positionsByMarket.get("470707"), [{ avgCost: 0.49, shares: 25, side: "yes" }]);
});

test("runFavoriteBotMarketDecision uses tracked fill state to cancel remaining buys and sell", async () => {
  const calls = [];
  const db = { runs: [] };
  const status = await runFavoriteBotMarketDecision({
    adapter: {
      cancelOrder: async (action) => calls.push(["cancel", action.orderId]),
      placeOrder: async (action) => calls.push(["place", action.type, action.side, action.price]),
    },
    db,
    favorite: {
      id: "470707",
      key: "470707",
      shareThreshold: 100,
      spreadThreshold: 0.06,
      strategy: { level: 1, shares: 100, side: "yes" },
      tick: 0.01,
    },
    live: true,
    openOrders: [{ id: "order-1", price: 0.49, remainingShares: 75, side: "yes", status: "PARTIALLY_FILLED", type: "buy" }],
    orderbook: { asks: [[0.53, 300]], bids: [[0.49, 250]], marketId: 470707 },
    positions: [{ avgCost: 0.49, shares: 25, side: "yes" }],
    runId: "run-1",
    storage: { upsertFavoriteBotRun: (targetDb, run) => targetDb.runs.push(run) },
  });
  assert.deepEqual(calls, [
    ["cancel", "order-1"],
    ["place", "sell_market", "yes", 0.49],
  ]);
  assert.equal(status.status, "selling_market");
});
