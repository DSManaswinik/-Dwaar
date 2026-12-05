/**
 * Society-scoped realtime hub over Bun's native websocket support.
 * Clients are grouped by society so one society never sees another's traffic.
 */

export type SocketData = {
  userId: string;
  societyId: string;
  role: string;
  unitId: string | null;
};

type Socket = {
  data: SocketData;
  send: (message: string) => void;
  close: () => void;
};

const rooms = new Map<string, Set<Socket>>();

export function open(ws: Socket) {
  const room = rooms.get(ws.data.societyId) ?? new Set<Socket>();
  room.add(ws);
  rooms.set(ws.data.societyId, room);
  ws.send(JSON.stringify({ event: "hello", payload: { online: room.size } }));
}

export function close(ws: Socket) {
  const room = rooms.get(ws.data.societyId);
  if (!room) return;
  room.delete(ws);
  if (room.size === 0) rooms.delete(ws.data.societyId);
}

export function message(ws: Socket, raw: string | Buffer) {
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  if (text.length > 512) return;
  let parsed: { event?: string } = {};
  try { parsed = JSON.parse(text); } catch { return; }
  // The only thing clients may send is a keep-alive; everything else is fan-out only.
  if (parsed.event === "ping") ws.send(JSON.stringify({ event: "pong", at: Date.now() }));
}

/** Fan out an event to every socket of a society, optionally filtered. */
export function broadcast(
  societyId: string,
  event: string,
  payload: unknown,
  filter?: (data: SocketData) => boolean,
) {
  const room = rooms.get(societyId);
  if (!room || room.size === 0) return;
  const frame = JSON.stringify({ event, payload, at: Date.now() });
  for (const ws of room) {
    if (filter && !filter(ws.data)) continue;
    try { ws.send(frame); } catch { /* socket is going away */ }
  }
}

export function broadcastUnit(societyId: string, unitId: string, event: string, payload: unknown) {
  broadcast(societyId, event, payload, (data) => data.unitId === unitId || data.role === "admin");
}

export function online(societyId: string): number {
  return rooms.get(societyId)?.size ?? 0;
}
