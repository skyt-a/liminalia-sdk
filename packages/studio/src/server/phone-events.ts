import type { ServerResponse } from "node:http";
import type { StudioEvent } from "../protocol.ts";

/** スマホがスリープ中に逃した変更を、同じ接続先へ戻ったときに続きから渡す。 */
export function phoneEvents() {
  const generation = Date.now().toString(36);
  const clients = new Set<ServerResponse>();
  const history: string[] = [];
  let seq = 0;
  const id = () => `${generation}:${seq}`;
  return {
    cursor: id,
    publish(event: StudioEvent) {
      seq++;
      const entry = `id: ${id()}\ndata: ${JSON.stringify(event)}\n\n`;
      history.push(entry);
      if (history.length > 128) history.shift();
      for (const client of clients) client.write(entry);
    },
    connect(res: ServerResponse, since: string) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
      res.write("retry: 1000\n\n");
      if (since) {
        const [epoch, number] = since.split(":");
        const behind = seq - Number(number);
        if (epoch !== generation || !Number.isInteger(behind) || behind < 0 || behind > history.length) res.write(`event: resync\nid: ${id()}\ndata: {}\n\n`);
        else if (behind) for (const event of history.slice(-behind)) res.write(event);
      }
      res.write(`event: cursor\nid: ${id()}\ndata: {}\n\n`);
      clients.add(res);
      // コメントは EventSource から観測できないため、切断検知に使える名前付きの通知を送る。
      const timer = setInterval(() => res.write("event: heartbeat\ndata: {}\n\n"), 15_000);
      res.on("close", () => { clearInterval(timer); clients.delete(res); });
    },
    close() { for (const client of clients) client.end(); },
  };
}
