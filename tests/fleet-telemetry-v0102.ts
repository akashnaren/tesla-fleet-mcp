/**
 * Fixture for teslamotors/fleet-telemetry v0.10.2 MQTT metrics.
 * Source: datastore/mqtt/mqtt_payload.go processVehicleFields publishes
 * topic `${topic_base}/${vin}/v/${field}` with body json.Marshal(value).
 * payloadToMap iterates payload.Data only; CreatedAt is not on metric MQTT.
 */

export const FLEET_TELEMETRY_MQTT_TOPIC_BASE = "telemetry";

const FIELD_NUMBERS: Record<string, number> = {
  Odometer: 5,
  Soc: 8,
  DiStatorTempR: 18,
  BrickVoltageMax: 25,
  BrickVoltageMin: 27,
  ModuleTempMax: 29,
  ModuleTempMin: 31,
  FastChargerPresent: 39,
  TpmsPressureFl: 69,
  TpmsPressureFr: 70,
  TpmsPressureRl: 71,
  TpmsPressureRr: 72,
  TpmsLastSeenPressureTimeFl: 81,
  TpmsLastSeenPressureTimeFr: 82,
  TpmsLastSeenPressureTimeRl: 83,
  TpmsLastSeenPressureTimeRr: 84,
  DiStatorTempF: 149,
  DiStatorTempREL: 150,
  DiStatorTempRER: 151,
  DetailedChargeState: 179,
  ChargingCableType: 185,
};

const DETAILED_CHARGE_STATE: Record<string, number> = {
  DetailedChargeStateDisconnected: 1,
};

const CABLE_TYPE: Record<string, number> = {
  CableTypeIEC: 1,
};

export interface LongevityPayloadFields {
  ModuleTempMin: number;
  ModuleTempMax: number;
  DiStatorTempF: number;
  DiStatorTempR: number;
  DiStatorTempREL: number;
  DiStatorTempRER: number;
  BrickVoltageMin: number;
  BrickVoltageMax: number;
  DetailedChargeState: "DetailedChargeStateDisconnected";
  ChargingCableType: "CableTypeIEC";
  FastChargerPresent: boolean;
  Soc: number;
  Odometer: number;
  TpmsPressureFl: number;
  TpmsPressureFr: number;
  TpmsPressureRl: number;
  TpmsPressureRr: number;
  TpmsLastSeenPressureTimeFl: number;
  TpmsLastSeenPressureTimeFr: number;
  TpmsLastSeenPressureTimeRl: number;
  TpmsLastSeenPressureTimeRr: number;
}

export interface MqttMetricMessage {
  topic: string;
  body: string;
}

export function encodeFleetTelemetryPayload(options: {
  vin: string;
  createdAtSeconds: number;
  fields: LongevityPayloadFields;
}): Buffer {
  const data = Object.entries(options.fields).map(([name, value]) => encodeDatum(name, value));
  const createdAt = concat(encodeVarintField(1, options.createdAtSeconds), encodeVarintField(2, 0));
  return concat(
    ...data.map((datum) => encodeBytesField(1, datum)),
    encodeBytesField(2, createdAt),
    encodeBytesField(3, Buffer.from(options.vin, "utf8")),
    encodeVarintField(4, 0),
  );
}

export function mqttMessagesFromPayload(payload: Buffer, topicBase = FLEET_TELEMETRY_MQTT_TOPIC_BASE): MqttMetricMessage[] {
  const decoded = decodePayload(payload);
  return Object.entries(decoded.fields).map(([field, value]) => ({
    topic: `${topicBase}/${decoded.vin}/v/${field}`,
    body: JSON.stringify(value),
  }));
}

export function decodePayload(payload: Buffer): { vin: string; createdAtSeconds: number; fields: Record<string, unknown> } {
  const reader = new ProtoReader(payload);
  const fields: Record<string, unknown> = {};
  let vin = "";
  let createdAtSeconds = 0;
  while (!reader.done()) {
    const { field, wire } = reader.tag();
    if (field === 1 && wire === 2) {
      const datum = decodeDatum(reader.bytes());
      fields[datum.key] = datum.value;
      continue;
    }
    if (field === 2 && wire === 2) {
      createdAtSeconds = decodeTimestampSeconds(reader.bytes());
      continue;
    }
    if (field === 3 && wire === 2) {
      vin = reader.bytes().toString("utf8");
      continue;
    }
    reader.skip(wire);
  }
  return { vin, createdAtSeconds, fields };
}

function encodeDatum(name: string, value: unknown): Buffer {
  const key = FIELD_NUMBERS[name];
  if (key === undefined) {
    throw new Error(`unknown longevity field ${name}`);
  }
  return concat(encodeVarintField(1, key), encodeBytesField(2, encodeValue(name, value)));
}

