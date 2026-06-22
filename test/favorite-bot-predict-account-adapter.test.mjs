import test from "node:test";
import assert from "node:assert/strict";

import {
  buildFavoriteBotSignedLimitOrder,
  createFavoriteBotPredictAccountAdapter,
  decimalToWei,
  makeFavoriteBotPredictAccountBuilderContext,
  readFavoriteBotPredictAccountConfig,
} from "../scripts/favorite-bot-predict-account-adapter.mjs";

const configEnv = {
  PREDICT_BOT_ACCOUNT_ADDRESS: "0x0000000000000000000000000000000000000001",
  PREDICT_BOT_API_KEY: "api-key",
  PREDICT_BOT_JWT: "jwt-token",
  PREDICT_BOT_PRIVY_PRIVATE_KEY: "0xprivy",
  PREDICT_BOT_RPC_URL: "https://rpc.test",
};

const action = {
  outcomeTokenId: "123456",
  price: 0.46,
  shares: 100,
  side: "yes",
  type: "place_buy",
};

test("readFavoriteBotPredictAccountConfig requires Predict account and Privy signer env without leaking values", () => {
  assert.throws(() => readFavoriteBotPredictAccountConfig({}), /missing_favorite_bot_predict_account_env/);
  assert.deepEqual(readFavoriteBotPredictAccountConfig(configEnv), {
    apiBase: "https://api.predict.fun",
    apiKey: "api-key",
    jwt: "jwt-token",
    predictAccount: "0x0000000000000000000000000000000000000001",
    privyPrivateKey: "0xprivy",
    rpcUrl: "https://rpc.test",
  });
});

test("decimalToWei converts decimal prices and quantities exactly", () => {
  assert.equal(decimalToWei("0.46"), 460000000000000000n);
  assert.equal(decimalToWei("100"), 100000000000000000000n);
});

test("makeFavoriteBotPredictAccountBuilderContext passes predictAccount to the SDK OrderBuilder", async () => {
  const calls = [];
  await makeFavoriteBotPredictAccountBuilderContext(readFavoriteBotPredictAccountConfig(configEnv), {
    ChainId: { BnbMainnet: 56 },
    JsonRpcProvider: class {
      constructor(url) { calls.push(["provider", url]); }
    },
    OrderBuilder: {
      make: async (chainId, signer, options) => {
        calls.push(["make", chainId, signer.privateKey, options]);
        return {};
      },
    },
    Side: { BUY: 0, SELL: 1 },
    Wallet: class {
      constructor(privateKey) { this.privateKey = privateKey; }
      connect() { return this; }
    },
  });

  assert.deepEqual(calls, [
    ["provider", "https://rpc.test"],
    ["make", 56, "0xprivy", { predictAccount: "0x0000000000000000000000000000000000000001" }],
  ]);
});

test("buildFavoriteBotSignedLimitOrder creates a signed post-only limit order payload", async () => {
  const calls = [];
  const signed = await buildFavoriteBotSignedLimitOrder({
    action,
    Side: { BUY: 0, SELL: 1 },
    builder: {
      buildOrder(strategy, input) {
        calls.push(["build", strategy, input]);
        return { tokenId: input.tokenId };
      },
      buildTypedData(order, flags) {
        calls.push(["typed", order, flags]);
        return { domain: {}, message: order };
      },
      buildTypedDataHash() {
        return "0xhash";
      },
      getLimitOrderAmounts(input) {
        calls.push(["amounts", input]);
        return { isMinAmountOut: false, makerAmount: 46n, slippageBps: 0n, takerAmount: 100n };
      },
      signTypedDataOrder: async () => ({ maker: "0xmaker" }),
    },
  });

  assert.equal(signed.order.hash, "0xhash");
  assert.equal(signed.pricePerShare, "460000000000000000");
  assert.equal(calls[0][0], "amounts");
  assert.equal(calls[1][1], "LIMIT");
});

test("createFavoriteBotPredictAccountAdapter posts signed orders and removes orders with bearer auth", async () => {
  const calls = [];
  const adapter = createFavoriteBotPredictAccountAdapter(readFavoriteBotPredictAccountConfig(configEnv), {
    fetch: async (url, init) => {
      calls.push({ body: JSON.parse(init.body), headers: init.headers, method: init.method, url: String(url) });
      return Response.json({ data: { ok: true }, success: true });
    },
    getBuilderContext: async () => ({
      Side: { BUY: 0, SELL: 1 },
      builder: {
        buildOrder(_strategy, input) { return { tokenId: input.tokenId }; },
        buildTypedData(order) { return { domain: {}, message: order }; },
        buildTypedDataHash() { return "0xhash"; },
        getLimitOrderAmounts() { return { isMinAmountOut: false, makerAmount: 46n, slippageBps: 0n, takerAmount: 100n }; },
        signTypedDataOrder: async () => ({ maker: "0xmaker" }),
      },
    }),
  });

  assert.deepEqual(await adapter.placeOrder(action), { ok: true });
  assert.deepEqual(await adapter.cancelOrder({ orderId: "order-1" }), { ok: true });
  assert.equal(calls[0].url, "https://api.predict.fun/v1/orders");
  assert.equal(calls[0].body.data.order.hash, "0xhash");
  assert.equal(calls[0].headers.Authorization, "Bearer jwt-token");
  assert.equal(calls[1].url, "https://api.predict.fun/v1/orders/remove");
  assert.deepEqual(calls[1].body, { data: { ids: ["order-1"] } });
});
