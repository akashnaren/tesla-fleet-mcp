export interface CliFlags {
  readOnly?: boolean;
  defaultVin?: string;
  allowedVins?: string;
  toolsets?: string;
  configPath?: string;
}

export function parseCliFlags(argv: string[]): { flags: CliFlags; rest: string[] } {
  const flags: CliFlags = {};
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    if (arg === "--read-only") {
      flags.readOnly = true;
      continue;
    }
    if (arg === "--default-vin" || arg === "--default-vehicle") {
      flags.defaultVin = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--allowed-vins") {
      flags.allowedVins = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--toolsets") {
      flags.toolsets = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--config") {
      flags.configPath = argv[index + 1];
      index += 1;
      continue;
    }
    rest.push(arg);
  }
  return { flags, rest };
}

export function applyCliFlags(env: NodeJS.ProcessEnv, flags: CliFlags): NodeJS.ProcessEnv {
  const next = { ...env };
  if (flags.configPath) {
    next.TESLA_CONFIG_PATH = flags.configPath;
  }
  if (flags.readOnly) {
    next.TESLA_READ_ONLY = "1";
  }
  if (flags.defaultVin?.trim()) {
    next.TESLA_DEFAULT_VIN = flags.defaultVin.trim();
    next.TESLA_DEFAULT_VEHICLE = flags.defaultVin.trim();
  }
  if (flags.allowedVins?.trim()) {
    next.TESLA_ALLOWED_VINS = flags.allowedVins.trim();
  }
  if (flags.toolsets?.trim()) {
    next.TESLA_TOOLSETS = flags.toolsets.trim();
  }
  return next;
}
