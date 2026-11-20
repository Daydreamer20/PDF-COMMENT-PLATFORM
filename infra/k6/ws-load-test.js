/**
 * k6 WebSocket Concurrency & Live Presence Load Test
 * Usage: k6 run -e API_URL=http://127.0.0.1:4000 -e DOC_ID=<uuid> infra/k6/ws-load-test.js
 */
import http from "k6/http";
import ws from "k6/ws";
import { check, sleep } from "k6";

export const options = {
  stages: [
    { duration: "15s", target: 25 },
    { duration: "30s", target: 50 },
    { duration: "15s", target: 0 },
  ],
  thresholds: {
    ws_connecting: ["p(95)<250"],
    checks: ["rate>0.98"],
  },
};

const API_URL = __ENV.API_URL || "http://127.0.0.1:4000";
const DOC_ID = __ENV.DOC_ID || "";

function encodeJsonFrame(frameType, obj) {
  const json = JSON.stringify(obj);
  const bytes = new Uint8Array(1 + json.length);
  bytes[0] = frameType;
  for (let i = 0; i < json.length; i++) {
    bytes[i + 1] = json.charCodeAt(i);
  }
  return bytes.buffer;
}

export default function () {
  const emails = ["alice@acme.io", "bob@acme.io", "aaron@acme.io"];
  const email = emails[__VU % emails.length];

  const loginRes = http.post(`${API_URL}/api/v1/auth/demo-login`, JSON.stringify({ email }), {
    headers: { "Content-Type": "application/json" },
  });
  check(loginRes, { "demo login 200": (r) => r.status === 200 });
  const token = loginRes.json("sessionToken");

  let docId = DOC_ID;
  if (!docId) {
    const docsRes = http.get(`${API_URL}/api/v1/documents`, {
      headers: { "x-session-token": token },
    });
    docId = docsRes.json("documents.0.id");
  }

  const ticketRes = http.post(`${API_URL}/api/v1/documents/${docId}/ws-ticket`, null, {
    headers: { "x-session-token": token },
  });
  check(ticketRes, { "ws ticket 200": (r) => r.status === 200 });

  const ticket = ticketRes.json("ticket");
  const wsUrl = ticketRes.json("wsUrl");

  const res = ws.connect(wsUrl, {}, (socket) => {
    socket.on("open", () => {
      socket.sendBinary(encodeJsonFrame(0x03, { ticket }));

      // Stream 20 Hz presence cursors for 10 seconds
      let step = 0;
      socket.setInterval(() => {
        step += 1;
        socket.sendBinary(
          encodeJsonFrame(0x01, {
            actorId: "self",
            pageIndex: step % 3,
            normX: (0.1 + (step * 0.03) % 0.8),
            normY: (0.15 + (step * 0.02) % 0.7),
            activeTool: "SELECT",
            viewportPages: [0, 2],
            idle: false,
          })
        );
      }, 50);

      socket.setTimeout(() => socket.close(), 10000);
    });
  });

  check(res, { "ws status 101": (r) => r && r.status === 101 });
  sleep(1);
}
