const API_BASE = "https://api.predict.fun";
const WEI_DECIMALS = 18;
const WEI = 10n ** BigInt(WEI_DECIMALS);

function requireEnv(env, names) {
  const missing = names.filter((name) => !String(env[name] || "").trim());
  if (missing.length) throw new Error(`missing_favorite_bot_predict_account_env:${missing.join(",")}`);
}

function predictUrl(apiBase, pathname) {
  return new URL(pathname, apiBase);
}

function serializeJson(value) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
}

function safeString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function formatPredictError(prefix, statusOrCode, payload) {
  const code = safeString(payload?.data?.code, payload?.code);
  const message = safeString(payload?.data?.message, payload?.message, payload?.error);
  const parts = [`${prefix}:${statusOrCode}`];
  if (code && code !== String(statusOrCode)) parts.push(code);
  if (message && message !== code) parts.push(message);
  return parts.join(":");
}

async function readPredictJson(response, failurePrefix) {
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(formatPredictError(failurePrefix, response.status, payload));
  if (payload?.success === false) {
    throw new Error(formatPredictError(failurePrefix, payload?.data?.code ?? payload?.code ?? "api_failed", payload));
  }
  return payload;
}

function authHeaders(config) {
  return {
    Authorization: `Bearer ${config.jwt}`,
    "Content-Type": "application/json; charset=utf-8",
    "x-api-key": config.apiKey,
  };
}

export function readFavoriteBotPredictAccountConfig(env = process.env) {
  requireEnv(env, [
    "PREDICT_BOT_ACCOUNT_ADDRESS",
    "PREDICT_BOT_API_KEY",
    "PREDICT_BOT_PRIVY_PRIVATE_KEY",
    "PREDICT_BOT_RPC_URL",
  ]);
  return {
    apiBase: env.PREDICT_BOT_API_BASE || API_BASE,
    apiKey: env.PREDICT_BOT_API_KEY,
    jwt: env.PREDICT_BOT_JWT || "",
    predictAccount: env.PREDICT_BOT_ACCOUNT_ADDRESS,
    privyPrivateKey: env.PREDICT_BOT_PRIVY_PRIVATE_KEY,
    rpcUrl: env.PREDICT_BOT_RPC_URL,
  };
}

export function decimalToWei(value) {
  const text = String(value);
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`invalid_decimal:${text}`);
  const [whole, fraction = ""] = text.split(".");
  if (fraction.length > WEI_DECIMALS) throw new Error(`too_many_decimal_places:${text}`);
  return BigInt(whole) * WEI + BigInt(fraction.padEnd(WEI_DECIMALS, "0") || "0");
}

function sideForAction(action, Side) {
  if (action.type === "place_buy") return Side.BUY;
  if (["place_protective_sell", "sell_market", "place_sell"].includes(action.type)) return Side.SELL;
  throw new Error(`unsupported_order_action:${action.type}`);
}

function assertOrderAction(action) {
  if (!action?.outcomeTokenId) throw new Error("missing_outcome_token_id");
  if (!Number.isFinite(Number(action.price))) throw new Error("missing_order_price");
  if (!Number.isFinite(Number(action.shares))) throw new Error("missing_order_shares");
}

export async function buildFavoriteBotSignedLimitOrder({ action, builder, Side }) {
  assertOrderAction(action);
  const side = sideForAction(action, Side);
  const pricePerShareWei = decimalToWei(action.price);
  const quantityWei = decimalToWei(action.shares);
  const amounts = builder.getLimitOrderAmounts({ pricePerShareWei, quantityWei, side });
  const order = builder.buildOrder("LIMIT", {
    feeRateBps: BigInt(action.feeRateBps ?? 0),
    makerAmount: amounts.makerAmount,
    side,
    takerAmount: amounts.takerAmount,
    tokenId: action.outcomeTokenId,
  });
  const typedData = builder.buildTypedData(order, {
    isNegRisk: Boolean(action.isNegRisk),
    isYieldBearing: Boolean(action.isYieldBearing),
  });
  const signedOrder = await builder.signTypedDataOrder(typedData);
  return {
    isMinAmountOut: Boolean(amounts.isMinAmountOut),
    order: {
      ...signedOrder,
      hash: signedOrder.hash ?? builder.buildTypedDataHash(typedData),
    },
    pricePerShare: String(pricePerShareWei),
    slippageBps: String(amounts.slippageBps ?? 0n),
  };
}

export async function makeFavoriteBotPredictAccountBuilderContext(config, deps = {}) {
  const JsonRpcProvider = deps.JsonRpcProvider ?? (await import("ethers")).JsonRpcProvider;
  const Wallet = deps.Wallet ?? (await import("ethers")).Wallet;
  const sdk = deps.OrderBuilder && deps.ChainId && deps.Side ? deps : await import("@predictdotfun/sdk");
  const provider = new JsonRpcProvider(config.rpcUrl);
  const signer = new Wallet(config.privyPrivateKey).connect(provider);
  const builder = await sdk.OrderBuilder.make(sdk.ChainId.BnbMainnet, signer, {
    predictAccount: config.predictAccount,
  });
  return { builder, Side: sdk.Side };
}

export function createFavoriteBotPredictAccountAdapter(config = readFavoriteBotPredictAccountConfig(), deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const getBuilderContext = deps.getBuilderContext ?? (() => makeFavoriteBotPredictAccountBuilderContext(config));
  let builderContextPromise;

  if (typeof fetchImpl !== "function") throw new Error("fetch_required");
  if (!config.jwt) throw new Error("predict_bot_jwt_required");

  async function builderContext() {
    builderContextPromise ??= Promise.resolve(getBuilderContext());
    return builderContextPromise;
  }

  return {
    async cancelOrder(action) {
      const orderId = action?.orderId || action?.id;
      if (!orderId) throw new Error("missing_order_id");
      const response = await fetchImpl(predictUrl(config.apiBase, "/v1/orders/remove"), {
        body: serializeJson({ data: { ids: [orderId] } }),
        headers: authHeaders(config),
        method: "POST",
      });
      const payload = await readPredictJson(response, "favorite_bot_remove_order_failed");
      return payload?.data ?? payload;
    },

    async placeOrder(action) {
      const { builder, Side } = await builderContext();
      const signed = await buildFavoriteBotSignedLimitOrder({ action, builder, Side });
      const response = await fetchImpl(predictUrl(config.apiBase, "/v1/orders"), {
        body: serializeJson({
          data: {
            isMinAmountOut: signed.isMinAmountOut,
            isPostOnly: action.type !== "sell_market",
            order: signed.order,
            pricePerShare: signed.pricePerShare,
            selfTradePrevention: "CANCEL_MAKER",
            slippageBps: signed.slippageBps,
            strategy: "LIMIT",
          },
        }),
        headers: authHeaders(config),
        method: "POST",
      });
      const payload = await readPredictJson(response, "favorite_bot_create_order_failed");
      return payload?.data ?? payload;
    },
  };
}
