// The last hour of BTC trades, and the parts of it that Flow does not know.
import { ApiError, type Coverage, FlowClient } from "@quantstratum/flow";

const flow = new FlowClient(process.env["FLOW_API_KEY"] ?? "");
const time = (ms: number): string => new Date(ms).toISOString();

let count = 0;
let coverage: Coverage | undefined;
try {
  // After a 429 the client waits its retry_after_ms and asks again, four times in all.
  for await (const page of flow.trades("BTC", { fromMs: Date.now() - 3_600_000 })) {
    count += page.rows.length;
    coverage = page.coverage; // each page has the one of the whole window
    for (const trade of page.rows) {
      console.log(time(trade.receivedMs), trade.side, String(trade.price), String(trade.size));
    }
  }
} catch (error) {
  if (!(error instanceof ApiError)) throw error;
  // The client gave up. A quota_exceeded is a 429 too, and it lasts until the next day.
  console.error(error.status, error.code, "wait", error.retryAfterMs, "ms before another try");
  process.exit(1);
}
for (const gap of coverage?.gaps ?? []) {
  console.log(`MISSING DATA from ${time(gap.fromMs)} to ${time(gap.toMs)}: ${gap.reason}`);
}
console.log(count, "trades,", coverage?.complete ? "complete" : "and there can be more");