function encodeValue(name: string, value: unknown): Buffer {
  if (name === "DetailedChargeState") {
    return encodeVarintField(32, DETAILED_CHARGE_STATE[String(value)] ?? 0);
  }
  if (name === "ChargingCableType") {
    return encodeBytesField(41, encodeVarintField(1, CABLE_TYPE[String(value)] ?? 0));
  }
  if (name === "FastChargerPresent") {
    return encodeVarintField(6, value ? 1 : 0);
  }
  if (name === "Odometer") {
    return encodeDoubleField(5, Number(value));
  }
  if (name.startsWith("TpmsLastSeenPressureTime")) {
    return encodeVarintField(3, Number(value));
  }
  return encodeFloatField(4, Number(value));
}

function decodeDatum(bytes: Buffer): { key: string; value: unknown } {
  const reader = new ProtoReader(bytes);
  let keyNumber = 0;
  let value: unknown;
  while (!reader.done()) {
    const tag = reader.tag();
    if (tag.field === 1 && tag.wire === 0) {
      keyNumber = reader.varint();
      continue;
    }
    if (tag.field === 2 && tag.wire === 2) {
      value = decodeValue(reader.bytes());
      continue;
    }
    reader.skip(tag.wire);
  }
  const key = Object.entries(FIELD_NUMBERS).find((entry) => entry[1] === keyNumber)?.[0];
  if (!key) {
    throw new Error(`unknown field number ${keyNumber}`);
  }
  return { key, value };
}

function decodeValue(bytes: Buffer): unknown {
  const reader = new ProtoReader(bytes);
  const tag = reader.tag();
  if (tag.field === 4 && tag.wire === 5) {
    return reader.float();
  }
  if (tag.field === 5 && tag.wire === 1) {
    return reader.double();
  }
  if (tag.field === 3 && tag.wire === 0) {
    return reader.varint();
  }
  if (tag.field === 6 && tag.wire === 0) {
    return reader.varint() !== 0;
  }
  if (tag.field === 32 && tag.wire === 0) {
    const code = reader.varint();
    return Object.entries(DETAILED_CHARGE_STATE).find((entry) => entry[1] === code)?.[0] ?? code;
  }
  if (tag.field === 41 && tag.wire === 2) {
    const nested = new ProtoReader(reader.bytes());
    nested.tag();
    const code = nested.varint();
    return Object.entries(CABLE_TYPE).find((entry) => entry[1] === code)?.[0] ?? code;
  }
  throw new Error(`unsupported value field ${tag.field}`);
}

function decodeTimestampSeconds(bytes: Buffer): number {
  const reader = new ProtoReader(bytes);
  let seconds = 0;
  while (!reader.done()) {
    const tag = reader.tag();
    if (tag.field === 1 && tag.wire === 0) {
      seconds = reader.varint();
      continue;
    }
    reader.skip(tag.wire);
  }
  return seconds;
}

function encodeVarintField(field: number, value: number): Buffer {
  return concat(encodeTag(field, 0), encodeVarint(value));
}

function encodeBytesField(field: number, value: Buffer): Buffer {
  return concat(encodeTag(field, 2), encodeVarint(value.length), value);
}

function encodeFloatField(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeFloatLE(value, 0);
  return concat(encodeTag(field, 5), bytes);
}

function encodeDoubleField(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value, 0);
  return concat(encodeTag(field, 1), bytes);
}

function encodeTag(field: number, wire: number): Buffer {
  return encodeVarint((field << 3) | wire);
}

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function concat(...parts: Buffer[]): Buffer {
  return Buffer.concat(parts);
}

class ProtoReader {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  done(): boolean {
    return this.offset >= this.buffer.length;
  }

  tag(): { field: number; wire: number } {
    const tag = this.varint();
    return { field: tag >>> 3, wire: tag & 7 };
  }

  varint(): number {
    let result = 0;
    let shift = 0;
    while (this.offset < this.buffer.length) {
      const byte = this.buffer[this.offset]!;
      this.offset += 1;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result >>> 0;
      }
      shift += 7;
    }
    throw new Error("truncated varint");
  }

  bytes(): Buffer {
    const length = this.varint();
    const slice = this.buffer.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  float(): number {
    const value = this.buffer.readFloatLE(this.offset);
    this.offset += 4;
    return value;
  }

  double(): number {
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  skip(wire: number): void {
    if (wire === 0) {
      this.varint();
      return;
    }
    if (wire === 1) {
      this.offset += 8;
      return;
    }
    if (wire === 2) {
      this.bytes();
      return;
    }
    if (wire === 5) {
      this.offset += 4;
      return;
    }
    throw new Error(`unsupported wire ${wire}`);
  }
}
