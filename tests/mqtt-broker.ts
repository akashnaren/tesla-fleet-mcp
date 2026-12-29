import { createServer, type Server, type Socket } from "node:net";

export interface TestMqttBroker {
  port: number;
  url: string;
  published: Array<{ topic: string; body: string }>;
  close: () => Promise<void>;
  dropClients: () => void;
}

export async function startTestMqttBroker(
  options: { username?: string; password?: string; port?: number } = {},
): Promise<TestMqttBroker> {
  const published: Array<{ topic: string; body: string }> = [];
  const sockets = new Set<Socket>();
  const subscriptions = new Map<Socket, Set<string>>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    subscriptions.set(socket, new Set());
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const packet = readPacket(buffer);
        if (!packet) {
          return;
        }
        buffer = packet.rest;
        handlePacket(socket, packet.type, packet.flags, packet.body);
      }
    });
    socket.on("close", () => {
      sockets.delete(socket);
      subscriptions.delete(socket);
    });
    socket.on("error", () => {
      sockets.delete(socket);
      subscriptions.delete(socket);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test MQTT broker failed to bind");
  }

  function handlePacket(socket: Socket, type: number, flags: number, body: Buffer): void {
    if (type === 1) {
      const conn = parseConnect(body);
      const expectedUser = options.username;
      const expectedPass = options.password;
      const authOk =
        expectedUser === undefined && expectedPass === undefined
          ? true
          : conn.username === expectedUser && conn.password === expectedPass;
      socket.write(Buffer.from([0x20, 0x02, 0x00, authOk ? 0x00 : 0x04]));
      if (!authOk) {
        socket.end();
      }
      return;
    }
    if (type === 8) {
      const packetId = body.readUInt16BE(0);
      let offset = 2;
      const granted: number[] = [];
      while (offset < body.length) {
        const length = body.readUInt16BE(offset);
        const topic = body.subarray(offset + 2, offset + 2 + length).toString("utf8");
        offset += 2 + length + 1;
        subscriptions.get(socket)?.add(topic);
        granted.push(1);
      }
      socket.write(Buffer.concat([Buffer.from([0x90, 2 + granted.length]), u16(packetId), Buffer.from(granted)]));
      return;
    }
    if (type === 3) {
      const qos = (flags >> 1) & 0x03;
      const topicLength = body.readUInt16BE(0);
      const topic = body.subarray(2, 2 + topicLength).toString("utf8");
      let offset = 2 + topicLength;
      let packetId = 0;
      if (qos > 0) {
        packetId = body.readUInt16BE(offset);
        offset += 2;
      }
      const payload = body.subarray(offset).toString("utf8");
      published.push({ topic, body: payload });
      if (qos === 1) {
        socket.write(Buffer.from([0x40, 0x02, packetId >> 8, packetId & 0xff]));
      }
      for (const [client, topics] of subscriptions) {
        if ([...topics].some((filter) => topicMatches(filter, topic))) {
          client.write(encodePublish(topic, payload));
        }
      }
      return;
    }
    if (type === 12) {
      socket.write(Buffer.from([0xd0, 0x00]));
      return;
    }
    if (type === 14) {
      socket.end();
    }
  }

  return {
    port: address.port,
    url: `mqtt://127.0.0.1:${address.port}`,
    published,
    dropClients: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function parseConnect(body: Buffer): { username?: string; password?: string } {
  let offset = 0;
  const protoLength = body.readUInt16BE(offset);
  offset += 2 + protoLength + 1;
  const flags = body[offset] ?? 0;
  offset += 1 + 2;
  offset = skipMqttString(body, offset);
  if (flags & 0x04) {
    offset = skipMqttString(body, offset);
    offset = skipMqttString(body, offset);
  }
  let username: string | undefined;
  let password: string | undefined;
  if (flags & 0x80) {
    const user = readMqttString(body, offset);
    username = user.value;
    offset = user.next;
  }
  if (flags & 0x40) {
    password = readMqttString(body, offset).value;
  }
  return { username, password };
}

function readPacket(buffer: Buffer): { type: number; flags: number; body: Buffer; rest: Buffer } | undefined {
  if (buffer.length < 2) {
    return undefined;
  }
  let multiplier = 1;
  let remaining = 0;
  let offset = 1;
  while (offset < buffer.length) {
    const byte = buffer[offset]!;
    remaining += (byte & 0x7f) * multiplier;
    multiplier *= 128;
    offset += 1;
    if ((byte & 0x80) === 0) {
      if (buffer.length < offset + remaining) {
        return undefined;
      }
      return {
        type: buffer[0]! >> 4,
        flags: buffer[0]! & 0x0f,
        body: buffer.subarray(offset, offset + remaining),
        rest: buffer.subarray(offset + remaining),
      };
    }
  }
  return undefined;
}

function encodePublish(topic: string, payload: string): Buffer {
  const topicBytes = Buffer.from(topic, "utf8");
  const payloadBytes = Buffer.from(payload, "utf8");
  const remaining = 2 + topicBytes.length + payloadBytes.length;
  return Buffer.concat([Buffer.from([0x30, remaining]), u16(topicBytes.length), topicBytes, payloadBytes]);
}

function topicMatches(filter: string, topic: string): boolean {
  const filterParts = filter.split("/");
  const topicParts = topic.split("/");
  if (filterParts.length !== topicParts.length) {
    return false;
  }
  return filterParts.every((part, index) => part === "+" || part === topicParts[index]);
}

function skipMqttString(body: Buffer, offset: number): number {
  return offset + 2 + body.readUInt16BE(offset);
}

function readMqttString(body: Buffer, offset: number): { value: string; next: number } {
  const length = body.readUInt16BE(offset);
  return { value: body.subarray(offset + 2, offset + 2 + length).toString("utf8"), next: offset + 2 + length };
}

function u16(value: number): Buffer {
  return Buffer.from([value >> 8, value & 0xff]);
}
