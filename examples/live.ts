// Live BTC trades, until Ctrl+C.
import { FlowClient } from "@quantstratum/flow";

const flow = new FlowClient(process.env["FLOW_API_KEY"] ?? "");

for await (const message of flow.stream([{ channel: "trades", market: "BTC" }])) {
  switch (message.type) {
    case "tradesSnapshot":
      console.log("start again from these", message.trades.length, "trades");
      break;
    case "tradesUpdate":
      for (const trade of message.trades) {
        console.log(trade.eventMs, trade.side, String(trade.price), String(trade.size));
      }
      break;
    case "gap":
      console.log("MISSING DATA from", message.fromMs, "to", message.toMs ?? "now");
      break;
    case "disconnected":
      console.log("NOT LIVE:", message.error.message, "Next try in ms:", message.retryInMs);
      break;
    case "resumed":
      console.log("live again, and nothing was lost");
      break;
    case "refused":
      console.log("refused:", message.error.code);
  }
}
